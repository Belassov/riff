//! Seekbar waveform: `compute_peaks(path, start, end, n)` → `n` max-abs values normalized to 0..1.
//!
//! Speed: Symphonia-decodable files are split into time slices decoded in parallel (each worker
//! opens its own decoder and seeks — cheap for FLAC/ALAC/MP3/MP4). DSF (DSD) is read natively: the
//! 1-bit stream's local density of ones *is* the signal, so a popcount over ~5 kHz-wide windows
//! (two cascaded boxcars) gives the envelope without any DSD→PCM conversion. Other ffmpeg-only
//! formats (WavPack, APE, …) are decoded by parallel ffmpeg processes downmixed to mono at 8 kHz;
//! WavPack's length comes from its block header (no ffprobe round trip).
//! The caller (app) should run this off the UI thread and cache.

use crate::decode::ffmpeg::ffmpeg_path;
use crate::decode::symph::SymphoniaDecoder;
use crate::decode::Decoder;
use anyhow::{anyhow, Context};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::process::{Command, Stdio};

/// Slice workers running at once, over *all* `compute_peaks` calls in the process. Each request
/// splits itself into up to `workers()` slices; without a shared limit, skipping quickly through
/// a few tracks stacked that many threads — or ffmpeg processes — per request on top of each
/// other. The extra requests now queue for a slot instead (results are unchanged).
struct Slots {
    free: parking_lot::Mutex<usize>,
    cv: parking_lot::Condvar,
}

fn slots() -> &'static Slots {
    static S: std::sync::OnceLock<Slots> = std::sync::OnceLock::new();
    S.get_or_init(|| Slots { free: parking_lot::Mutex::new(workers()), cv: parking_lot::Condvar::new() })
}

/// One slice worker's slot (returned on drop — also when the worker fails or panics).
struct Slot;

impl Slot {
    fn take() -> Slot {
        let s = slots();
        let mut free = s.free.lock();
        while *free == 0 {
            s.cv.wait(&mut free);
        }
        *free -= 1;
        Slot
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        let s = slots();
        *s.free.lock() += 1;
        s.cv.notify_one();
    }
}

/// Add a block of interleaved frames, whose first frame is `first` (relative to the range start),
/// into the buckets.
fn accumulate(peaks: &mut [f32], total: u64, first: u64, data: &[f32], ch: usize) {
    let n = peaks.len() as u64;
    let frames = (data.len() / ch) as u64;
    let mut f = 0u64;
    while f < frames {
        let abs = first + f;
        if abs >= total {
            break;
        }
        let b = abs * n / total;
        // First frame of the next bucket.
        let next = ((b + 1) * total).div_ceil(n);
        let upto = (next - first).min(frames);
        let s = &data[(f as usize) * ch..(upto as usize) * ch];
        let m = s.iter().fold(0f32, |a, &x| a.max(x.abs()));
        let slot = &mut peaks[b as usize];
        if m > *slot {
            *slot = m;
        }
        f = upto;
    }
}

fn normalize(mut v: Vec<f32>) -> Vec<f32> {
    let max = v.iter().fold(0f32, |a, &b| a.max(b));
    if max > 0.0 {
        for x in &mut v {
            *x = (*x / max).min(1.0);
        }
    }
    v
}

/// Compute `n` waveform peaks for the range `[start, end)` (absolute seconds; `end = None` → EOF).
pub fn compute_peaks(path: &Path, start: f64, end: Option<f64>, n: usize) -> anyhow::Result<Vec<f32>> {
    compute_peaks_cancellable(path, start, end, n, &|| false)
}

/// The error a cancelled [`compute_peaks_cancellable`] returns.
#[derive(Debug)]
pub struct PeaksCancelled;
impl std::fmt::Display for PeaksCancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("waveform computation cancelled")
    }
}
impl std::error::Error for PeaksCancelled {}

