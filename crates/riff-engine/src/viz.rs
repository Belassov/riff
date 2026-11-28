//! Visualization: spectrum bands + L/R RMS/peak of the post-DSP output, ~60 Hz.
//!
//! The renderer copies its output (L/R pairs) into a lock-free ring only while viz is enabled
//! (`Shared::viz_enabled`), so the cost is zero when the panel is hidden. This thread drains the
//! ring into a history, and every 16.7 ms analyzes the window that is being *heard* right now
//! (see «Timing» below).
//!
//! Spectrum (36 log bands, 31 Hz – 16 kHz):
//! - Two Hann FFTs of the mono mix with aligned centers: 4096 points for bands below 500 Hz
//!   (frequency resolution), 1024 points above (≈23 ms at 44.1 kHz → snappy hats/snares).
//! - Band value = **energy** (sum of bin power weighted by fractional overlap; bands narrower than a
//!   bin interpolate the power density), in dB RMS. Energy per log band is flat for pink noise, plus
//!   a small extra tilt because real masters fall faster than pink above ~1 kHz.
//! - Tonal-shape adaptation: each band's slow mean (≈8 s) is pulled half-way towards the average of
//!   all bands, so a bass-heavy master doesn't pin the lows while the highs sleep.
//! - Auto-gain: a reference follows the loud level of the frame (top bands) — up in ≈0.25 s, down
//!   in ≈3 s — and the display window is `[ref + HEAD − RANGE, ref + HEAD]` dB. Quiet and loud
//!   masters both use the full height; silence (below −80 dB) never gets amplified.
//! - Gentle transient emphasis: positive spectral flux vs a ≈120 ms average adds a little lift.
//!
//! Meters: RMS over 50 ms (+ small onset emphasis) and sample peak over the last 20 ms per channel,
//! mapped −30..0 dB. Masters whose loud passages are quieter than −9 dB RMS get up to +15 dB of
//! slow display gain (identical for RMS and peak), so a quiet vinyl rip still moves.
//!
//! Onsets (`VizFrame::onset` / `onset_low`, the beat pulse's input): the displayed bands are
//! auto-gained, clamped and come from a 93 ms window at 60 Hz — transients get flattened and land
//! late. So a separate FFT (≈46 ms) runs every ≈5.8 ms hop over the raw signal: log-compressed
//! energy in 48 log bands, positive flux against the max of the neighbouring bands two hops back
//! (SuperFlux), each band whitened by its own running mean flux (≈3 s) so steadily busy bands
//! (distorted guitars, cymbal wash) don't drown the hits. Each frame carries the strongest hop
//! since the previous frame (nothing between two frames is lost). Tuned offline: `riff-play
//! --viz-dump` CSVs of metal / electronic / hip-hop / rock / OST tracks replayed through the UI
//! detector (`src/features/transport/wavePulse.ts`) against percussive onsets from a full-rate
//! HPSS analysis of the same files.
//!
//! Timing: the renderer publishes, after every write, which viz-stream frame the listener hears
//! at that instant (`Shared::viz_clock`); this thread extrapolates it with the wall clock, so the
//! analysis follows what is audible now (± a device period) and not what was just written. The
//! windows end `LOOKAHEAD_S` after the heard point when the device queue holds that much (it
//! does with every real output): a window's onset response peaks before its end, this centers it.
//!
//! Measure with `riff-play <file> --null --viz-dump out.csv` (prints distribution stats).

use crate::pipeline::{Shared, VizClock};
use crossbeam_channel::{Receiver, RecvTimeoutError};
use realfft::{RealFftPlanner, RealToComplex};
use riff_core::{VizBatch, VizFrame};
use rtrb::Consumer;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const BANDS: usize = 36;
/// Frames still sent after the signal stopped (no new samples, or digital silence: paused, the
/// silent lead-in of a track) — the UI's meters fall to rest on them — then the stream goes quiet
/// until sound comes back (½ s at 60 Hz).
pub(crate) const IDLE_TICKS: u32 = 30;
pub const FFT_N: usize = 4096;
const FFT_HI_N: usize = 1024;
/// Bands centered at/above this use the short FFT.
const SPLIT_HZ: f32 = 500.0;
/// History of stereo frames: the device queue + a drain period + the longest window
/// (192 kHz: ≈ 8k queued + 8k onset window) must fit.
const HIST: usize = 32768;
const BAND_LO: f32 = 31.0;
const BAND_HI: f32 = 16000.0;
/// Extra tilt on top of per-band energy (dB per octave, re 1 kHz).
const TILT_DB_OCT: f32 = 1.5;
/// Display window height below the top (dB).
const RANGE_DB: f32 = 34.0;
/// Top of the display above the auto-gain reference (dB).
const HEAD_DB: f32 = 6.0;
/// Lowest reference: below this the analyzer stops adding gain (dB).
const REF_FLOOR_DB: f32 = -62.0;
/// Fraction of each band's long-term deviation from the spectral average that is removed.
const SHAPE_ADAPT: f32 = 0.5;
/// Cap of that correction (dB).
const SHAPE_MAX_DB: f32 = 12.0;
/// Transient lift: dB of display per dB of positive flux, capped.
const FLUX_GAIN: f32 = 0.35;
const FLUX_MAX_DB: f32 = 6.0;
/// Frames below this total power are silence (no stats updates, no gain).
const SILENCE_DB: f32 = -80.0;

