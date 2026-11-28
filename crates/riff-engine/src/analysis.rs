//! Offline file analysis: one decode per track feeds both the EBU R128 loudness meter
//! ([`crate::loudness`]) and a long-term average spectrum (LTAS) for per-album Auto-EQ.
//!
//! **LTAS** ([`Spectrum`]): power-averaged band levels in 31 ISO 1/3-octave bands (20 Hz – 20 kHz,
//! centres `1000 · 10^(n/10)`), measured on Hann-windowed FFT frames (≈ 5.4–5.9 Hz bins, 50 %
//! overlap). Channel powers are averaged (no mono fold-down → no phase cancellation). Bands are
//! *power per band*, so pink noise reads flat.
//!
//! Gating (so silence, fade-outs and quiet codas don't tilt the average): every frame's total
//! power goes into a 1 dB level histogram that also accumulates the band powers per bin; at the
//! end, frames below −60 dBFS (absolute gate) and more than 20 dB below the mean power of the
//! remaining frames (relative gate) are dropped. Averaging powers (not dB) makes louder passages
//! count more — the spectrum is "loudness-weighted". The histogram is additive, so parallel chunks
//! merge exactly (see `loudness.rs` for the chunking scheme).
//!
//! [`analyze_album_full_with`] measures loudness and/or spectrum per item in one decode
//! (`AnalyzeOpts { threads: 1, background: true }` for the background pass).

use crate::decode::{open_decoder, Decoder};
use crate::loudness::{lufs_of, new_state, peak_of, AnalyzeOpts, Background, Loudness, MIN_CHUNK_SECS};
use anyhow::{anyhow, Context};
use ebur128::EbuR128;
use realfft::{num_complex::Complex, RealFftPlanner, RealToComplex};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Number of 1/3-octave bands (20 Hz … 20 kHz).
pub const SPECTRUM_BANDS: usize = 31;
/// Bump when the measurement changes so stored spectra get recomputed.
pub const SPECTRUM_VERSION: u32 = 1;
/// Level written for bands with no energy (or above Nyquist).
pub const SPECTRUM_FLOOR_DB: f32 = -150.0;

const ABS_GATE_DB: f64 = -60.0;
const REL_GATE_DB: f64 = -20.0;
/// Histogram: 1 dB bins covering −120 … 0 dBFS (louder frames land in the top bin).
const LEVEL_BINS: usize = 120;

/// Centre frequencies of the 31 bands (base-10 ISO series: 19.95, 25.1, 31.6 … 19953 Hz).
pub fn spectrum_centers() -> [f64; SPECTRUM_BANDS] {
    std::array::from_fn(|i| 1000.0 * 10f64.powf((i as f64 - 17.0) / 10.0))
}

/// Long-term average spectrum of one track.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Spectrum {
    /// Gated mean power per 1/3-octave band, dBFS ([`SPECTRUM_FLOOR_DB`] = no energy).
    pub bands_db: [f32; SPECTRUM_BANDS],
    /// Seconds of audio that passed the gate (weight when averaging tracks into an album).
    pub secs: f32,
}

/// Streaming LTAS accumulator (interleaved f32 in, [`Spectrum`] out).
pub(crate) struct SpectrumAcc {
    rate: u32,
    ch: usize,
    n: usize,
    hop: usize,
    fft: Arc<dyn RealToComplex<f32>>,
    window: Vec<f32>,
    /// Power → mean-square scale: 2 / (N · Σw² · channels).
    scale: f64,
    /// FFT bin → band index (`u8::MAX` = outside 20 Hz – 20 kHz).
    band_of_bin: Vec<u8>,
    pending: Vec<f32>,
    input: Vec<f32>,
    out: Vec<Complex<f32>>,
    scratch: Vec<Complex<f32>>,
    frame_bins: Vec<f64>,
    hist_n: Vec<u64>,
    hist_e: Vec<f64>,
    /// `[bin * SPECTRUM_BANDS + band]` summed band power.
    hist_b: Vec<f64>,
}