/// [`compute_peaks`] that gives up (error [`PeaksCancelled`]) soon after `cancel()` turns true — checked
/// between decoded buffers and before every ffmpeg slice. The app uses it to drop the work for a track the user
/// has already skipped, so the waveform of the track now playing is not stuck behind it.
pub fn compute_peaks_cancellable(path: &Path, start: f64, end: Option<f64>, n: usize, cancel: &(dyn Fn() -> bool + Sync)) -> anyhow::Result<Vec<f32>> {
    let n = n.max(1);
    if let Some(h) = dsf_header(path) {
        return peaks_dsf(path, &h, start, end, n, cancel);
    }
    if crate::decode::prefers_ffmpeg(path) {
        return peaks_ffmpeg(path, start, end, n, cancel);
    }
    match SymphoniaDecoder::open(path, start, end) {
        Ok(d) => peaks_symphonia(path, d, start, end, n, cancel),
        Err(_) => peaks_ffmpeg(path, start, end, n, cancel),
    }
}

fn check(cancel: &(dyn Fn() -> bool + Sync)) -> anyhow::Result<()> {
    if cancel() {
        Err(PeaksCancelled.into())
    } else {
        Ok(())
    }
}

fn peaks_symphonia(path: &Path, first: SymphoniaDecoder, start: f64, end: Option<f64>, n: usize, cancel: &(dyn Fn() -> bool + Sync)) -> anyhow::Result<Vec<f32>> {
    let info = first.info().clone();
    let rate = info.sample_rate;
    let ch = info.channels;
    let Some(dur) = info.duration.filter(|d| *d > 0.0) else {
        // Unknown length: decode serially, then bucket.
        let mut d = first;
        let mut all = Vec::new();
        let mut buf = Vec::new();
        while { buf.clear(); d.read(&mut buf)? } {
            check(cancel)?;
            all.extend(buf.chunks_exact(ch).map(|f| f.iter().fold(0f32, |a, &x| a.max(x.abs()))));
        }
        let total = all.len().max(1) as u64;
        let mut peaks = vec![0f32; n];
        accumulate(&mut peaks, total, 0, &all, 1);
        return Ok(normalize(peaks));
    };
    let total = ((dur * rate as f64).round() as u64).max(1);
    let k = (((dur / 15.0).ceil()) as usize).clamp(1, workers());
    let mut first = Some(first);
    let results: Vec<anyhow::Result<Vec<f32>>> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..k)
            .map(|i| {
                let d0 = if i == 0 { first.take() } else { None };
                let seg_start = start + dur * i as f64 / k as f64;
                let seg_end = if i + 1 == k { end } else { Some(start + dur * (i + 1) as f64 / k as f64) };
                let first_frame = (total as f64 * i as f64 / k as f64).round() as u64;
                s.spawn(move || -> anyhow::Result<Vec<f32>> {
                    let _slot = Slot::take();
                    let mut d = match d0 {
                        Some(mut d) => {
                            d.set_end(seg_end);
                            d
                        }
                        None => SymphoniaDecoder::open(path, seg_start, seg_end)?,
                    };
                    let mut peaks = vec![0f32; n];
                    let mut buf = Vec::with_capacity(1 << 16);
                    let mut pos = first_frame;
                    loop {
                        check(cancel)?;
                        buf.clear();
                        if !d.read(&mut buf)? {
                            break;
                        }
                        accumulate(&mut peaks, total, pos, &buf, ch);
                        pos += (buf.len() / ch) as u64;
                    }
                    Ok(peaks)
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap_or_else(|_| Err(anyhow!("peaks worker panicked")))).collect()
    });
    let mut peaks = vec![0f32; n];
    for r in results {
        for (p, v) in peaks.iter_mut().zip(r?) {
            *p = p.max(v);
        }
    }
    Ok(normalize(peaks))
}

const FF_RATE: u32 = 8000;

fn workers() -> usize {
    std::thread::available_parallelism().map_or(4, |p| p.get()).clamp(1, 12)
}