const VU_FLOOR_DB: f32 = -30.0;
/// Loud-passage RMS that needs no extra display gain.
const VU_TARGET_DB: f32 = -12.0;
const VU_MAX_BOOST_DB: f32 = 18.0;
const VU_ONSET_GAIN: f32 = 0.8;

/// Onset analysis (tuned offline against percussive onsets of real tracks, see the docs above):
/// window length, log bands and their range, the kick region.
const ONSET_WINDOW_S: f32 = 0.0464;
const ONSET_FFT_MAX: usize = 8192;
const ONSET_BANDS: usize = 48;
const ONSET_LO: f32 = 30.0;
const ONSET_HI: f32 = 16000.0;
const ONSET_LOW_HZ: f32 = 150.0;
/// Log compression `ln(1 + γ·E)`: the knee sits at −50 dBFS (quiet noise adds no flux).
const ONSET_GAMMA: f32 = 1e5;
/// Whitening: memory of each band's mean flux (s) and the floor added to it.
const ONSET_WHITEN_TAU: f32 = 3.0;
const ONSET_WHITEN_FLOOR: f32 = 0.05;
/// How far past the heard point the analysis windows may end (when the device queue has it —
/// WASAPI keeps ≥ 20 ms queued in both modes; the null output only 0–10 ms).
pub const LOOKAHEAD_S: f32 = 0.020;

pub(crate) enum VizCmd {
    Attach { ring: Consumer<f32>, rate: u32 },
    Detach,
    Enable(bool),
    Shutdown,
}

/// One FFT resolution: window, buffers, normalized one-sided power per bin.
struct Fft {
    n: usize,
    fft: Arc<dyn RealToComplex<f32>>,
    window: Vec<f32>,
    input: Vec<f32>,
    spectrum: Vec<realfft::num_complex::Complex<f32>>,
    scratch: Vec<realfft::num_complex::Complex<f32>>,
    /// Power per bin in mean-square units: a sine of amplitude A sums to ≈ A²/2 over its lobe.
    power: Vec<f32>,
    norm: f32,
}

impl Fft {
    fn new(planner: &mut RealFftPlanner<f32>, n: usize) -> Fft {
        let fft = planner.plan_fft_forward(n);
        let window: Vec<f32> =
            (0..n).map(|i| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / n as f32).cos()).collect();
        let sum_w2: f32 = window.iter().map(|w| w * w).sum();
        Fft {
            n,
            input: fft.make_input_vec(),
            spectrum: fft.make_output_vec(),
            scratch: fft.make_scratch_vec(),
            fft,
            window,
            power: vec![0.0; n / 2 + 1],
            // Parseval, one-sided: mean-square = 2 Σ|X_k|² / (N Σw²).
            norm: 2.0 / (n as f32 * sum_w2),
        }
    }

    /// Analyze the `n` samples of the mono mix ending at `end` (exclusive) in the history.
    fn run(&mut self, hl: &[f32], hr: &[f32], end: usize) {
        let start = (end + HIST - self.n) % HIST;
        for i in 0..self.n {
            let k = (start + i) % HIST;
            self.input[i] = 0.5 * (hl[k] + hr[k]) * self.window[i];
        }
        let _ = self.fft.process_with_scratch(&mut self.input, &mut self.spectrum, &mut self.scratch);
        for (p, c) in self.power.iter_mut().zip(self.spectrum.iter()) {
            *p = c.norm_sqr() * self.norm;
        }
    }
}

/// A band as a fractional bin range `[lo, hi)` (bin k covers `[k − ½, k + ½)`) in one FFT.
struct Band {
    hi_res: bool,
    lo: f32,
    hi: f32,
    tilt_db: f32,
}

fn band_power(p: &[f32], lo: f32, hi: f32) -> f32 {
    let last = (p.len() - 1) as f32;
    let (lo, hi) = (lo.clamp(0.0, last), hi.clamp(0.0, last + 0.5));
    let w = hi - lo;
    if w <= 0.0 {
        return 0.0;
    }
    if w < 1.0 {
        // Narrower than a bin: power density at the center × width.
        let c = 0.5 * (lo + hi);
        let i = c.floor() as usize;
        let t = c - i as f32;
        let j = (i + 1).min(p.len() - 1);
        return (p[i] * (1.0 - t) + p[j] * t) * w;
    }
    let k0 = (lo + 0.5).floor() as usize;
    let k1 = ((hi + 0.5).ceil() as usize).min(p.len());
    let mut s = 0.0;
    for (k, &pk) in p.iter().enumerate().take(k1).skip(k0) {
        let a = (k as f32 - 0.5).max(lo);
        let b = (k as f32 + 0.5).min(hi);
        if b > a {
            s += pk * (b - a);
        }
    }
    s
}

