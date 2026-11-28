//! Decoding layer.
//!
//! Everything that turns a file (or a CUE time range of a file) into interleaved `f32` frames sits
//! behind the [`Decoder`] trait. Two implementations:
//! - [`symph::SymphoniaDecoder`] — pure-Rust primary path (FLAC, ALAC/AAC in MP4, MP3, WAV, AIFF,
//!   Vorbis/OGG, CAF, MKV/WebM-PCM …). Sample-accurate seeking, encoder delay/padding trimmed.
//! - [`ffmpeg::FfmpegDecoder`] — fallback for what Symphonia can't open (WavPack, DSD, APE, WMA, TTA,
//!   Musepack, Opus …): spawns `ffmpeg` writing raw `f32le` to a pipe. Seeking = respawn with `-ss`.
//!
//! Ranges: `open_decoder(path, start, end)` takes *absolute* file seconds (CUE `INDEX 01` positions).
//! Frame positions inside a decoder are tracked in frames since file start so the range end can be
//! enforced sample-exactly and moved later (`set_end`) — that is how consecutive CUE tracks of the
//! same image file are played seamlessly: the same decoder simply continues.
//!
//! A future non-file source (e.g. librespot for the planned Spotify view) only needs to implement
//! [`Decoder`]; the rest of the engine never looks at paths.

pub mod ffmpeg;
pub mod symph;

use std::path::Path;
use std::sync::{Arc, RwLock};

/// Static description of what a decoder produces.
#[derive(Debug, Clone, PartialEq)]
pub struct SourceInfo {
    /// Rate of the frames `read` returns (for DSD via ffmpeg this is the PCM rate, e.g. 176400).
    pub sample_rate: u32,
    pub channels: usize,
    /// Native bit depth of the source (None for lossy codecs).
    pub bits: Option<u32>,
    pub lossless: bool,
    /// Display codec name ("FLAC", "ALAC", "AAC", "MP3", "WavPack", "DSD64", …).
    pub codec: String,
    /// Length of the decoded range in seconds, if known.
    pub duration: Option<f64>,
    /// True when the decoded samples are the exact source samples (false for DSD→PCM conversion).
    /// Lossy codecs count as exact: their decoder output *is* the signal.
    pub exact: bool,
}

/// A decoder over a time range of one source.
///
/// Contract:
/// - `read` appends at least one frame of interleaved f32 samples (`info().channels` per frame) to
///   `out` and returns `Ok(true)`, or returns `Ok(false)` at the end of the range (nothing appended).
/// - `seek(sec)` positions at `sec` seconds *relative to the range start*.
/// - `set_end(abs)` moves the range end (absolute seconds in the file, None = file end). Used to
///   continue into the next CUE track of the same file without reopening.
pub trait Decoder: Send {
    fn info(&self) -> &SourceInfo;
    fn read(&mut self, out: &mut Vec<f32>) -> anyhow::Result<bool>;
    fn seek(&mut self, sec: f64) -> anyhow::Result<()>;
    fn set_end(&mut self, end_abs: Option<f64>);
    /// Absolute start of the range in seconds.
    fn range_start(&self) -> f64;
    /// Frames remaining until the range end, if known (used for crossfade timing).
    fn remaining_frames(&self) -> Option<u64>;
}

/// Extensions that always go to ffmpeg (Symphonia has no demuxer/decoder for them).
const FFMPEG_EXTS: &[&str] = &[
    "wv", "dsf", "dff", "ape", "wma", "tta", "mpc", "opus", "tak", "ac3", "dts", "mka", "ofr",
];

/// Factory for a non-file source: `(uri, start_abs_sec, end_abs_sec)` → decoder.
pub type SchemeFactory = Arc<dyn Fn(&str, f64, Option<f64>) -> anyhow::Result<Box<dyn Decoder>> + Send + Sync>;

static SCHEMES: RwLock<Vec<(&'static str, SchemeFactory)>> = RwLock::new(Vec::new());

/// Route paths starting with `prefix` (e.g. `"spotify:"`) to `f` instead of the file decoders.
/// Registering the same prefix again replaces the factory.
pub fn register_decoder_scheme(prefix: &'static str, f: SchemeFactory) {
    let mut s = SCHEMES.write().unwrap_or_else(|e| e.into_inner());
    s.retain(|(p, _)| *p != prefix);
    s.push((prefix, f));
}

fn scheme_factory(path: &Path) -> Option<(String, SchemeFactory)> {
    let s = path.to_str()?;
    let schemes = SCHEMES.read().unwrap_or_else(|e| e.into_inner());
    schemes.iter().find(|(p, _)| s.starts_with(p)).map(|(_, f)| (s.to_string(), f.clone()))
}

/// True when `path` is handled by a registered scheme (a non-file source such as `spotify:`).
pub fn is_scheme_path(path: &Path) -> bool {
    scheme_factory(path).is_some()
}

/// Why a source could not be opened / read. Decoders attach it to the `anyhow` chain
/// ([`SourceError`]) so the player can tell the user what happened without parsing messages.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceErrorKind {
    /// The file does not exist (deleted, moved, drive offline).
    NotFound,
    /// No decoder understands it (unknown format, no audio stream).
    Unsupported,
    /// The format needs `ffmpeg`, which was not found.
    NoDecoder,
    /// A remote source is unreachable / timed out / dropped the stream.
    Network,
}