impl SpectrumAcc {
    pub(crate) fn new(rate: u32, ch: usize) -> SpectrumAcc {
        let ch = ch.max(1);
        // ≤ ~5.9 Hz per bin so the lowest bands still get at least one bin
        let n = ((rate as f64 / 5.9).ceil() as usize).next_power_of_two().clamp(1024, 1 << 16);
        let fft = RealFftPlanner::<f32>::new().plan_fft_forward(n);
        let window: Vec<f32> =
            (0..n).map(|i| (0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / n as f64).cos()) as f32).collect();
        let wsum: f64 = window.iter().map(|w| (*w as f64) * (*w as f64)).sum();
        let centers = spectrum_centers();
        let edge = 2f64.powf(1.0 / 6.0);
        let band_of_bin = (0..=n / 2)
            .map(|k| {
                let f = k as f64 * rate as f64 / n as f64;
                if k == 0 {
                    return u8::MAX;
                }
                centers.iter().position(|c| f >= c / edge && f < c * edge).map_or(u8::MAX, |b| b as u8)
            })
            .collect();
        let out = fft.make_output_vec();
        let scratch = fft.make_scratch_vec();
        SpectrumAcc {
            rate,
            ch,
            n,
            hop: n / 2,
            input: fft.make_input_vec(),
            fft,
            window,
            scale: 2.0 / (n as f64 * wsum * ch as f64),
            band_of_bin,
            pending: Vec::with_capacity(n * ch * 2),
            out,
            scratch,
            frame_bins: vec![0.0; SPECTRUM_BANDS],
            hist_n: vec![0; LEVEL_BINS],
            hist_e: vec![0.0; LEVEL_BINS],
            hist_b: vec![0.0; LEVEL_BINS * SPECTRUM_BANDS],
        }
    }

    /// Feed interleaved frames (length must be a multiple of the channel count).
    pub(crate) fn push(&mut self, s: &[f32]) {
        self.pending.extend_from_slice(s);
        let (n, ch, hop) = (self.n, self.ch, self.hop);
        let mut off = 0;
        while self.pending.len() - off >= n * ch {
            self.frame(off);
            off += hop * ch;
        }
        if off > 0 {
            self.pending.drain(..off);
        }
    }

    fn frame(&mut self, off: usize) {
        let (n, ch) = (self.n, self.ch);
        self.frame_bins.iter_mut().for_each(|b| *b = 0.0);
        for c in 0..ch {
            let src = &self.pending[off..off + n * ch];
            for (i, x) in self.input.iter_mut().enumerate() {
                *x = src[i * ch + c] * self.window[i];
            }
            if self.fft.process_with_scratch(&mut self.input, &mut self.out, &mut self.scratch).is_err() {
                return;
            }
            for (k, z) in self.out.iter().enumerate() {
                let b = self.band_of_bin[k];
                if b != u8::MAX {
                    self.frame_bins[b as usize] += (z.re as f64) * (z.re as f64) + (z.im as f64) * (z.im as f64);
                }
            }
        }
        let mut total = 0.0;
        for b in self.frame_bins.iter_mut() {
            *b *= self.scale;
            total += *b;
        }
        if total <= 1e-12 {
            return; // −120 dBFS: digital silence
        }
        let bin = ((10.0 * total.log10()).floor() + LEVEL_BINS as f64).clamp(0.0, LEVEL_BINS as f64 - 1.0) as usize;
        self.hist_n[bin] += 1;
        self.hist_e[bin] += total;
        let row = &mut self.hist_b[bin * SPECTRUM_BANDS..(bin + 1) * SPECTRUM_BANDS];
        for (h, b) in row.iter_mut().zip(&self.frame_bins) {
            *h += b;
        }
    }

    /// Add another accumulator's histogram (parallel chunks of one track).
    pub(crate) fn merge(&mut self, o: &SpectrumAcc) {
        for i in 0..LEVEL_BINS {
            self.hist_n[i] += o.hist_n[i];
            self.hist_e[i] += o.hist_e[i];
        }
        for (a, b) in self.hist_b.iter_mut().zip(&o.hist_b) {
            *a += b;
        }
    }

    /// Gated average. `None` when nothing passed the gates (silence / too short).
    pub(crate) fn finish(&self) -> Option<Spectrum> {
        let abs_bin = (ABS_GATE_DB + LEVEL_BINS as f64) as usize;
        let (n, e): (u64, f64) = (abs_bin..LEVEL_BINS).fold((0, 0.0), |(n, e), i| (n + self.hist_n[i], e + self.hist_e[i]));
        if n == 0 {
            return None;
        }
        let rel = 10.0 * (e / n as f64).log10() + REL_GATE_DB;
        // a bin covers [lvl, lvl + 1) dB: keep bins whose centre passes the relative gate
        let first = (abs_bin..LEVEL_BINS).find(|&i| i as f64 - LEVEL_BINS as f64 + 0.5 >= rel).unwrap_or(LEVEL_BINS - 1);
        let mut sum = [0f64; SPECTRUM_BANDS];
        let mut count = 0u64;
        for i in first..LEVEL_BINS {
            count += self.hist_n[i];
            for (s, h) in sum.iter_mut().zip(&self.hist_b[i * SPECTRUM_BANDS..(i + 1) * SPECTRUM_BANDS]) {
                *s += h;
            }
        }
        if count == 0 {
            return None;
        }
        let bands_db = std::array::from_fn(|b| {
            let p = sum[b] / count as f64;
            if p > 1e-15 {
                (10.0 * p.log10()) as f32
            } else {
                SPECTRUM_FLOOR_DB
            }
        });
        Some(Spectrum { bands_db, secs: (count as f64 * self.hop as f64 / self.rate as f64) as f32 })
    }
}