/// Onset strength from a short FFT every hop (see the module docs).
struct Onset {
    fft: Fft,
    hop: u64,
    /// Fractional bin ranges of the log bands.
    bands: Vec<(f32, f32)>,
    /// Bands [0, low_n) are the kick region.
    low_n: usize,
    /// Log-compressed band energies of the last two hops (lag-2 flux: ≈11.6 ms apart).
    prev: [Vec<f32>; 2],
    cur: Vec<f32>,
    /// Per-band running mean of the flux (whitening: a band that always moves — distorted
    /// guitars, a hi-hat carpet — counts less than one that jumps only on hits).
    flux_mean: Vec<f32>,
    /// Hops analysed since the (re)start: warm-up of `flux_mean` and of the two-hop lag.
    hops: u32,
    /// One-pole coefficient of `flux_mean` per hop.
    mean_k: f32,
    /// Absolute index (frames pushed) where the next hop's window ends.
    next: u64,
    /// Strongest hop since the last frame: (all bands, kick region).
    peak: (f32, f32),
}

impl Onset {
    fn new(planner: &mut RealFftPlanner<f32>, rate: u32) -> Onset {
        // ≈46 ms at any rate: 2048 at 44.1 / 48 kHz, 4096 at 88.2 / 96, 8192 at 176.4 / 192.
        let n = ((rate as f32 * ONSET_WINDOW_S).log2().round().exp2() as usize).clamp(1024, ONSET_FFT_MAX);
        let df = rate as f32 / n as f32;
        let ratio = (ONSET_HI / ONSET_LO).powf(1.0 / ONSET_BANDS as f32);
        let edge = |i: usize| ONSET_LO * ratio.powi(i as i32);
        let bands: Vec<(f32, f32)> = (0..ONSET_BANDS).map(|i| (edge(i) / df, edge(i + 1) / df)).collect();
        let low_n = (0..ONSET_BANDS).filter(|&i| edge(i + 1) <= ONSET_LOW_HZ * 1.05).count().max(1);
        let hop = (n / 8) as u64;
        Onset {
            fft: Fft::new(planner, n),
            hop,
            bands,
            low_n,
            prev: [vec![0.0; ONSET_BANDS], vec![0.0; ONSET_BANDS]],
            cur: vec![0.0; ONSET_BANDS],
            flux_mean: vec![0.0; ONSET_BANDS],
            hops: 0,
            mean_k: k(hop as f32 / rate as f32, ONSET_WHITEN_TAU),
            next: 0,
            peak: (0.0, 0.0),
        }
    }

    /// Run every hop whose window ends at or before `end_abs` (absolute frame index; the history
    /// holds the frames `[pushed − HIST, pushed)`).
    fn advance(&mut self, hl: &[f32], hr: &[f32], pushed: u64, end_abs: u64) {
        let n = self.fft.n as u64;
        let oldest = pushed.saturating_sub(HIST as u64) + n;
        if self.next < oldest {
            // first call, or the history moved on without us (a stall): restart at the end
            self.next = end_abs.max(oldest);
            self.hops = 0;
        }
        while self.next <= end_abs {
            self.fft.run(hl, hr, (self.next % HIST as u64) as usize);
            for (c, &(lo, hi)) in self.cur.iter_mut().zip(self.bands.iter()) {
                *c = (ONSET_GAMMA * band_power(&self.fft.power, lo, hi)).ln_1p();
            }
            if self.hops >= 2 {
                // positive flux against the max of the neighbouring bands two hops back
                // (SuperFlux: a tone that only glides or wobbles adds nothing)
                let a = self.mean_k.max(1.0 / (self.hops - 1) as f32);
                let (mut all, mut low) = (0.0f32, 0.0f32);
                let p = &self.prev[0];
                for i in 0..ONSET_BANDS {
                    let r = p[i].max(p[i.saturating_sub(1)]).max(p[(i + 1).min(ONSET_BANDS - 1)]);
                    let d = (self.cur[i] - r).max(0.0);
                    self.flux_mean[i] += (d - self.flux_mean[i]) * a;
                    let w = d / (self.flux_mean[i] + ONSET_WHITEN_FLOOR);
                    all += w;
                    if i < self.low_n {
                        low += w;
                    }
                }
                let (all, low) = (all / ONSET_BANDS as f32, low / self.low_n as f32);
                self.peak = (self.peak.0.max(all), self.peak.1.max(low));
            }
            self.hops = self.hops.saturating_add(1);
            // prev[0] = two hops back, prev[1] = one hop back
            self.prev.swap(0, 1);
            self.prev[1].copy_from_slice(&self.cur);
            self.next += self.hop;
        }
    }