/// A typed cause in an `anyhow` chain (see [`source_error_kind`]). Scheme decoders (other crates)
/// may attach it too: `Err(SourceError::new(SourceErrorKind::Network, "…"))`.
#[derive(Debug)]
pub struct SourceError {
    pub kind: SourceErrorKind,
    msg: String,
}

impl SourceError {
    #[allow(clippy::new_ret_no_self)] // always used as the error of an `anyhow::Result`
    pub fn new(kind: SourceErrorKind, msg: impl Into<String>) -> anyhow::Error {
        anyhow::Error::new(SourceError { kind, msg: msg.into() })
    }
}

impl std::fmt::Display for SourceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.msg)
    }
}

impl std::error::Error for SourceError {}

/// Classify an open / read error: a [`SourceError`] anywhere in the chain, else an `io::Error`
/// (not found → `NotFound`; timeouts and connection errors → `Network`).
pub fn source_error_kind(e: &anyhow::Error) -> Option<SourceErrorKind> {
    use std::io::ErrorKind as K;
    if let Some(s) = e.downcast_ref::<SourceError>() {
        return Some(s.kind);
    }
    for c in e.chain() {
        if let Some(s) = c.downcast_ref::<SourceError>() {
            return Some(s.kind);
        }
        if let Some(io) = c.downcast_ref::<std::io::Error>() {
            match io.kind() {
                K::NotFound => return Some(SourceErrorKind::NotFound),
                K::TimedOut
                | K::WouldBlock
                | K::ConnectionReset
                | K::ConnectionAborted
                | K::ConnectionRefused
                | K::NotConnected
                | K::BrokenPipe
                | K::NetworkUnreachable
                | K::HostUnreachable
                | K::NetworkDown => return Some(SourceErrorKind::Network),
                _ => {}
            }
        }
    }
    None
}

/// Open `path` for the range `[start, end)` (absolute seconds; `end = None` → file end).
/// Registered schemes (see [`register_decoder_scheme`]) first, then Symphonia, then ffmpeg.
///
/// Blocking: a cold disk, a network source or an `ffmpeg` spawn can take seconds. The player never
/// calls this on its engine / producer / output threads (see `opener.rs`).
pub fn open_decoder(path: &Path, start: f64, end: Option<f64>) -> anyhow::Result<Box<dyn Decoder>> {
    if let Some((uri, f)) = scheme_factory(path) {
        return f(&uri, start, end);
    }
    if !path.exists() {
        return Err(SourceError::new(SourceErrorKind::NotFound, format!("file not found: {}", path.display())));
    }
    if !prefers_ffmpeg(path) {
        match symph::SymphoniaDecoder::open(path, start, end) {
            Ok(d) => return Ok(Box::new(d)),
            Err(e) => log::debug!("symphonia can't open {}: {e:#}; trying ffmpeg", path.display()),
        }
    }
    match ffmpeg::FfmpegDecoder::open(path, start, end) {
        Ok(d) => Ok(Box::new(d)),
        // Whatever ffmpeg said in detail: for the user it is "this file cannot be played".
        Err(e) if source_error_kind(&e).is_none() => Err(e.context(SourceError { kind: SourceErrorKind::Unsupported, msg: "no decoder can open this file".into() })),
        Err(e) => Err(e),
    }
}

/// True for extensions Symphonia can't handle. Never let Symphonia probe these: its MP3 reader may
/// "find" sync words in arbitrary data and decode garbage.
pub(crate) fn prefers_ffmpeg(path: &Path) -> bool {
    let ext = path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).unwrap_or_default();
    FFMPEG_EXTS.contains(&ext.as_str())
}