// ---- WavPack length ---------------------------------------------------------------------------

const WV_RATES: [u32; 15] =
    [6000, 8000, 9600, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 64000, 88200, 96000, 192000];

/// Duration of a WavPack file from its first block header (+ `ID_SAMPLE_RATE` for custom rates).
pub(crate) fn wavpack_duration(path: &Path) -> Option<f64> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    if ext != "wv" {
        return None;
    }
    let mut head = vec![0u8; 64 * 1024];
    let n = read_full(&mut File::open(path).ok()?, &mut head).ok()?;
    let head = &head[..n];
    let at = head.windows(4).position(|w| w == b"wvpk")?;
    parse_wavpack_block(&head[at..])
}

fn parse_wavpack_block(b: &[u8]) -> Option<f64> {
    let u32le = |o: usize| Some(u32::from_le_bytes(b.get(o..o + 4)?.try_into().ok()?));
    let ck_size = u32le(4)? as usize;
    let total_hi = *b.get(11)? as u64;
    let total_lo = u32le(12)?;
    if total_lo == u32::MAX && total_hi == 0 {
        return None; // unknown length
    }
    let total = (total_hi << 32) | total_lo as u64;
    let flags = u32le(24)?;
    let mut rate = WV_RATES.get(((flags >> 23) & 0xF) as usize).copied();
    if rate.is_none() {
        // Custom rate: metadata sub-blocks after the 32-byte header.
        let end = (8 + ck_size).min(b.len());
        let mut i = 32;
        while i + 2 <= end {
            let id = b[i];
            let (len, hdr) = if id & 0x80 != 0 {
                let l = (*b.get(i + 1)? as usize) | ((*b.get(i + 2)? as usize) << 8) | ((*b.get(i + 3)? as usize) << 16);
                (l * 2, 4)
            } else {
                (b[i + 1] as usize * 2, 2)
            };
            let data = b.get(i + hdr..i + hdr + len)?;
            let real = if id & 0x40 != 0 { len.saturating_sub(1) } else { len };
            if id & 0x3F == 0x27 && real >= 3 {
                let mut r = [0u8; 4];
                r[..real.min(4)].copy_from_slice(&data[..real.min(4)]);
                rate = Some(u32::from_le_bytes(r)).filter(|&r| r > 0);
                break;
            }
            i += hdr + len;
        }
    }
    let rate = rate?;
    (total > 0).then(|| total as f64 / rate as f64)
}

// ---- DSF (native) -------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct DsfHeader {
    pub channels: usize,
    /// 1-bit sample rate (2822400 for DSD64).
    pub rate: u32,
    /// Samples per channel.
    pub frames: u64,
    /// Bytes per channel block (4096).
    pub block: usize,
    pub data_off: u64,
}

pub(crate) fn dsf_header(path: &Path) -> Option<DsfHeader> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    if ext != "dsf" {
        return None;
    }
    let mut b = [0u8; 92];
    File::open(path).ok()?.read_exact(&mut b).ok()?;
    parse_dsf_header(&b)
}

fn parse_dsf_header(b: &[u8; 92]) -> Option<DsfHeader> {
    let u32le = |o: usize| u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]);
    let u64le = |o: usize| u64::from(u32le(o)) | (u64::from(u32le(o + 4)) << 32);
    if &b[0..4] != b"DSD " || &b[28..32] != b"fmt " || &b[80..84] != b"data" {
        return None;
    }
    let channels = u32le(52) as usize;
    let rate = u32le(56);
    let bits = u32le(60);
    let frames = u64le(64);
    let block = u32le(72) as usize;
    let ok = (1..=8).contains(&channels) && rate >= 1_000_000 && bits == 1 && block > 0 && block.is_multiple_of(128);
    ok.then_some(DsfHeader { channels, rate, frames, block, data_off: 92 })
}