/// Feed a decoder into a loudness meter and/or an LTAS accumulator. The first `seed` frames only
/// warm up the loudness filters; the first `skip_spec` frames are not counted in the spectrum
/// (overlap with the previous chunk).
pub(crate) fn feed(
    d: &mut dyn Decoder,
    mut state: Option<&mut EbuR128>,
    mut spec: Option<&mut SpectrumAcc>,
    mut seed: usize,
    mut skip_spec: usize,
) -> anyhow::Result<()> {
    let ch = d.info().channels.max(1);
    let mut buf = Vec::with_capacity(1 << 16);
    loop {
        buf.clear();
        if !d.read(&mut buf)? {
            return Ok(());
        }
        let all = &buf[..buf.len() / ch * ch];
        if let Some(st) = state.as_deref_mut() {
            let mut s = all;
            if seed > 0 {
                let n = seed.min(s.len() / ch);
                st.seed_frames_f32(&s[..n * ch]).map_err(|e| anyhow!("ebur128: {e:?}"))?;
                seed -= n;
                s = &s[n * ch..];
            }
            st.add_frames_f32(s).map_err(|e| anyhow!("ebur128: {e:?}"))?;
        }
        if let Some(acc) = spec.as_deref_mut() {
            let mut s = all;
            if skip_spec > 0 {
                let n = skip_spec.min(s.len() / ch);
                skip_spec -= n;
                s = &s[n * ch..];
            }
            acc.push(s);
        }
    }
}

/// What to measure for one item.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Want {
    pub loudness: bool,
    pub spectrum: bool,
}

pub(crate) struct Measured {
    pub states: Vec<EbuR128>,
    pub peak: f64,
    pub spectrum: Option<SpectrumAcc>,
}

