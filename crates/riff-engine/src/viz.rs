//! Visualization: spectrum bands + L/R RMS/peak of the post-DSP output, ~60 Hz.
//!
//! The renderer copies its output (L/R pairs) into a lock-free ring only while viz is enabled
//! (`Shared::viz_enabled`), so the cost is zero when the panel is hidden. This thread drains the
//! ring into a history, and every 16.7 ms analyzes the window that is being *heard* right now
//! (history end minus device latency).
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
//! Measure with `riff-play <file> --null --viz-dump out.csv` (prints distribution stats).

use crate::pipeline::Shared;
use crossbeam_channel::{Receiver, RecvTimeoutError};
use realfft::{RealFftPlanner, RealToComplex};
use riff_core::VizFrame;
use rtrb::Consumer;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const BANDS: usize = 36;
pub const FFT_N: usize = 4096;
const FFT_HI_N: usize = 1024;
/// Bands centered at/above this use the short FFT.
const SPLIT_HZ: f32 = 500.0;
const HIST: usize = 16384;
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
    }

    /// Analyze the window ending `delay` frames before the newest sample.
    pub fn frame(&mut self, delay: usize) -> VizFrame {
        let dt = (self.fresh as f32 / self.rate as f32).min(0.1);
        self.fresh = 0;
        let delay = delay.min(HIST - FFT_N);
        let end = (self.w + HIST - delay) % HIST; // exclusive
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
        VizFrame { bands, peak_l: meter(db_amp(pl)).max(rv[0]), peak_r: meter(db_amp(pr)).max(rv[1]), rms_l: rv[0], rms_r: rv[1] }
    }
}

pub(crate) fn spawn(
    shared: Arc<Shared>,
    rx: Receiver<VizCmd>,
    sink: Arc<dyn Fn(VizFrame) + Send + Sync>,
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
            loop {
                let cmd = if enabled && ring.is_some() {
                    let now = Instant::now();
                    match rx.recv_timeout(next.saturating_duration_since(now)) {
                        Ok(c) => Some(c),
                        Err(RecvTimeoutError::Timeout) => None,
                        Err(RecvTimeoutError::Disconnected) => return,
                    }
                } else {
                    match rx.recv() {
                        Ok(c) => Some(c),
                        Err(_) => return,
                    }
                };
                if let Some(c) = cmd {
                    match c {
                        VizCmd::Shutdown => return,
                        VizCmd::Attach { ring: r, rate } => {
                            ring = Some(r);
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
                // A panic in the analysis or in the app's sink must not end the visualisation
                // for the rest of the session: drop this frame, start with a fresh analyzer.
                let frame = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let pairs = r.slots() / 2;
                    if pairs > 0 {
                        if let Ok(c) = r.read_chunk(pairs * 2) {
                            let (x, y) = c.as_slices();
                            let mut it = x.iter().chain(y.iter());
                            // (the adaptive state must never see a NaN: it would stick)
                            let fin = |v: f32| if v.is_finite() { v } else { 0.0 };
                            while let (Some(&l), Some(&rr)) = (it.next(), it.next()) {
                                a.push(fin(l), fin(rr));
                            }
                            c.commit_all();
                        }
                        idle_ticks = 0;
                    } else {
                        idle_ticks += 1;
                    }
                    // Keep emitting briefly after the signal stops so the UI decays to zero, then go quiet.
                    if idle_ticks < 30 {
                        let lat = shared.latency_frames.load(Ordering::Relaxed) as usize;
                        sink(a.frame(lat));
                    }
                }));
                if let Err(p) = frame {
                    log::error!("viz thread: recovered from a panic: {}", crate::opener::panic_text(p.as_ref()));
                    let rate = a.rate();
                    an = Some(Analyzer::new(rate));
                }
            }
        })
        .expect("spawn viz thread")
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 48000;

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
}