    fn take(&mut self) -> (f32, f32) {
        std::mem::take(&mut self.peak)
    }
}

#[inline]
fn db_pow(p: f32) -> f32 {
    10.0 * p.max(1e-12).log10()
}
#[inline]
fn db_amp(a: f32) -> f32 {
    20.0 * a.max(1e-9).log10()
}
/// One-pole coefficient for time constant `tau` over `dt` seconds.
#[inline]
fn k(dt: f32, tau: f32) -> f32 {
    1.0 - (-dt / tau).exp()
}

/// Spectrum/level analyzer over a rolling history of stereo samples (stateful: auto-gain).
pub struct Analyzer {
    rate: u32,
    lo_fft: Fft,
    hi_fft: Fft,
    bands: Vec<Band>,
    hl: Vec<f32>,
    hr: Vec<f32>,
    w: usize,
    /// Frames pushed since the last `frame()` (drives the time constants).
    fresh: usize,
    /// Frames pushed in total.
    pushed: u64,
    onset: Onset,
    // --- adaptive state (dB)
    db: Vec<f32>,
    band_mean: Vec<f32>,
    band_fast: Vec<f32>,
    warm: f32,
    reference: f32,
    vu_ref: f32,
    vu_slow: [f32; 2],
}

impl Analyzer {
    pub fn new(rate: u32) -> Analyzer {
        let mut planner = RealFftPlanner::<f32>::new();
        let lo_fft = Fft::new(&mut planner, FFT_N);
        let hi_fft = Fft::new(&mut planner, FFT_HI_N);
        let onset = Onset::new(&mut planner, rate);
        let ratio = (BAND_HI / BAND_LO).powf(1.0 / (BANDS - 1) as f32);
        let half = ratio.sqrt();
        let bands = (0..BANDS)
            .map(|i| {
                let c = BAND_LO * ratio.powi(i as i32);
                let hi_res = c >= SPLIT_HZ;
                let df = rate as f32 / if hi_res { FFT_HI_N } else { FFT_N } as f32;
                Band { hi_res, lo: c / half / df, hi: c * half / df, tilt_db: TILT_DB_OCT * (c / 1000.0).log2() }
            })
            .collect();
        Analyzer {
            rate,
            lo_fft,
            hi_fft,
            bands,
            hl: vec![0.0; HIST],
            hr: vec![0.0; HIST],
            w: 0,
            fresh: 0,
            pushed: 0,
            onset,
            db: vec![0.0; BANDS],
            band_mean: vec![0.0; BANDS],
            band_fast: vec![-120.0; BANDS],
            warm: 0.0,
            reference: REF_FLOOR_DB,
            vu_ref: VU_TARGET_DB,
            vu_slow: [-120.0; 2],
        }
    }

    pub fn rate(&self) -> u32 {
        self.rate
    }

    #[inline]
    pub fn push(&mut self, l: f32, r: f32) {
        self.hl[self.w] = l;
        self.hr[self.w] = r;
        self.w = (self.w + 1) % HIST;
        self.fresh += 1;
        self.pushed += 1;
    }

    /// Frames pushed so far.
    pub fn pushed(&self) -> u64 {
        self.pushed
    }

    /// Analyze the window ending `delay` frames before the newest sample.
    pub fn frame(&mut self, delay: usize) -> VizFrame {
        // Offline analysis: use the heard point in the sample stream as the clock.
        let end = self.pushed.saturating_sub(delay.min(HIST - FFT_N) as u64);
        let heard = end.saturating_sub((LOOKAHEAD_S * self.rate as f32) as u64);
        self.frame_at(delay, heard * 1000 / u64::from(self.rate))
    }

