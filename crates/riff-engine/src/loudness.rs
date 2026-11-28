//! EBU R128 loudness analysis → ReplayGain 2.0 values for files without RG tags.
//!
//! `analyze_loudness(path, start, end)` decodes the range (Symphonia or ffmpeg, like playback) and
//! measures integrated loudness (gated, BS.1770-4) and true peak. `analyze_album` measures several
//! tracks and also the album as a whole (gating over the combined blocks of all tracks — not an
//! average of track values).
//!
//! Speed: the range is cut into up to `AnalyzeOpts::threads` chunks analyzed in parallel. Chunk
//! boundaries sit on the 100 ms gating-block grid; every chunk after the first starts 400 ms early:
//! 100 ms only warm up the K-weighting filters (`seed_frames`), the next 300 ms complete the first
//! 400 ms block that ends 100 ms after the boundary. Merging the chunks with
//! `loudness_global_multiple` therefore sees exactly the blocks a single serial pass would.
//!
//! Everything here is blocking and thread-safe; call it from a worker thread. With
//! `AnalyzeOpts::background` every thread doing the work (the caller's included, restored after)
//! runs in Windows background mode (`THREAD_MODE_BACKGROUND_BEGIN`: lowest CPU *and* I/O
//! priority), so a library-wide pass never competes with playback.

use crate::decode::{open_decoder, Decoder};
use anyhow::{anyhow, Context};
use ebur128::{Channel, EbuR128, Mode};
use std::path::{Path, PathBuf};

/// ReplayGain 2.0 reference loudness.
pub const RG2_REFERENCE_LUFS: f64 = -18.0;

/// Result of a loudness measurement.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Loudness {
    /// Integrated loudness in LUFS (−70 for digital silence / nothing above the absolute gate).
    pub integrated_lufs: f64,
    /// True peak (4× oversampled below 96 kHz), linear (1.0 = full scale).
    pub true_peak: f32,
    /// ReplayGain 2.0 gain: −18 − LUFS (0 for silence).
    pub rg_gain_db: f32,
}

impl Loudness {
    fn from_lufs(lufs: f64, peak: f64) -> Loudness {
        if lufs.is_finite() && lufs > -70.0 {
            Loudness { integrated_lufs: lufs, true_peak: peak as f32, rg_gain_db: (RG2_REFERENCE_LUFS - lufs) as f32 }
        } else {
            Loudness { integrated_lufs: -70.0, true_peak: peak as f32, rg_gain_db: 0.0 }
        }
    }
}

/// Album analysis: per-track results (None = that track failed) and the album value.
#[derive(Debug, Clone, PartialEq)]
pub struct AlbumLoudness {
    pub tracks: Vec<Option<Loudness>>,
    pub album: Loudness,
}

/// One track to analyze: path and range in absolute file seconds (CUE), `end = None` → file end.
#[derive(Debug, Clone, PartialEq)]
pub struct LoudnessItem {
    pub path: PathBuf,
    pub start: f64,
    pub end: Option<f64>,
}

const MODE: Mode = Mode::I.union(Mode::TRUE_PEAK).union(Mode::HISTOGRAM);
/// Parallelism / priority of an analysis.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AnalyzeOpts {
    /// Worker threads per track (1 = analyze on the calling thread only).
    pub threads: usize,
    /// Run the work in OS background mode (low CPU + I/O priority).
    pub background: bool,
}

impl Default for AnalyzeOpts {
    /// Half the cores (max 8), background priority.
    fn default() -> Self {
        AnalyzeOpts {
            threads: std::thread::available_parallelism().map_or(2, |p| p.get() / 2).clamp(1, 8),
            background: true,
        }
    }
}

/// Puts the current thread into background mode for its lifetime (Windows; no-op elsewhere).
struct Background(bool);

impl Background {
    fn enter(on: bool) -> Background {
        #[cfg(windows)]
        if on {
            use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_MODE_BACKGROUND_BEGIN};
            // Fails (harmlessly) if the thread already is in background mode.
            let ok = unsafe { SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_BEGIN) }.is_ok();
            return Background(ok);
        }
        let _ = on;
        Background(false)
    }
}

