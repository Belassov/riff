//! Seekbar waveform: `compute_peaks(path, start, end, n)` → `n` max-abs values normalized to 0..1.
//!
//! Speed: Symphonia-decodable files are split into up to 8 time slices decoded in parallel
//! (each worker opens its own decoder and seeks — cheap for FLAC/ALAC/MP3). ffmpeg-only formats
//! (WavPack, DSD, …) are decoded by a single ffmpeg process downmixed to mono at 8 kHz, which is
//! plenty for a 1024-bucket overview. The caller (app) should run this off the UI thread and cache.

use crate::decode::ffmpeg::ffmpeg_path;
use crate::decode::symph::SymphoniaDecoder;
use crate::decode::Decoder;
use anyhow::{anyhow, Context};
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};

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
    let n = n.max(1);
    if crate::decode::prefers_ffmpeg(path) {
        return peaks_ffmpeg(path, start, end, n);
    }
    match SymphoniaDecoder::open(path, start, end) {
        Ok(d) => peaks_symphonia(path, d, start, end, n),
        Err(_) => peaks_ffmpeg(path, start, end, n),
    }
}

fn peaks_symphonia(path: &Path, first: SymphoniaDecoder, start: f64, end: Option<f64>, n: usize) -> anyhow::Result<Vec<f32>> {
    let info = first.info().clone();
    let rate = info.sample_rate;
    let ch = info.channels;
    let Some(dur) = info.duration.filter(|d| *d > 0.0) else {
        // Unknown length: decode serially, then bucket.
        let mut d = first;
        let mut all = Vec::new();
        let mut buf = Vec::new();
        while { buf.clear(); d.read(&mut buf)? } {
            all.extend(buf.chunks_exact(ch).map(|f| f.iter().fold(0f32, |a, &x| a.max(x.abs()))));
        }
        let total = all.len().max(1) as u64;
        let mut peaks = vec![0f32; n];
        accumulate(&mut peaks, total, 0, &all, 1);
        return Ok(normalize(peaks));
    };
    let total = ((dur * rate as f64).round() as u64).max(1);
    let threads = std::thread::available_parallelism().map_or(4, |p| p.get()).min(8);
    let k = (((dur / 15.0).ceil()) as usize).clamp(1, threads);
    let mut first = Some(first);
    let results: Vec<anyhow::Result<Vec<f32>>> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..k)
            .map(|i| {
                let d0 = if i == 0 { first.take() } else { None };
                let seg_start = start + dur * i as f64 / k as f64;
                let seg_end = if i + 1 == k { end } else { Some(start + dur * (i + 1) as f64 / k as f64) };
                let first_frame = (total as f64 * i as f64 / k as f64).round() as u64;
                s.spawn(move || -> anyhow::Result<Vec<f32>> {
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

/// Decode `[start, start+len)` (or to EOF) with ffmpeg as mono f32 at 8 kHz.
fn ffmpeg_mono(ff: &Path, path: &Path, start: f64, len: Option<f64>) -> anyhow::Result<Vec<f32>> {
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
    let mut bytes = Vec::new();
    child.stdout.take().unwrap().read_to_end(&mut bytes)?;
    let _ = child.wait();
    Ok(bytes.as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes(*b)).collect())
}

/// ffmpeg path: probe the duration, then decode time slices in parallel ffmpeg processes
/// (DSD→PCM and 192 kHz WavPack are CPU-heavy, so this scales well).
fn peaks_ffmpeg(path: &Path, start: f64, end: Option<f64>, n: usize) -> anyhow::Result<Vec<f32>> {
    let ff = ffmpeg_path().ok_or_else(|| anyhow!("ffmpeg not found"))?;
    let file_dur = crate::decode::ffmpeg::probe_duration(path);
    let dur = match (end, file_dur) {
        (Some(e), _) => Some(e - start),
        (None, Some(d)) => Some(d - start),
        _ => None,
    }
    .filter(|d| *d > 0.0);
    let Some(dur) = dur else {
        let samples = ffmpeg_mono(ff, path, start, None)?;
        if samples.is_empty() {
            return Err(anyhow!("ffmpeg produced no audio for {}", path.display()));
        }
        let mut peaks = vec![0f32; n];
        accumulate(&mut peaks, samples.len() as u64, 0, &samples, 1);
        return Ok(normalize(peaks));
    };
    let total = ((dur * FF_RATE as f64).round() as u64).max(1);
    let threads = std::thread::available_parallelism().map_or(4, |p| p.get()).min(8);
    let k = ((dur / 20.0).ceil() as usize).clamp(1, threads);
    let results: Vec<anyhow::Result<(u64, Vec<f32>)>> = std::thread::scope(|s| {
        let hs: Vec<_> = (0..k)
            .map(|i| {
                let a = dur * i as f64 / k as f64;
                let len = if i + 1 == k { end.map(|_| dur - a) } else { Some(dur / k as f64) };
                s.spawn(move || {
                    let first = (a * FF_RATE as f64).round() as u64;
                    ffmpeg_mono(ff, path, start + a, len).map(|v| (first, v))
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
    fn peaks_of_wav() {
        let dir = temp_dir("peaks");
        // 2 s: first half quiet (0.1), second half loud (0.8).
        let p = write_test_wav(&dir, "pk.wav", 8000, 2, 16000, |i, _| if i < 8000 { 0.1 } else { -0.8 });
        let v = compute_peaks(&p, 0.0, None, 100).unwrap();
        assert_eq!(v.len(), 100);
        assert!((v[10] - 0.125).abs() < 0.01, "{}", v[10]);
        assert!((v[90] - 1.0).abs() < 1e-6);
    }
}