    fn frame_at(&mut self, delay: usize, heard_at_ms: u64) -> VizFrame {
        let dt = (self.fresh as f32 / self.rate as f32).min(0.1);
        self.fresh = 0;
        let delay = delay.min(HIST - FFT_N);
        let end = (self.w + HIST - delay) % HIST; // exclusive
        self.onset.advance(&self.hl, &self.hr, self.pushed, self.pushed.saturating_sub(delay as u64));
        let (on_all, on_low) = self.onset.take();
        self.lo_fft.run(&self.hl, &self.hr, end);
        // Align the short window's center with the long one's.
        let hi_end = (end + HIST - (FFT_N - FFT_HI_N) / 2) % HIST;
        self.hi_fft.run(&self.hl, &self.hr, hi_end);

        let mut total = 0.0;
        for (b, d) in self.bands.iter().zip(self.db.iter_mut()) {
            let p = band_power(if b.hi_res { &self.hi_fft.power } else { &self.lo_fft.power }, b.lo, b.hi);
            total += p;
            *d = db_pow(p) + b.tilt_db;
        }
        let silent = db_pow(total) < SILENCE_DB;

        // Long-term tonal shape (running mean with warm-up so the first seconds adapt quickly).
        if !silent && dt > 0.0 {
            self.warm += dt;
            let a = k(dt, 8.0).max((dt / self.warm).min(1.0));
            for (m, &d) in self.band_mean.iter_mut().zip(self.db.iter()) {
                *m += (d.max(SILENCE_DB) - *m) * a;
            }
        }
        let avg = self.band_mean.iter().sum::<f32>() / BANDS as f32;
        let mut top = [f32::MIN; 6];
        for (i, d) in self.db.iter_mut().enumerate() {
            *d -= (SHAPE_ADAPT * (self.band_mean[i] - avg)).clamp(-SHAPE_MAX_DB, SHAPE_MAX_DB);
            // keep the 6 loudest corrected bands
            if *d > top[5] {
                top[5] = *d;
                top.sort_by(|a, b| b.partial_cmp(a).unwrap());
            }
        }
        if !silent && dt > 0.0 {
            // Robust loud level: mean of the 6 loudest bands, but never far below the loudest one.
            let level = (top.iter().sum::<f32>() / top.len() as f32).max(top[0] - 10.0);
            let a = if level > self.reference { k(dt, 0.25) } else { k(dt, 3.0) };
            self.reference = (self.reference + (level - self.reference) * a).max(REF_FLOOR_DB);
        }
        let floor = self.reference + HEAD_DB - RANGE_DB;
        let kf = k(dt.max(1e-4), 0.12);
        let mut bands = Vec::with_capacity(BANDS);
        for (d, fast) in self.db.iter().zip(self.band_fast.iter_mut()) {
            let flux = (*d - *fast).clamp(0.0, FLUX_MAX_DB);
            if dt > 0.0 {
                *fast += (*d - *fast) * kf;
            }
            let v = if silent { 0.0 } else { (*d + FLUX_GAIN * flux - floor) / RANGE_DB };
            bands.push(v.clamp(0.0, 1.0));
        }

        // Meters.
        let n_rms = (self.rate as usize / 20).clamp(256, FFT_N); // 50 ms
        let n_on = (self.rate as usize / 100).max(64); // 10 ms
        let n_pk = (self.rate as usize / 50).max(128); // 20 ms
        let (mut sl, mut sr, mut ol, mut or, mut pl, mut pr) = (0f32, 0f32, 0f32, 0f32, 0f32, 0f32);
        for i in 0..n_rms {
            let kk = (end + HIST - n_rms + i) % HIST;
            let (l, r) = (self.hl[kk], self.hr[kk]);
            sl += l * l;
            sr += r * r;
            let back = n_rms - i;
            if back <= n_on {
                ol += l * l;
                or += r * r;
            }
            if back <= n_pk {
                pl = pl.max(l.abs());
                pr = pr.max(r.abs());
            }
        }
        let rms = [db_pow(sl / n_rms as f32), db_pow(sr / n_rms as f32)];
        let onset = [db_pow(ol / n_on as f32), db_pow(or / n_on as f32)];
        let loud = rms[0].max(rms[1]);
        if loud > SILENCE_DB && dt > 0.0 {
            let a = if loud > self.vu_ref { k(dt, 0.5) } else { k(dt, 4.0) };
            self.vu_ref += (loud - self.vu_ref) * a;
        }
        let boost = (VU_TARGET_DB - self.vu_ref).clamp(0.0, VU_MAX_BOOST_DB);
        let meter = |db: f32| ((db + boost - VU_FLOOR_DB) / -VU_FLOOR_DB).clamp(0.0, 1.0);
        let mut rv = [0f32; 2];
        for c in 0..2 {
            let lift = (onset[c] - self.vu_slow[c]).clamp(0.0, 6.0) * VU_ONSET_GAIN;
            if dt > 0.0 {
                self.vu_slow[c] += (rms[c] - self.vu_slow[c]) * k(dt, 0.3);
            }
            rv[c] = if rms[c] < SILENCE_DB { 0.0 } else { meter(rms[c] + lift) };
        }
        VizFrame {
            heard_at_ms,
            bands,
            peak_l: meter(db_amp(pl)).max(rv[0]),
            peak_r: meter(db_amp(pr)).max(rv[1]),
            rms_l: rv[0],
            rms_r: rv[1],
            onset: on_all,
            onset_low: on_low,
        }
    }
}

/// A pair is ready on its second tick. A gap or stream boundary finishes the last partial pair.
fn next_batch(pending: &mut Option<VizFrame>, next: Option<VizFrame>) -> Option<VizBatch> {
    if let Some(first) = pending.take() {
        Some(match next {
            Some(second) => vec![first, second],
            None => vec![first],
        })
    } else {
        *pending = next;
        None
    }
}