impl Drop for Background {
    fn drop(&mut self) {
        #[cfg(windows)]
        if self.0 {
            use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_MODE_BACKGROUND_END};
            let _ = unsafe { SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_END) };
        }
    }
}

/// Chunks shorter than this are not worth a separate decoder.
const MIN_CHUNK_SECS: f64 = 20.0;

struct Measured {
    states: Vec<EbuR128>,
    peak: f64,
}

fn new_state(ch: usize, rate: u32) -> anyhow::Result<EbuR128> {
    let mut s = EbuR128::new(ch as u32, rate, MODE).map_err(|e| anyhow!("ebur128: {e:?}"))?;
    if ch == 1 {
        // A mono file is heard on both speakers: BS.1770 dual mono (+3 dB vs. a single channel).
        s.set_channel(0, Channel::DualMono).map_err(|e| anyhow!("ebur128: {e:?}"))?;
    }
    Ok(s)
}

fn peak_of(s: &EbuR128, ch: usize) -> f64 {
    (0..ch as u32).filter_map(|c| s.true_peak(c).ok()).fold(0.0, f64::max)
}

/// Feed a decoder into `state`. The first `seed` frames only warm up the filters.
fn feed(d: &mut dyn Decoder, state: &mut EbuR128, mut seed: usize) -> anyhow::Result<()> {
    let ch = d.info().channels.max(1);
    let mut buf = Vec::with_capacity(1 << 16);
    loop {
        buf.clear();
        if !d.read(&mut buf)? {
            return Ok(());
        }
        let mut s = &buf[..buf.len() / ch * ch];
        if seed > 0 {
            let n = seed.min(s.len() / ch);
            state.seed_frames_f32(&s[..n * ch]).map_err(|e| anyhow!("ebur128: {e:?}"))?;
            seed -= n;
            s = &s[n * ch..];
        }
        state.add_frames_f32(s).map_err(|e| anyhow!("ebur128: {e:?}"))?;
    }
}

fn measure(path: &Path, start: f64, end: Option<f64>, opts: &AnalyzeOpts) -> anyhow::Result<Measured> {
    let mut first = open_decoder(path, start, end).with_context(|| format!("open {}", path.display()))?;
    let info = first.info().clone();
    let (rate, ch) = (info.sample_rate, info.channels.max(1));
    anyhow::ensure!(rate > 0, "sample rate 0");
    let threads = opts.threads.max(1);
    let dur = info.duration.filter(|d| d.is_finite() && *d > 0.0);
    let k = dur.map_or(1, |d| ((d / MIN_CHUNK_SECS).floor() as usize).clamp(1, threads));
    if k == 1 {
        let mut st = new_state(ch, rate)?;
        feed(first.as_mut(), &mut st, 0)?;
        let peak = peak_of(&st, ch);
        return Ok(Measured { states: vec![st], peak });
    }
    let dur = dur.unwrap_or(0.0);
    // Chunk boundaries on the 100 ms grid (relative to the range start), in frames.
    let block = (rate / 10).max(1) as u64;
    let total = (dur * rate as f64).round() as u64;
    let bounds: Vec<u64> = (0..=k)
        .map(|i| if i == k { total } else { (total * i as u64 / k as u64) / block * block })
        .collect();
    let mut first = Some(first);
    let results: Vec<anyhow::Result<EbuR128>> = std::thread::scope(|s| {
        let hs: Vec<_> = (0..k)
            .map(|i| {
                let d0 = if i == 0 { first.take() } else { None };
                let (a, b) = (bounds[i], bounds[i + 1]);
                let background = opts.background;
                s.spawn(move || -> anyhow::Result<EbuR128> {
                    let _bg = Background::enter(background);
                    let end_abs = if i + 1 == k { end } else { Some(start + b as f64 / rate as f64) };
                    let mut st = new_state(ch, rate)?;
                    match d0 {
                        Some(mut d) => {
                            d.set_end(end_abs);
                            feed(d.as_mut(), &mut st, 0)?;
                        }
                        None => {
                            // 100 ms filter warm-up + 300 ms to complete the first block after `a`.
                            let lead = (4 * block).min(a);
                            let seed = block.min(lead) as usize;
                            let from = start + (a - lead) as f64 / rate as f64;
                            let mut d = open_decoder(path, from, end_abs)?;
                            anyhow::ensure!(d.info().sample_rate == rate, "rate changed between chunks");
                            feed(d.as_mut(), &mut st, seed)?;
                        }
                    }
                    Ok(st)
                })
            })
            .collect();
        hs.into_iter().map(|h| h.join().unwrap_or_else(|_| Err(anyhow!("loudness worker panicked")))).collect()
    });
    let states = results.into_iter().collect::<anyhow::Result<Vec<_>>>()?;
    let peak = states.iter().map(|s| peak_of(s, ch)).fold(0.0, f64::max);
    Ok(Measured { states, peak })
}