fn peaks_dsf(path: &Path, h: &DsfHeader, start: f64, end: Option<f64>, n: usize, cancel: &(dyn Fn() -> bool + Sync)) -> anyhow::Result<Vec<f32>> {
    // Window: ~5.5 kHz worth of bits (64 bytes at DSD64, 128 at DSD128); must divide the block.
    let mut w = 64usize;
    while w * 2 * 8 <= (h.rate / 5512) as usize && h.block.is_multiple_of(w * 2) {
        w *= 2;
    }
    let bits_w = (w * 8) as u64;
    let per_block = (h.block / w) as u64;
    let total_w = h.frames / bits_w;
    let w0 = ((start.max(0.0) * h.rate as f64) as u64 / bits_w).min(total_w);
    let w1 = end.map_or(total_w, |e| ((e * h.rate as f64) as u64 / bits_w).min(total_w)).max(w0);
    if w1 == w0 {
        return Err(anyhow!("empty DSF range in {}", path.display()));
    }
    let span = w1 - w0;
    let group = h.block * h.channels;
    let g0 = w0 / per_block;
    let g1 = (w1 - 1) / per_block + 1;
    let k = (((g1 - g0) / 64) as usize).clamp(1, workers());
    let results: Vec<anyhow::Result<Vec<f32>>> = std::thread::scope(|s| {
        let hs: Vec<_> = (0..k)
            .map(|i| {
                let ga = g0 + (g1 - g0) * i as u64 / k as u64;
                let gb = g0 + (g1 - g0) * (i as u64 + 1) / k as u64;
                s.spawn(move || -> anyhow::Result<Vec<f32>> {
                    let _slot = Slot::take();
                    let mut peaks = vec![0f32; n];
                    let mut f = File::open(path)?;
                    f.seek(SeekFrom::Start(h.data_off + ga * group as u64))?;
                    let mut buf = vec![0u8; group * 16];
                    let mut prev = vec![0f32; h.channels];
                    let mut g = ga;
                    while g < gb {
                        check(cancel)?;
                        let want = ((gb - g) as usize).min(16) * group;
                        let got = read_full(&mut f, &mut buf[..want])? / group;
                        if got == 0 {
                            break;
                        }
                        for gi in 0..got {
                            let base = gi * group;
                            for wi in 0..per_block {
                                let widx = (g + gi as u64) * per_block + wi;
                                if widx < w0 || widx >= w1 {
                                    continue;
                                }
                                let mut m = 0f32;
                                for (c, pv) in prev.iter_mut().enumerate() {
                                    let o = base + c * h.block + wi as usize * w;
                                    let ones: u32 = buf[o..o + w].iter().map(|b| b.count_ones()).sum();
                                    let v = 2.0 * ones as f32 / (w * 8) as f32 - 1.0;
                                    // Two cascaded boxcars (triangle) for more HF-noise rejection.
                                    m = m.max((0.5 * (v + *pv)).abs());
                                    *pv = v;
                                }
                                let b = ((widx - w0) * n as u64 / span) as usize;
                                if m > peaks[b] {
                                    peaks[b] = m;
                                }
                            }
                        }
                        g += got as u64;
                    }
                    Ok(peaks)
                })
            })
            .collect();
        hs.into_iter().map(|h| h.join().unwrap_or_else(|_| Err(anyhow!("peaks worker panicked")))).collect()
    });
    let mut peaks = vec![0f32; n];
    for r in results {
        for (p, v) in peaks.iter_mut().zip(r?) {
            *p = p.max(v);
        }
    }
    Ok(normalize(peaks))
}

fn read_full(f: &mut File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut got = 0;
    while got < buf.len() {
        match f.read(&mut buf[got..])? {
            0 => break,
            k => got += k,
        }
    }
    Ok(got)
}

/// Upper bound for one ffmpeg waveform slice before killing a stalled child process.
const FF_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(45);