/// Convert seconds to a frame index, rounding to nearest.
pub(crate) fn sec_to_frames(sec: f64, rate: u32) -> u64 {
    if sec <= 0.0 {
        0
    } else {
        (sec * rate as f64).round() as u64
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Write a 16-bit PCM WAV for tests. Returns the path.
    pub(crate) fn write_test_wav(
        dir: &Path,
        name: &str,
        rate: u32,
        channels: u16,
        frames: usize,
        f: impl Fn(usize, usize) -> f32,
    ) -> std::path::PathBuf {
        let p = dir.join(name);
        let mut data = Vec::with_capacity(frames * channels as usize * 2);
        for i in 0..frames {
            for c in 0..channels as usize {
                let v = (f(i, c).clamp(-1.0, 1.0) * 32767.0).round() as i16;
                data.extend_from_slice(&v.to_le_bytes());
            }
        }
        let mut w = Vec::new();
        w.extend_from_slice(b"RIFF");
        w.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
        w.extend_from_slice(b"WAVEfmt ");
        w.extend_from_slice(&16u32.to_le_bytes());
        w.extend_from_slice(&1u16.to_le_bytes());
        w.extend_from_slice(&channels.to_le_bytes());
        w.extend_from_slice(&rate.to_le_bytes());
        w.extend_from_slice(&(rate * channels as u32 * 2).to_le_bytes());
        w.extend_from_slice(&(channels * 2).to_le_bytes());
        w.extend_from_slice(&16u16.to_le_bytes());
        w.extend_from_slice(b"data");
        w.extend_from_slice(&(data.len() as u32).to_le_bytes());
        w.extend_from_slice(&data);
        std::fs::write(&p, w).unwrap();
        p
    }

    pub(crate) fn temp_dir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("riff-engine-test-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn read_all(d: &mut dyn Decoder) -> Vec<f32> {
        let mut out = Vec::new();
        while d.read(&mut out).unwrap() {}
        out
    }

    #[test]
    fn decodes_generated_wav() {
        let dir = temp_dir("wav");
        let p = write_test_wav(&dir, "ramp.wav", 44100, 2, 44100, |i, c| {
            if c == 0 { (i % 100) as f32 / 200.0 } else { -0.25 }
        });
        let mut d = open_decoder(&p, 0.0, None).unwrap();
        assert_eq!(d.info().sample_rate, 44100);
        assert_eq!(d.info().channels, 2);
        assert_eq!(d.info().bits, Some(16));
        assert!(d.info().lossless);
        let s = read_all(d.as_mut());
        assert_eq!(s.len(), 44100 * 2);
        // Sample 10 of the left channel: 10/200 = 0.05 (16-bit quantized).
        assert!((s[20] - 0.05).abs() < 1e-3, "{}", s[20]);
        assert!((s[21] + 0.25).abs() < 1e-3);
    }

    #[test]
    fn cue_range_math() {
        let dir = temp_dir("cue");
        // Left channel encodes the frame index so we can verify exact range boundaries.
        let p = write_test_wav(&dir, "idx.wav", 8000, 1, 8000 * 3, |i, _| (i % 8000) as f32 / 8000.0);
        // [1.0, 2.0) → exactly 8000 frames, first one has value 0 (frame 8000 % 8000).
        let mut d = open_decoder(&p, 1.0, Some(2.0)).unwrap();
        assert!((d.info().duration.unwrap() - 1.0).abs() < 1e-9);
        let s = read_all(d.as_mut());
        assert_eq!(s.len(), 8000);
        assert!(s[0].abs() < 1e-3);
        assert!((s[100] - 100.0 / 8000.0).abs() < 1e-3);
        // Continuation: extend end to 2.5 s after reaching 2.0 s → 4000 more frames, seamless.
        d.set_end(Some(2.5));
        let s2 = read_all(d.as_mut());
        assert_eq!(s2.len(), 4000);
        assert!(s2[0].abs() < 1e-3); // frame 16000 % 8000 == 0
        // Seek relative to range start: 0.5 s → frame 12000 → value 4000/8000.
        d.seek(0.5).unwrap();
        let mut o = Vec::new();
        assert!(d.read(&mut o).unwrap());
        assert!((o[0] - 0.5).abs() < 1e-3, "{}", o[0]);
        // Open-ended range: from 2.5 s to file end → 4000 frames.
        let mut d = open_decoder(&p, 2.5, None).unwrap();
        assert_eq!(read_all(d.as_mut()).len(), 4000);
    }
}

/// Manual check on real files: `RIFF_TEST_FILE=<path> cargo test -p riff-engine real_file_ -- --ignored`.
/// Opening at an offset must yield exactly the same samples as decoding from 0 and skipping.
#[cfg(test)]
mod real_file_tests {
    use super::*;

    #[test]
    #[ignore]
    fn real_file_seek_accuracy() {
        let Ok(p) = std::env::var("RIFF_TEST_FILE") else { return };
        let path = Path::new(&p);
        let mut full = open_decoder(path, 0.0, Some(31.0)).unwrap();
        let rate = full.info().sample_rate;
        let ch = full.info().channels;
        let mut all = Vec::new();
        while full.read(&mut all).unwrap() {}
        for &t in &[10.0, 17.3, 30.0] {
            let mut d = open_decoder(path, t, Some(t + 0.5)).unwrap();
            let mut part = Vec::new();
            while d.read(&mut part).unwrap() {}
            let off = sec_to_frames(t, rate) as usize * ch;
            let n = part.len().min(all.len().saturating_sub(off));
            let max_diff = (0..n).map(|i| (all[off + i] - part[i]).abs()).fold(0f32, f32::max);
            eprintln!("{} @ {t}s: {} frames, max diff {max_diff}", d.info().codec, part.len() / ch);
            assert_eq!(part.len() / ch, (rate as f64 * 0.5).round() as usize);
            assert!(max_diff < 1e-6 || !d.info().lossless && max_diff < 0.05, "max diff {max_diff}");
        }
    }
}
