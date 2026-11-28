//! Visualization: spectrum bands + L/R peak/RMS of the post-DSP output, ~60 Hz.
//!
//! The renderer copies its output (L/R pairs) into a lock-free ring only while viz is enabled
//! (`Shared::viz_enabled`), so the cost is zero when the panel is hidden. This thread drains the
//! ring into a history, and every 16.7 ms analyzes the window that is being *heard* right now
//! (history end minus device latency): 4096-point Hann FFT of the mono mix → 36 log-spaced bands
//! 31 Hz–16 kHz (max magnitude per band, dBFS −62..−4 mapped to 0..1) and peak/RMS per channel
//! over the last 1/60 s (dBFS −50..0 mapped to 0..1, meter-style).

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
const HIST: usize = 16384;
const BAND_LO: f32 = 31.0;
const BAND_HI: f32 = 16000.0;
const DB_FLOOR: f32 = -62.0;
const DB_CEIL: f32 = -4.0;
const METER_FLOOR: f32 = -50.0;

pub(crate) enum VizCmd {
    Attach { ring: Consumer<f32>, rate: u32 },
    Detach,
    Enable(bool),
    Shutdown,
}

/// Spectrum/level analyzer over a rolling history of stereo samples.
pub struct Analyzer {
    rate: u32,
    fft: Arc<dyn RealToComplex<f32>>,
    window: Vec<f32>,
    input: Vec<f32>,
    spectrum: Vec<realfft::num_complex::Complex<f32>>,
    scratch: Vec<realfft::num_complex::Complex<f32>>,
    mags: Vec<f32>,
    /// Per band: (first bin, last bin, center bin as float).
    bands: Vec<(usize, usize, f32)>,
    hl: Vec<f32>,
    hr: Vec<f32>,
    w: usize,
}

impl Analyzer {
    pub fn new(rate: u32) -> Analyzer {
        let fft = RealFftPlanner::<f32>::new().plan_fft_forward(FFT_N);
        let window = (0..FFT_N)
            .map(|i| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / FFT_N as f32).cos())
            .collect();
        let df = rate as f32 / FFT_N as f32;
        let ratio = (BAND_HI / BAND_LO).powf(1.0 / (BANDS - 1) as f32);
        let half = ratio.sqrt();
        let nyq_bin = FFT_N / 2;
        let bands = (0..BANDS)
            .map(|i| {
                let c = BAND_LO * ratio.powi(i as i32);
                let lo = ((c / half) / df).ceil() as usize;
                let hi = (((c * half) / df).floor() as usize).min(nyq_bin);
                (lo, hi, (c / df).min(nyq_bin as f32))
            })
            .collect();
        Analyzer {
            rate,
            input: fft.make_input_vec(),
            spectrum: fft.make_output_vec(),
            scratch: fft.make_scratch_vec(),
            fft,
            window,
            mags: vec![0.0; FFT_N / 2 + 1],
            bands,
            hl: vec![0.0; HIST],
            hr: vec![0.0; HIST],
            w: 0,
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
    }

    /// Analyze the window ending `delay` frames before the newest sample.
    pub fn frame(&mut self, delay: usize) -> VizFrame {
        let delay = delay.min(HIST - FFT_N);
        let end = (self.w + HIST - delay) % HIST; // exclusive
        let start = (end + HIST - FFT_N) % HIST;
        for i in 0..FFT_N {
            let k = (start + i) % HIST;
            self.input[i] = 0.5 * (self.hl[k] + self.hr[k]) * self.window[i];
        }
        let _ = self.fft.process_with_scratch(&mut self.input, &mut self.spectrum, &mut self.scratch);
        let norm = 4.0 / FFT_N as f32; // 2 / sum(hann)
        for (m, c) in self.mags.iter_mut().zip(self.spectrum.iter()) {
            *m = c.norm() * norm;
        }
        let map = |amp: f32| {
            let db = 20.0 * amp.max(1e-9).log10();
            ((db - DB_FLOOR) / (DB_CEIL - DB_FLOOR)).clamp(0.0, 1.0)
        };
        let mut bands = Vec::with_capacity(BANDS);
        for &(lo, hi, c) in &self.bands {
            let amp = if lo <= hi {
                self.mags[lo..=hi].iter().fold(0f32, |a, &b| a.max(b))
            } else {
                // Narrower than one bin: interpolate at the center frequency.
                let i = c.floor() as usize;
                let t = c - i as f32;
                let j = (i + 1).min(self.mags.len() - 1);
                self.mags[i] * (1.0 - t) + self.mags[j] * t
            };
            bands.push(map(amp));
        }
        let n = ((self.rate / 60) as usize).clamp(256, FFT_N);
        let (mut pl, mut pr, mut sl, mut sr) = (0f32, 0f32, 0f32, 0f32);
        for i in 0..n {
            let k = (end + HIST - n + i) % HIST;
            let (l, r) = (self.hl[k], self.hr[k]);
            pl = pl.max(l.abs());
            pr = pr.max(r.abs());
            sl += l * l;
            sr += r * r;
        }
        let meter = |amp: f32| {
            let db = 20.0 * amp.max(1e-9).log10();
            ((db - METER_FLOOR) / -METER_FLOOR).clamp(0.0, 1.0)
        };
        VizFrame {
            bands,
            peak_l: meter(pl),
            peak_r: meter(pr),
            rms_l: meter((sl / n as f32).sqrt()),
            rms_r: meter((sr / n as f32).sqrt()),
        }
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
                let pairs = r.slots() / 2;
                if pairs > 0 {
                    if let Ok(c) = r.read_chunk(pairs * 2) {
                        let (x, y) = c.as_slices();
                        let mut it = x.iter().chain(y.iter());
                        while let (Some(&l), Some(&rr)) = (it.next(), it.next()) {
                            a.push(l, rr);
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
            }
        })
        .expect("spawn viz thread")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sine_lands_in_its_band() {
        let rate = 48000;
        let mut a = Analyzer::new(rate);
        for i in 0..HIST {
            let v = (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / rate as f32).sin() * 0.5;
            a.push(v, v);
        }
        let f = a.frame(0);
        assert_eq!(f.bands.len(), BANDS);
        // Band nearest 1 kHz: c_i = 31 * r^i → i = ln(1000/31)/ln(r).
        let r = (BAND_HI / BAND_LO).powf(1.0 / 35.0);
        let i = ((1000.0f32 / 31.0).ln() / r.ln()).round() as usize;
        assert!(f.bands[i] > 0.9, "band {i} = {}", f.bands[i]); // −6 dBFS → (−6+62)/58 ≈ 0.97
        assert!(f.bands[0] < 0.2 && f.bands[35] < 0.2, "{:?}", f.bands);
        // Peak −6 dBFS → (−6+50)/50 = 0.88; RMS −9 dBFS → 0.82.
        assert!((f.peak_l - 0.88).abs() < 0.02, "{}", f.peak_l);
        assert!((f.rms_r - 0.82).abs() < 0.02, "{}", f.rms_r);
    }
}