/// Decode `[start, start+len)` (or to EOF) with ffmpeg as mono f32 at 8 kHz.
/// Kills the child process if `cancel()` turns true or `FF_TIMEOUT` elapses.
fn ffmpeg_mono(ff: &Path, path: &Path, start: f64, len: Option<f64>, cancel: &(dyn Fn() -> bool + Sync)) -> anyhow::Result<Vec<f32>> {
    use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
    check(cancel)?;
    let mut c = Command::new(ff);
    c.args(["-nostdin", "-hide_banner", "-loglevel", "error"]);
    if start > 0.0 {
        c.args(["-ss", &format!("{start:.6}")]);
    }
    if let Some(l) = len {
        c.args(["-t", &format!("{:.6}", l.max(0.0))]);
    }
    c.arg("-i").arg(path);
    c.args(["-map", "0:a:0", "-vn", "-ac", "1", "-ar", &FF_RATE.to_string(), "-f", "f32le", "-acodec", "pcm_f32le", "-"]);
    c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000);
    }
    let mut child = c.spawn().context("spawn ffmpeg")?;
    let mut stdout = child.stdout.take().unwrap();
    let child = parking_lot::Mutex::new(child);
    let done = AtomicBool::new(false);
    // 0 = ok, 1 = cancelled, 2 = timed out
    let abort = AtomicU8::new(0);
    let mut bytes = Vec::new();
    let read_res = std::thread::scope(|s| {
        let child_ref = &child;
        let done_ref = &done;
        let abort_ref = &abort;
        s.spawn(move || {
            let started = std::time::Instant::now();
            while !done_ref.load(Ordering::Acquire) {
                if cancel() {
                    abort_ref.store(1, Ordering::Release);
                    let _ = child_ref.lock().kill();
                    break;
                }
                if started.elapsed() >= FF_TIMEOUT {
                    abort_ref.store(2, Ordering::Release);
                    let _ = child_ref.lock().kill();
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        });
        let r = stdout.read_to_end(&mut bytes);
        done.store(true, Ordering::Release);
        r
    });
    let _ = child.into_inner().wait();
    match abort.load(Ordering::Acquire) {
        1 => return Err(PeaksCancelled.into()),
        2 => return Err(anyhow!("ffmpeg waveform timed out for {}", path.display())),
        _ => {}
    }
    read_res?;
    Ok(bytes.as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes(*b)).collect())
}

/// ffmpeg path: probe the duration, then decode time slices in parallel ffmpeg processes
/// (DSD→PCM and 192 kHz WavPack are CPU-heavy, so this scales well).
fn peaks_ffmpeg(path: &Path, start: f64, end: Option<f64>, n: usize, cancel: &(dyn Fn() -> bool + Sync)) -> anyhow::Result<Vec<f32>> {
    let ff = ffmpeg_path().ok_or_else(|| anyhow!("ffmpeg not found"))?;
    let file_dur = wavpack_duration(path).or_else(|| crate::decode::ffmpeg::probe_duration(path));
    let dur = match (end, file_dur) {
        (Some(e), _) => Some(e - start),
        (None, Some(d)) => Some(d - start),
        _ => None,
    }
    .filter(|d| *d > 0.0);
    let Some(dur) = dur else {
        let _slot = Slot::take();
        let samples = ffmpeg_mono(ff, path, start, None, cancel)?;
        if samples.is_empty() {
            return Err(anyhow!("ffmpeg produced no audio"));
        }
        let mut peaks = vec![0f32; n];
        accumulate(&mut peaks, samples.len() as u64, 0, &samples, 1);
        return Ok(normalize(peaks));
    };
    let total = ((dur * FF_RATE as f64).round() as u64).max(1);
    // ffmpeg start-up (~0.1 s each) dominates beyond ~8 processes.
    let k = ((dur / 20.0).ceil() as usize).clamp(1, workers().min(8));
    let results: Vec<anyhow::Result<(u64, Vec<f32>)>> = std::thread::scope(|s| {
        let hs: Vec<_> = (0..k)
            .map(|i| {
                let a = dur * i as f64 / k as f64;
                let len = if i + 1 == k { end.map(|_| dur - a) } else { Some(dur / k as f64) };
                s.spawn(move || {
                    let _slot = Slot::take(); // also caps the ffmpeg processes alive at once
                    check(cancel)?;
                    let first = (a * FF_RATE as f64).round() as u64;
                    ffmpeg_mono(ff, path, start + a, len, cancel).map(|v| (first, v))
                })
            })
            .collect();
        hs.into_iter().map(|h| h.join().unwrap_or_else(|_| Err(anyhow!("peaks worker panicked")))).collect()
    });
    let mut peaks = vec![0f32; n];
    let mut got = 0usize;
    for r in results {
        let (first, v) = r?;
        got += v.len();
        accumulate(&mut peaks, total, first, &v, 1);
    }
    if got == 0 {
        return Err(anyhow!("ffmpeg produced no audio for {}", path.display()));
    }
    Ok(normalize(peaks))
}