pub(crate) fn spawn(
    shared: Arc<Shared>,
    rx: Receiver<VizCmd>,
    sink: Arc<dyn Fn(VizBatch) + Send + Sync>,
) -> std::thread::JoinHandle<()> {
    std::thread::Builder::new()
        .name("riff-viz".into())
        .spawn(move || {
            let mut enabled = false;
            let mut ring: Option<Consumer<f32>> = None;
            let mut an: Option<Analyzer> = None;
            let tick = Duration::from_micros(16_667);
            let mut next = Instant::now();
            let mut idle_ticks = 0u32;
            // Frames drained from the current ring (the renderer counts what it fed the same way).
            let mut drained = 0u64;
            let mut pending = None;
            let mut deliver = |frame| {
                if let Some(batch) = next_batch(&mut pending, frame) {
                    if let Err(p) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| sink(batch))) {
                        log::error!("viz sink: recovered from a panic: {}", crate::opener::panic_text(p.as_ref()));
                    }
                }
            };
            loop {
                let cmd = if enabled && ring.is_some() {
                    let now = Instant::now();
                    match rx.recv_timeout(next.saturating_duration_since(now)) {
                        Ok(c) => Some(c),
                        Err(RecvTimeoutError::Timeout) => None,
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                } else {
                    match rx.recv() {
                        Ok(c) => Some(c),
                        Err(_) => break,
                    }
                };
                if let Some(c) = cmd {
                    // Never carry a frame over to a newly attached ring or the next enable.
                    deliver(None);
                    match c {
                        VizCmd::Shutdown => return,
                        VizCmd::Attach { ring: r, rate } => {
                            ring = Some(r);
                            drained = 0;
                            if an.as_ref().map(|a| a.rate()) != Some(rate) {
                                an = Some(Analyzer::new(rate));
                            }
                        }
                        VizCmd::Detach => ring = None,
                        VizCmd::Enable(on) => {
                            enabled = on;
                            next = Instant::now();
                        }
                    }
                    continue;
                }
                next += tick;
                if next < Instant::now() {
                    next = Instant::now() + tick;
                }
                let (Some(r), Some(a)) = (ring.as_mut(), an.as_mut()) else { continue };
                // A panic in the analysis must not end the visualisation for the rest of the
                // session: drop this frame, start with a fresh analyzer.
                let frame = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let pairs = r.slots() / 2;
                    let mut sound = false;
                    if pairs > 0 {
                        if let Ok(c) = r.read_chunk(pairs * 2) {
                            let (x, y) = c.as_slices();
                            let mut it = x.iter().chain(y.iter());
                            // (the adaptive state must never see a NaN: it would stick)
                            let fin = |v: f32| if v.is_finite() { v } else { 0.0 };
                            while let (Some(&l), Some(&rr)) = (it.next(), it.next()) {
                                let (l, rr) = (fin(l), fin(rr));
                                sound |= l != 0.0 || rr != 0.0;
                                a.push(l, rr);
                                drained += 1;
                            }
                            c.commit_all();
                        }
                    }
                    // Nothing new, or only digital silence: while paused the renderer keeps writing
                    // (and feeding) zeros, which used to keep this stream at 60 frames/s forever.
                    idle_ticks = if sound { 0 } else { idle_ticks.saturating_add(1) };
                    // Keep emitting briefly after the signal stops so the UI decays to zero, then go quiet.
                    if idle_ticks < IDLE_TICKS {
                        let (delay, at_ms) = heard_window(&shared, drained, a.rate());
                        deliver(Some(a.frame_at(delay, at_ms)));
                    } else {
                        deliver(None);
                    }
                }));
                if let Err(p) = frame {
                    log::error!("viz thread: recovered from a panic: {}", crate::opener::panic_text(p.as_ref()));
                    let rate = a.rate();
                    an = Some(Analyzer::new(rate));
                }
            }
            deliver(None);
        })
        .expect("spawn viz thread")
}