/// Measure one range, in up to `opts.threads` parallel chunks (see `loudness.rs` for the scheme).
pub(crate) fn measure(path: &Path, start: f64, end: Option<f64>, opts: &AnalyzeOpts, want: Want) -> anyhow::Result<Measured> {
    let mut first = open_decoder(path, start, end).with_context(|| format!("open {}", path.display()))?;
    let info = first.info().clone();
    let (rate, ch) = (info.sample_rate, info.channels.max(1));
    anyhow::ensure!(rate > 0, "sample rate 0");
    let threads = opts.threads.max(1);
    let dur = info.duration.filter(|d| d.is_finite() && *d > 0.0);
    let k = dur.map_or(1, |d| ((d / MIN_CHUNK_SECS).floor() as usize).clamp(1, threads));
    let new_st = || -> anyhow::Result<Option<EbuR128>> { want.loudness.then(|| new_state(ch, rate)).transpose() };
    let new_acc = || want.spectrum.then(|| SpectrumAcc::new(rate, ch));
    if k == 1 {
        let (mut st, mut acc) = (new_st()?, new_acc());
        feed(first.as_mut(), st.as_mut(), acc.as_mut(), 0, 0)?;
        let peak = st.as_ref().map_or(0.0, |s| peak_of(s, ch));
        return Ok(Measured { states: st.into_iter().collect(), peak, spectrum: acc });
    }
    let dur = dur.unwrap_or(0.0);
    // Chunk boundaries on the 100 ms grid (relative to the range start), in frames.
    let block = (rate / 10).max(1) as u64;
    let total = (dur * rate as f64).round() as u64;
    let bounds: Vec<u64> = (0..=k)
        .map(|i| if i == k { total } else { (total * i as u64 / k as u64) / block * block })
        .collect();
    let mut first = Some(first);
    type Part = (Option<EbuR128>, Option<SpectrumAcc>);
    let results: Vec<anyhow::Result<Part>> = std::thread::scope(|s| {
        let hs: Vec<_> = (0..k)
            .map(|i| {
                let d0 = if i == 0 { first.take() } else { None };
                let (a, b) = (bounds[i], bounds[i + 1]);
                let background = opts.background;
                s.spawn(move || -> anyhow::Result<Part> {
                    let _bg = Background::enter(background);
                    let end_abs = if i + 1 == k { end } else { Some(start + b as f64 / rate as f64) };
                    let (mut st, mut acc) = (new_st()?, new_acc());
                    match d0 {
                        Some(mut d) => {
                            d.set_end(end_abs);
                            feed(d.as_mut(), st.as_mut(), acc.as_mut(), 0, 0)?;
                        }
                        None => {
                            // 100 ms filter warm-up + 300 ms to complete the first block after `a`;
                            // the spectrum skips the whole lead (it belongs to the previous chunk).
                            let lead = (4 * block).min(a);
                            let seed = block.min(lead) as usize;
                            let from = start + (a - lead) as f64 / rate as f64;
                            let mut d = open_decoder(path, from, end_abs)?;
                            anyhow::ensure!(d.info().sample_rate == rate, "rate changed between chunks");
                            feed(d.as_mut(), st.as_mut(), acc.as_mut(), seed, lead as usize)?;
                        }
                    }
                    Ok((st, acc))
                })
            })
            .collect();
        hs.into_iter().map(|h| h.join().unwrap_or_else(|_| Err(anyhow!("analysis worker panicked")))).collect()
    });
    let parts = results.into_iter().collect::<anyhow::Result<Vec<_>>>()?;
    let mut states = Vec::new();
    let mut spectrum: Option<SpectrumAcc> = None;
    for (st, acc) in parts {
        states.extend(st);
        match (&mut spectrum, acc) {
            (Some(m), Some(a)) => m.merge(&a),
            (m @ None, a) => *m = a,
            _ => {}
        }
    }
    let peak = states.iter().map(|s| peak_of(s, ch)).fold(0.0, f64::max);
    Ok(Measured { states, peak, spectrum })
}

/// Long-term average spectrum of one range (absolute file seconds; `end = None` → file end).
/// `Ok(None)` = decodable but silent.
pub fn analyze_spectrum(path: &Path, start: f64, end: Option<f64>, opts: &AnalyzeOpts) -> anyhow::Result<Option<Spectrum>> {
    let _bg = Background::enter(opts.background);
    let m = measure(path, start, end, opts, Want { loudness: false, spectrum: true })?;
    Ok(m.spectrum.and_then(|a| a.finish()))
}

/// One item of a combined album analysis.
#[derive(Debug, Clone, PartialEq)]
pub struct AnalysisItem {
    pub path: PathBuf,
    /// Range in absolute file seconds (CUE); `end = None` → file end.
    pub start: f64,
    pub end: Option<f64>,
    /// Measure EBU R128 loudness (part of the album loudness value).
    pub loudness: bool,
    /// Measure the long-term average spectrum.
    pub spectrum: bool,
}