#[cfg(test)]
mod tests {
    /// Timing probe on a real file: `RIFF_PEAKS_FILE=<flac> RIFF_PEAKS_START=<s> RIFF_PEAKS_END=<s>
    /// cargo test -p riff-engine --release peaks_timing -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn peaks_timing() {
        let Ok(f) = std::env::var("RIFF_PEAKS_FILE") else { return };
        let start: f64 = std::env::var("RIFF_PEAKS_START").ok().and_then(|s| s.parse().ok()).unwrap_or(0.0);
        let end: Option<f64> = std::env::var("RIFF_PEAKS_END").ok().and_then(|s| s.parse().ok());
        let p = std::path::Path::new(&f);
        let t = std::time::Instant::now();
        let d0 = super::SymphoniaDecoder::open(p, 0.0, None).unwrap();
        println!("open at 0 (probe only): {:?} (duration {:?})", t.elapsed(), d0.info().duration);
        let t = std::time::Instant::now();
        let d = super::SymphoniaDecoder::open(p, start, end).unwrap();
        println!("open+seek: {:?} (duration {:?})", t.elapsed(), d.info().duration);
        let t = std::time::Instant::now();
        let v = super::compute_peaks(p, start, end, 1024).unwrap();
        println!("peaks: {:?} ({} values)", t.elapsed(), v.len());
    }
    use super::*;
    use crate::decode::tests::{temp_dir, write_test_wav};

    #[test]
    fn bucket_math() {
        let mut p = vec![0f32; 4];
        let data: Vec<f32> = (0..10).map(|i| i as f32 / 10.0).collect();
        accumulate(&mut p, 10, 0, &data, 1);
        // Buckets: frames [0,3) [3,5) [5,8) [8,10)
        assert_eq!(p, vec![0.2, 0.4, 0.7, 0.9]);
    }

    #[test]
    fn wavpack_header_duration() {
        // 384 kHz (custom rate → ID_SAMPLE_RATE sub-block), 35 953 920 samples = 93.63 s.
        let mut b = vec![0u8; 32];
        b[..4].copy_from_slice(b"wvpk");
        b[4..8].copy_from_slice(&100u32.to_le_bytes());
        b[12..16].copy_from_slice(&35_953_920u32.to_le_bytes());
        b[24..28].copy_from_slice(&(15u32 << 23).to_le_bytes());
        b.extend_from_slice(&[0x21, 2, 1, 2, 3, 4]); // another sub-block (4 bytes)
        b.extend_from_slice(&[0x27 | 0x40, 2, 0x00, 0xDC, 0x05, 0]); // rate 384000, odd size → 3 bytes
        assert!((parse_wavpack_block(&b).unwrap() - 93.63).abs() < 1e-6);
        // Standard rate index (44.1k = 9).
        b[24..28].copy_from_slice(&(9u32 << 23).to_le_bytes());
        b[12..16].copy_from_slice(&441_000u32.to_le_bytes());
        assert!((parse_wavpack_block(&b).unwrap() - 10.0).abs() < 1e-9);
        // Unknown length / truncated header.
        b[12..16].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(parse_wavpack_block(&b).is_none());
        assert!(parse_wavpack_block(&b[..10]).is_none());
    }

    #[test]
    fn dsf_peaks_follow_density() {
        // DSD64 stereo, 2 s: first half 50 % ones (silence), second half ≈ 97 % ones (loud).
        let dir = temp_dir("dsf");
        let rate = 2_822_400u32;
        let frames = rate as u64 * 2;
        let block = 4096usize;
        let groups = (frames / 8).div_ceil(block as u64) as usize;
        let mut data = Vec::with_capacity(groups * block * 2);
        for g in 0..groups {
            let loud = (g * block * 8) as u64 >= frames / 2;
            for _c in 0..2 {
                for i in 0..block {
                    data.push(if loud {
                        if i % 5 == 0 {
                            0xEF
                        } else {
                            0xFF
                        }
                    } else {
                        0x55
                    });
                }
            }
        }
        let mut f = Vec::new();
        f.extend_from_slice(b"DSD ");
        f.extend_from_slice(&28u64.to_le_bytes());
        f.extend_from_slice(&(92 + data.len() as u64).to_le_bytes());
        f.extend_from_slice(&0u64.to_le_bytes());
        f.extend_from_slice(b"fmt ");
        f.extend_from_slice(&52u64.to_le_bytes());
        for v in [1u32, 0, 2, 2, rate, 1] {
            f.extend_from_slice(&v.to_le_bytes());
        }
        f.extend_from_slice(&frames.to_le_bytes());
        f.extend_from_slice(&(block as u32).to_le_bytes());
        f.extend_from_slice(&0u32.to_le_bytes());
        f.extend_from_slice(b"data");
        f.extend_from_slice(&(12 + data.len() as u64).to_le_bytes());
        f.extend_from_slice(&data);
        let p = dir.join("t.dsf");
        std::fs::write(&p, f).unwrap();
        let h = dsf_header(&p).unwrap();
        assert_eq!((h.channels, h.rate, h.frames, h.block), (2, rate, frames, block));
        let v = compute_peaks(&p, 0.0, None, 100).unwrap();
        assert_eq!(v.len(), 100);
        assert!(v[20] < 0.05, "silence {}", v[20]);
        assert!(v[80] > 0.95, "loud {}", v[80]);
        // Range: second half only → loud everywhere.
        let v = compute_peaks(&p, 1.0, Some(2.0), 10).unwrap();
        assert!(v.iter().all(|&x| x > 0.9), "{v:?}");
    }

    #[test]
    fn peaks_of_wav() {
        let dir = temp_dir("peaks");
        // 2 s: first half quiet (0.1), second half loud (0.8).
        let p = write_test_wav(&dir, "pk.wav", 8000, 2, 16000, |i, _| if i < 8000 { 0.1 } else { -0.8 });
        let v = compute_peaks(&p, 0.0, None, 100).unwrap();
        assert_eq!(v.len(), 100);
        assert!((v[10] - 0.125).abs() < 0.01, "{}", v[10]);
        assert!((v[90] - 1.0).abs() < 1e-6);
    }

    #[test]
    fn peaks_can_be_cancelled() {
        let dir = temp_dir("peaks-cancel");
        let p = write_test_wav(&dir, "pk.wav", 8000, 2, 8000 * 40, |i, _| (i % 100) as f32 / 100.0);
        let err = compute_peaks_cancellable(&p, 0.0, None, 100, &|| true).unwrap_err();
        assert!(err.downcast_ref::<PeaksCancelled>().is_some(), "{err:#}");
        // a probe that never fires changes nothing
        assert_eq!(compute_peaks_cancellable(&p, 0.0, None, 100, &|| false).unwrap(), compute_peaks(&p, 0.0, None, 100).unwrap());
    }
}