/// Window delay at the heard-clock sample, and its monotonic timestamp in milliseconds. The window
/// ends at the extrapolated heard point + `LOOKAHEAD_S`, never past what was drained.
fn heard_window(shared: &Shared, drained: u64, rate: u32) -> (usize, u64) {
    let word = shared.viz_clock.load(Ordering::Acquire);
    let ticks = VizClock::ticks();
    let delay = match VizClock::heard_at(word, ticks, rate) {
        Some(h) => drained.saturating_sub(h + (LOOKAHEAD_S * rate as f32) as u64) as usize,
        None => 0,
    };
    (delay, ticks / 100)
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 48000;

    #[test]
    fn batches_keep_frame_order_heard_times_and_partial_tails() {
        let mut pending = None;
        let mut received = Vec::new();
        let mut sizes = Vec::new();
        let times = [1_017, 1_033, 1_050, 9_900, 9_916];
        for at in [Some(times[0]), Some(times[1]), Some(times[2]), None, None, Some(times[3]), Some(times[4]), None] {
            let frame = at.map(|heard_at_ms| VizFrame {
                heard_at_ms,
                bands: vec![0.123_456, 0.999_876],
                onset: heard_at_ms as f32 / 77.0,
                ..Default::default()
            });
            if let Some(batch) = next_batch(&mut pending, frame) {
                let json = serde_json::to_vec(&batch).unwrap();
                let frames: VizBatch = serde_json::from_slice(&json).unwrap();
                sizes.push(frames.len());
                received.extend(frames);
            }
        }
        assert_eq!(sizes, [2, 1, 2]);
        assert_eq!(received.iter().map(|f| f.heard_at_ms).collect::<Vec<_>>(), times);
        for f in received {
            assert_eq!(f.bands, [0.123, 1.0]);
            assert_eq!(f.onset, f.heard_at_ms as f32 / 77.0);
        }
    }

    fn feed(a: &mut Analyzer, secs: f32, f: impl Fn(usize) -> (f32, f32)) -> Vec<VizFrame> {
        let step = RATE as usize / 60;
        let total = (secs * RATE as f32) as usize;
        let mut out = Vec::new();
        for i in 0..total {
            let (l, r) = f(i);
            a.push(l, r);
            if (i + 1) % step == 0 {
                out.push(a.frame(0));
            }
        }
        out
    }

    fn band_of(hz: f32) -> usize {
        let r = (BAND_HI / BAND_LO).powf(1.0 / (BANDS - 1) as f32);
        ((hz / BAND_LO).ln() / r.ln()).round() as usize
    }

    fn sine(hz: f32, amp: f32) -> impl Fn(usize) -> (f32, f32) {
        move |i| {
            let v = (2.0 * std::f32::consts::PI * hz * i as f32 / RATE as f32).sin() * amp;
            (v, v)
        }
    }

    #[test]
    fn sine_lands_in_its_band() {
        for hz in [60.0, 1000.0, 8000.0] {
            let mut a = Analyzer::new(RATE);
            let f = feed(&mut a, 1.0, sine(hz, 0.5));
            let last = f.last().unwrap();
            assert_eq!(last.bands.len(), BANDS);
            let i = band_of(hz);
            assert!(last.bands[i] > 0.8, "{hz} Hz: band {i} = {}", last.bands[i]);
            for (j, &b) in last.bands.iter().enumerate() {
                if j + 3 < i || j > i + 3 {
                    assert!(b < 0.25, "{hz} Hz: band {j} = {b} {:?}", last.bands);
                }
            }
        }
    }

    /// Raw band energy in dB (before tilt / shape / gain), summed over the 3 bands around `hz`.
    fn raw_db_around(a: &Analyzer, hz: f32) -> f32 {
        let i = band_of(hz);
        let p: f32 = (i - 1..=i + 1)
            .map(|j| {
                let b = &a.bands[j];
                band_power(if b.hi_res { &a.hi_fft.power } else { &a.lo_fft.power }, b.lo, b.hi)
            })
            .sum();
        db_pow(p)
    }

    #[test]
    fn band_energy_is_calibrated_in_both_resolutions() {
        // A sine of amplitude 0.5 is −9 dB RMS; its energy must land in its bands in either FFT.
        for hz in [80.0, 400.0, 700.0, 5000.0] {
            let mut a = Analyzer::new(RATE);
            feed(&mut a, 0.2, sine(hz, 0.5));
            let db = raw_db_around(&a, hz);
            assert!((db + 9.0).abs() < 1.0, "{hz} Hz: {db} dB");
        }
    }

    #[test]
    fn auto_gain_uses_full_height_for_quiet_and_loud() {
        for amp in [0.5f32, 0.02] {
            let mut a = Analyzer::new(RATE);
            let f = feed(&mut a, 4.0, sine(1000.0, amp));
            let v = f.last().unwrap().bands[band_of(1000.0)];
            assert!(v > 0.85, "amp {amp}: {v}");
        }
    }

    #[test]
    fn silence_is_zero() {
        let mut a = Analyzer::new(RATE);
        feed(&mut a, 1.0, sine(1000.0, 0.5));
        let f = feed(&mut a, 0.5, |_| (0.0, 0.0));
        let last = f.last().unwrap();
        assert!(last.bands.iter().all(|&b| b == 0.0), "{:?}", last.bands);
        assert_eq!(last.rms_l, 0.0);
    }

    #[test]
    fn meters_rms_and_peak() {
        // Amplitude 0.5: RMS −9 dB → (−9+30)/30 = 0.70 (no boost at the target level); peak −6 dB → 0.80.
        let mut a = Analyzer::new(RATE);
        let f = feed(&mut a, 2.0, sine(1000.0, 0.5));
        let l = f.last().unwrap();
        assert!((l.rms_r - 0.70).abs() < 0.03, "rms {}", l.rms_r);
        assert!((l.peak_l - 0.80).abs() < 0.03, "peak {}", l.peak_l);
        // Quiet master (−35 dB RMS) gets the display boost (max 15 dB) after a few seconds.
        let mut q = Analyzer::new(RATE);
        let f = feed(&mut q, 6.0, sine(1000.0, 0.025));
        let l = f.last().unwrap();
        assert!(l.rms_l > 0.25 && l.rms_l < 0.45, "quiet rms {}", l.rms_l);
    }

    /// A drum-like hit every 0.5 s over a busy bed (a loud sustained chord + noise): the onset strength
    /// stands out on every hit, and the frame that carries it is shown (heard time = window end −
    /// LOOKAHEAD_S, as in the app) within one frame of the hit.
    #[test]
    fn onset_marks_hits_on_time() {
        for rate in [44100u32, 48000, 96000, 192000] {
            let mut a = Analyzer::new(rate);
            let fs = rate as f32;
            let period = (0.5 * fs) as usize;
            let mut seed = 1u32;
            let step = rate as usize / 60;
            let (mut on, mut times) = (Vec::new(), Vec::new());
            for i in 0..(8.0 * fs) as usize {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let noise = (seed >> 9) as f32 / (1u32 << 23) as f32 - 0.5;
                let t = i as f32 / fs;
                let chord = 0.2 * ((2.0 * std::f32::consts::PI * 220.0 * t).sin() + (2.0 * std::f32::consts::PI * 330.0 * t).sin());
                let since = (i % period) as f32 / fs;
                let hit = if since < 0.12 { (-since / 0.03).exp() * (0.6 * (2.0 * std::f32::consts::PI * 60.0 * since).sin() + 0.8 * noise) } else { 0.0 };
                let v = chord + 0.03 * noise + hit;
                a.push(v, v);
                if (i + 1) % step == 0 {
                    let f = a.frame(0);
                    on.push(f.onset);
                    times.push((i + 1) as f32 / fs - LOOKAHEAD_S);
                }
            }
            let mut lags = Vec::new();
            let (mut at_hits, mut between) = (Vec::new(), Vec::new());
            for k in 2..15 {
                let hit_t = k as f32 * 0.5;
                let near: Vec<usize> = (0..on.len()).filter(|&j| (times[j] - hit_t).abs() < 0.1).collect();
                let best = *near.iter().max_by(|&&x, &&y| on[x].partial_cmp(&on[y]).unwrap()).unwrap();
                lags.push(times[best] - hit_t);
                at_hits.push(on[best]);
                between.extend((0..on.len()).filter(|&j| (times[j] - hit_t - 0.25).abs() < 0.1).map(|j| on[j]));
            }
            lags.sort_by(|x, y| x.partial_cmp(y).unwrap());
            let med = lags[lags.len() / 2];
            assert!(med.abs() <= 0.017, "{rate} Hz: median lag {:.1} ms {lags:?}", med * 1000.0);
            let weakest_hit = at_hits.iter().cloned().fold(f32::MAX, f32::min);
            let loudest_bed = between.iter().cloned().fold(0.0, f32::max);
            assert!(weakest_hit > 3.0 * loudest_bed, "{rate} Hz: hits {at_hits:?} vs bed max {loudest_bed}");
        }
    }

    #[test]
    fn onset_is_quiet_on_silence_and_a_steady_tone() {
        let mut a = Analyzer::new(RATE);
        let f = feed(&mut a, 1.0, |_| (0.0, 0.0));
        assert!(f.iter().all(|x| x.onset == 0.0 && x.onset_low == 0.0));
        let f = feed(&mut a, 3.0, sine(440.0, 0.5));
        let tail = &f[f.len() - 60..];
        assert!(tail.iter().all(|x| x.onset < 0.3), "{:?}", tail.iter().map(|x| x.onset).collect::<Vec<_>>());
    }

    /// The window follows the renderer's clock: delay = frames drained past (heard + lookahead).
    #[test]
    fn analysis_follows_the_heard_point() {
        let sh = Shared::new();
        assert_eq!(heard_window(&sh, 10_000, RATE).0, 0, "no clock yet: the newest frames");
        sh.viz_clock.store(VizClock::pack(5_000, VizClock::ticks()), Ordering::Release);
        let la = (LOOKAHEAD_S * RATE as f32) as usize;
        let (d, _) = heard_window(&sh, 10_000, RATE);
        assert!(d <= 10_000 - 5_000 - la && d + 200 >= 10_000 - 5_000 - la, "{d}");
        // never past what was drained
        assert_eq!(heard_window(&sh, 4_000, RATE).0, 0);
    }
}