fn lufs_of(states: &[EbuR128]) -> anyhow::Result<f64> {
    EbuR128::loudness_global_multiple(states.iter()).map_err(|e| anyhow!("ebur128: {e:?}"))
}

/// Measure one track (range in absolute file seconds; `end = None` → file end).
pub fn analyze_loudness(path: &Path, start: f64, end: Option<f64>) -> anyhow::Result<Loudness> {
    analyze_loudness_with(path, start, end, &AnalyzeOpts::default())
}

/// [`analyze_loudness`] with explicit parallelism / priority.
pub fn analyze_loudness_with(path: &Path, start: f64, end: Option<f64>, opts: &AnalyzeOpts) -> anyhow::Result<Loudness> {
    let _bg = Background::enter(opts.background);
    let m = measure(path, start, end, opts)?;
    Ok(Loudness::from_lufs(lufs_of(&m.states)?, m.peak))
}

/// Measure the tracks of one album: each track's own loudness plus the album loudness (gated over
/// all tracks' blocks together, as ReplayGain album gain is defined). Tracks that fail to decode
/// are `None` and left out of the album value; fails only if no track could be measured.
pub fn analyze_album(tracks: &[LoudnessItem]) -> anyhow::Result<AlbumLoudness> {
    analyze_album_with(tracks, &AnalyzeOpts::default())
}