/// Result of [`analyze_album_full_with`]; vectors are aligned with the items.
#[derive(Debug, Clone, PartialEq)]
pub struct AlbumAnalysis {
    /// Per-item loudness (`None` = not requested or failed).
    pub loudness: Vec<Option<Loudness>>,
    /// Album loudness gated over the blocks of every item measured for loudness.
    pub album_loudness: Option<Loudness>,
    /// Per-item spectrum (`None` = not requested, failed, or silent).
    pub spectra: Vec<Option<Spectrum>>,
}

/// Loudness and/or spectrum of several tracks, each file decoded once. Items that fail are `None`
/// (logged); fails only when no item could be decoded at all.
pub fn analyze_album_full_with(items: &[AnalysisItem], opts: &AnalyzeOpts) -> anyhow::Result<AlbumAnalysis> {
    let _bg = Background::enter(opts.background);
    let mut all: Vec<EbuR128> = Vec::new();
    let mut out = AlbumAnalysis { loudness: Vec::with_capacity(items.len()), album_loudness: None, spectra: Vec::with_capacity(items.len()) };
    let mut peak = 0f64;
    let (mut ok, mut last_err) = (0usize, None);
    for t in items {
        let want = Want { loudness: t.loudness, spectrum: t.spectrum };
        if !want.loudness && !want.spectrum {
            out.loudness.push(None);
            out.spectra.push(None);
            continue;
        }
        let r = measure(&t.path, t.start, t.end, opts, want)
            .and_then(|m| Ok((if want.loudness { Some(lufs_of(&m.states)?) } else { None }, m)));
        match r {
            Ok((lufs, m)) => {
                ok += 1;
                out.loudness.push(lufs.map(|l| Loudness::from_lufs(l, m.peak)));
                out.spectra.push(m.spectrum.as_ref().and_then(|a| a.finish()));
                if lufs.is_some() {
                    peak = peak.max(m.peak);
                    all.extend(m.states);
                }
            }
            Err(e) => {
                log::warn!("analysis: {}: {e:#}", t.path.display());
                out.loudness.push(None);
                out.spectra.push(None);
                last_err = Some(e);
            }
        }
    }
    if ok == 0 {
        return Err(last_err.unwrap_or_else(|| anyhow!("nothing to analyze")));
    }
    if !all.is_empty() {
        out.album_loudness = Some(Loudness::from_lufs(lufs_of(&all)?, peak));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decode::tests::{temp_dir, write_test_wav};

    fn band_of(f: f64) -> usize {
        let c = spectrum_centers();
        (0..SPECTRUM_BANDS).min_by(|&a, &b| (c[a] / f).ln().abs().total_cmp(&(c[b] / f).ln().abs())).unwrap()
    }

    #[test]
    fn centers_are_iso_third_octaves() {
        let c = spectrum_centers();
        assert!((c[0] - 19.95).abs() < 0.01 && (c[17] - 1000.0).abs() < 1e-9 && (c[30] - 19952.6).abs() < 0.1);
    }

    #[test]
    fn sine_lands_in_its_band_at_the_right_level() {
        let dir = temp_dir("ltas-sine");
        let rate = 44100;
        let amp = 0.5f32;
        let p = write_test_wav(&dir, "s.wav", rate, 2, rate as usize * 6, |i, _| {
            amp * (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / rate as f32).sin()
        });
        let s = analyze_spectrum(&p, 0.0, None, &AnalyzeOpts { threads: 1, background: false }).unwrap().unwrap();
        let b = band_of(1000.0);
        // mean square of a sine = amp² / 2 → −9.03 dBFS (16-bit file: quantisation only)
        assert!((s.bands_db[b] - (10.0 * (amp * amp / 2.0).log10())).abs() < 0.3, "{:?}", s.bands_db);
        for (i, v) in s.bands_db.iter().enumerate() {
            if (i as isize - b as isize).abs() > 2 {
                assert!(*v < s.bands_db[b] - 50.0, "band {i} leaks: {v}");
            }
        }
        assert!(s.secs > 4.5 && s.secs < 6.1, "{}", s.secs);
    }

    #[test]
    fn gate_ignores_silence_and_fade() {
        // 4 s loud 250 Hz, then 4 s of a −40 dB 4 kHz "fade", then 4 s silence: the quiet 4 kHz
        // part is > 20 dB down, so the LTAS must not see it (included it would read ≈ −52 dB;
        // only the one frame straddling the step leaks a little).
        let dir = temp_dir("ltas-gate");
        let rate = 32000;
        let sec = rate as usize;
        let p = write_test_wav(&dir, "g.wav", rate, 1, sec * 12, |i, _| {
            let t = i as f32 / rate as f32;
            if i < sec * 4 {
                0.5 * (2.0 * std::f32::consts::PI * 250.0 * t).sin()
            } else if i < sec * 8 {
                0.005 * (2.0 * std::f32::consts::PI * 4000.0 * t).sin()
            } else {
                0.0
            }
        });
        let s = analyze_spectrum(&p, 0.0, None, &AnalyzeOpts { threads: 1, background: false }).unwrap().unwrap();
        assert!(s.bands_db[band_of(4000.0)] < -65.0, "{:?}", s.bands_db);
        assert!(s.secs < 4.5, "{}", s.secs);
        // silent file → None
        let z = write_test_wav(&dir, "z.wav", rate, 1, sec * 3, |_, _| 0.0);
        assert!(analyze_spectrum(&z, 0.0, None, &AnalyzeOpts { threads: 1, background: false }).unwrap().is_none());
    }

    #[test]
    fn parallel_chunks_match_serial_and_combined_matches_separate() {
        let dir = temp_dir("ltas-par");
        let rate = 16000;
        // pseudo-random noise with a level change over time
        let p = write_test_wav(&dir, "n.wav", rate, 2, rate as usize * 70, |i, c| {
            let mut x = (i as u64 * 2 + c as u64).wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            x ^= x >> 33;
            let v = (x % 20000) as f32 / 10000.0 - 1.0;
            v * if (i / (rate as usize * 10)).is_multiple_of(2) { 0.3 } else { 0.1 }
        });
        let one = analyze_spectrum(&p, 0.0, None, &AnalyzeOpts { threads: 1, background: false }).unwrap().unwrap();
        let par = analyze_spectrum(&p, 0.0, None, &AnalyzeOpts { threads: 3, background: true }).unwrap().unwrap();
        for b in 3..SPECTRUM_BANDS - 6 {
            assert!((one.bands_db[b] - par.bands_db[b]).abs() < 0.1, "band {b}: {} vs {}", one.bands_db[b], par.bands_db[b]);
        }
        assert!((one.secs - par.secs).abs() < 1.0, "{} vs {}", one.secs, par.secs);
        // white noise → power per 1/3 octave rises 1 dB per band (10 dB per decade)
        let slope = (one.bands_db[band_of(4000.0)] - one.bands_db[band_of(400.0)]) / 10.0;
        assert!((slope - 1.0).abs() < 0.15, "slope {slope}");

        let items = vec![
            AnalysisItem { path: p.clone(), start: 0.0, end: None, loudness: true, spectrum: true },
            AnalysisItem { path: p.clone(), start: 0.0, end: Some(20.0), loudness: false, spectrum: true },
            AnalysisItem { path: dir.join("missing.flac"), start: 0.0, end: None, loudness: true, spectrum: true },
        ];
        let a = analyze_album_full_with(&items, &AnalyzeOpts { threads: 1, background: false }).unwrap();
        let l = crate::loudness::analyze_loudness_with(&p, 0.0, None, &AnalyzeOpts { threads: 1, background: false }).unwrap();
        assert_eq!(a.loudness[0], Some(l));
        assert_eq!(a.loudness[1], None);
        assert_eq!(a.spectra[0], Some(one));
        assert!(a.spectra[1].is_some_and(|s| s.secs < 21.0));
        assert!(a.loudness[2].is_none() && a.spectra[2].is_none());
        assert!((a.album_loudness.unwrap().integrated_lufs - l.integrated_lufs).abs() < 1e-9);
    }
}