/// [`analyze_album`] with explicit parallelism / priority (background pass: `threads: 1`).
pub fn analyze_album_with(tracks: &[LoudnessItem], opts: &AnalyzeOpts) -> anyhow::Result<AlbumLoudness> {
    let _bg = Background::enter(opts.background);
    let mut all: Vec<EbuR128> = Vec::new();
    let mut out = Vec::with_capacity(tracks.len());
    let mut peak = 0f64;
    let mut last_err = None;
    for t in tracks {
        match measure(&t.path, t.start, t.end, opts).and_then(|m| Ok((lufs_of(&m.states)?, m))) {
            Ok((lufs, m)) => {
                out.push(Some(Loudness::from_lufs(lufs, m.peak)));
                peak = peak.max(m.peak);
                all.extend(m.states);
            }
            Err(e) => {
                log::warn!("loudness: {}: {e:#}", t.path.display());
                out.push(None);
                last_err = Some(e);
            }
        }
    }
    if all.is_empty() {
        return Err(last_err.unwrap_or_else(|| anyhow!("no tracks")));
    }
    Ok(AlbumLoudness { tracks: out, album: Loudness::from_lufs(lufs_of(&all)?, peak) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decode::tests::{temp_dir, write_test_wav};

    fn sine(amp: f32, rate: u32) -> impl Fn(usize, usize) -> f32 {
        move |i, _| amp * (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / rate as f32).sin()
    }

    #[test]
    fn sine_1k_matches_bs1770() {
        // BS.1770: the −0.691 constant cancels the K-filter gain at 1 kHz, so a 1 kHz sine reads
        // 10·log10(Σ mean squares). Amplitude 0.5 in both channels: 2 × 0.125 → −6.02 LUFS.
        let dir = temp_dir("lufs");
        let rate = 48000;
        let p = write_test_wav(&dir, "sine.wav", rate, 2, rate as usize * 10, sine(0.5, rate));
        let l = analyze_loudness(&p, 0.0, None).unwrap();
        let expect = -6.02;
        assert!((l.integrated_lufs - expect).abs() < 0.2, "{l:?} vs {expect}");
        assert!((l.rg_gain_db as f64 - (-18.0 - l.integrated_lufs)).abs() < 1e-4);
        assert!((l.true_peak - 0.5).abs() < 0.02, "{l:?}");
    }

    #[test]
    fn parallel_chunks_match_serial() {
        // 70 s → 3 parallel chunks; the level changes over time so a wrong merge would show.
        let dir = temp_dir("lufs-par");
        let rate = 8000;
        let p = write_test_wav(&dir, "steps.wav", rate, 1, rate as usize * 70, |i, _| {
            let amp = 0.05 + 0.4 * ((i / (rate as usize * 7)) % 3) as f32;
            amp * (2.0 * std::f32::consts::PI * 440.0 * i as f32 / rate as f32).sin()
        });
        let par = analyze_loudness_with(&p, 0.0, None, &AnalyzeOpts { threads: 4, background: true }).unwrap();
        let one = analyze_loudness_with(&p, 0.0, None, &AnalyzeOpts { threads: 1, background: false }).unwrap();
        let mut d = open_decoder(&p, 0.0, None).unwrap();
        let mut st = new_state(1, rate).unwrap();
        feed(d.as_mut(), &mut st, 0).unwrap();
        let serial = st.loudness_global().unwrap();
        assert!((par.integrated_lufs - serial).abs() < 0.02, "par {} serial {serial}", par.integrated_lufs);
        assert!((one.integrated_lufs - serial).abs() < 1e-9);
    }

    #[test]
    fn album_gates_combined_and_silence_is_neutral() {
        let dir = temp_dir("lufs-album");
        let rate = 8000;
        let loud = write_test_wav(&dir, "loud.wav", rate, 2, rate as usize * 5, sine(0.5, rate));
        let quiet = write_test_wav(&dir, "quiet.wav", rate, 2, rate as usize * 5, sine(0.25, rate));
        let silent = write_test_wav(&dir, "silent.wav", rate, 2, rate as usize * 2, |_, _| 0.0);
        let items: Vec<LoudnessItem> = [&loud, &quiet, &silent]
            .iter()
            .map(|p| LoudnessItem { path: (*p).clone(), start: 0.0, end: None })
            .chain(std::iter::once(LoudnessItem { path: dir.join("missing.flac"), start: 0.0, end: None }))
            .collect();
        let a = analyze_album(&items).unwrap();
        let (l, q) = (a.tracks[0].unwrap(), a.tracks[1].unwrap());
        assert!((l.integrated_lufs - q.integrated_lufs - 6.02).abs() < 0.2);
        assert_eq!(a.tracks[2].unwrap().rg_gain_db, 0.0); // silence: no gain
        assert!(a.tracks[3].is_none());
        // Energy-weighted (louder track dominates: −8.06 vs mean −9.03), not the mean of the two.
        let mean = (l.integrated_lufs + q.integrated_lufs) / 2.0;
        assert!(a.album.integrated_lufs > mean + 0.6, "{a:?}");
        assert!(a.album.integrated_lufs < l.integrated_lufs);
        assert!((a.album.true_peak - 0.5).abs() < 0.02);
    }
}

/// Manual check on real files (timing + values):
/// `RIFF_TEST_FILE=<path> cargo test -p riff-engine --release real_loudness -- --ignored --nocapture`
#[cfg(test)]
mod real_file_tests {
    use super::*;

    #[test]
    #[ignore]
    fn real_loudness_timing() {
        let Ok(p) = std::env::var("RIFF_TEST_FILE") else { return };
        let t = std::time::Instant::now();
        let l = analyze_loudness(Path::new(&p), 0.0, None).unwrap();
        eprintln!(
            "loudness: {:.2} LUFS, true peak {:.4} ({:.2} dBTP), RG {:+.2} dB in {:.0} ms",
            l.integrated_lufs,
            l.true_peak,
            20.0 * l.true_peak.log10(),
            l.rg_gain_db,
            t.elapsed().as_secs_f64() * 1000.0
        );
    }
}
