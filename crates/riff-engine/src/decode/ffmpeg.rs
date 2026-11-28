//! ffmpeg fallback decoder.
//!
//! Used for formats Symphonia can't open (WavPack, DSD .dsf/.dff, APE, WMA, TTA, Musepack, Opus, …).
//! We spawn `ffmpeg` (no console window) writing raw interleaved `f32le` to stdout and read exactly
//! as many frames as the range allows — never more, so `set_end` can extend a CUE range seamlessly.
//! Seeking kills the process and respawns it with an input-side `-ss` (accurate for audio).
//! DSD is converted to PCM by ffmpeg at 176.4 kHz (192 kHz for 48k-family DSD).
//!
//! Tool lookup order: `$RIFF_FFMPEG_DIR`, `<exe dir>/ffmpeg/`, `<exe dir>/`, `C:\ffmpeg\bin\`, `PATH`.
//! Probing uses `ffprobe` JSON when available, else parses the `ffmpeg -i` banner on stderr.

use super::{sec_to_frames, Decoder, SourceError, SourceErrorKind, SourceInfo};
use anyhow::{anyhow, bail, Context};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn exe_name(name: &str) -> String {
    if cfg!(windows) { format!("{name}.exe") } else { name.to_string() }
}

fn search_tool(name: &str) -> Option<PathBuf> {
    let file = exe_name(name);
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Ok(d) = std::env::var("RIFF_FFMPEG_DIR") {
        cands.push(Path::new(&d).join(&file));
    }
    if let Some(dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)) {
        cands.push(dir.join("ffmpeg").join(&file));
        cands.push(dir.join(&file));
    }
    if cfg!(windows) {
        cands.push(PathBuf::from(r"C:\ffmpeg\bin").join(&file));
    }
    if let Some(path) = std::env::var_os("PATH") {
        for d in std::env::split_paths(&path) {
            cands.push(d.join(&file));
        }
    }
    cands.into_iter().find(|p| p.is_file())
}

/// Path of `ffmpeg`, if found (cached).
pub fn ffmpeg_path() -> Option<&'static Path> {
    static P: OnceLock<Option<PathBuf>> = OnceLock::new();
    P.get_or_init(|| search_tool("ffmpeg")).as_deref()
}

/// Path of `ffprobe`, if found (cached).
pub fn ffprobe_path() -> Option<&'static Path> {
    static P: OnceLock<Option<PathBuf>> = OnceLock::new();
    P.get_or_init(|| search_tool("ffprobe")).as_deref()
}

fn command(p: &Path) -> Command {
    let mut c = Command::new(p);
    c.stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c
}

/// A probe that has not finished after this long is killed (a file on a stalled network path
/// would otherwise hang the caller — and an `ffprobe` process — forever).
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// Run a tool to completion like `Command::output`, but with a deadline. The pipes the caller
/// set to `piped()` are drained on helper threads (a full pipe would block the child).
fn output_with_timeout(c: &mut Command, limit: Duration) -> anyhow::Result<std::process::Output> {
    fn drain<R: Read + Send + 'static>(r: Option<R>) -> Option<std::thread::JoinHandle<Vec<u8>>> {
        r.map(|mut r| {
            std::thread::spawn(move || {
                let mut v = Vec::new();
                let _ = r.read_to_end(&mut v);
                v
            })
        })
    }
    let mut child = c.spawn()?;
    let (so, se) = (drain(child.stdout.take()), drain(child.stderr.take()));
    let t0 = Instant::now();
    let mut nap = Duration::from_micros(500);
    let status = loop {
        match child.try_wait()? {
            Some(s) => break s,
            None if t0.elapsed() >= limit => {
                let _ = child.kill();
                let _ = child.wait();
                // killed → the pipes are closed → the drain threads end on their own
                return Err(anyhow::Error::new(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    format!("no answer within {} s", limit.as_secs()),
                )));
            }
            None => {
                std::thread::sleep(nap);
                nap = (nap * 2).min(Duration::from_millis(10));
            }
        }
    };
    let join = |h: Option<std::thread::JoinHandle<Vec<u8>>>| h.and_then(|h| h.join().ok()).unwrap_or_default();
    Ok(std::process::Output { status, stdout: join(so), stderr: join(se) })
}

/// Raw facts about the first audio stream.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Probe {
    pub codec: String,
    pub rate: u32,
    pub channels: usize,
    pub bits: Option<u32>,
    pub duration: Option<f64>,
}

/// File duration in seconds via ffprobe/ffmpeg, if known.
pub(crate) fn probe_duration(path: &Path) -> Option<f64> {
    probe(path).ok()?.duration
}

fn probe(path: &Path) -> anyhow::Result<Probe> {
    if let Some(fp) = ffprobe_path() {
        let mut c = command(fp);
        c.args(["-v", "error", "-select_streams", "a:0", "-show_entries"])
            .arg("stream=codec_name,sample_rate,channels,bits_per_raw_sample,bits_per_sample,sample_fmt,duration:format=duration")
            .args(["-of", "json"])
            .arg(path)
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let out = output_with_timeout(&mut c, PROBE_TIMEOUT).context("run ffprobe")?;
        let v: serde_json::Value = serde_json::from_slice(&out.stdout).context("ffprobe json")?;
        let s = v["streams"].get(0).ok_or_else(|| anyhow!("ffprobe: no audio stream"))?;
        let num = |x: &serde_json::Value| -> Option<f64> {
            x.as_f64().or_else(|| x.as_str().and_then(|s| s.parse().ok()))
        };
        let mut bits = num(&s["bits_per_raw_sample"]).map(|b| b as u32).filter(|b| *b > 0);
        if bits.is_none() {
            bits = match s["sample_fmt"].as_str().unwrap_or("") {
                "s16" | "s16p" => Some(16),
                "s32" | "s32p" => Some(32),
                "u8" | "u8p" => Some(8),
                _ => None,
            };
        }
        return Ok(Probe {
            codec: s["codec_name"].as_str().unwrap_or("").to_string(),
            rate: num(&s["sample_rate"]).unwrap_or(0.0) as u32,
            channels: num(&s["channels"]).unwrap_or(2.0) as usize,
            bits,
            duration: num(&v["format"]["duration"]).or_else(|| num(&s["duration"])),
        });
    }
    let ff = ffmpeg_path().ok_or_else(|| SourceError::new(SourceErrorKind::NoDecoder, "ffmpeg not found"))?;
    let mut c = command(ff);
    c.args(["-hide_banner", "-i"]).arg(path).stdout(Stdio::null()).stderr(Stdio::piped());
    let out = output_with_timeout(&mut c, PROBE_TIMEOUT).context("run ffmpeg -i")?;
    parse_banner(&String::from_utf8_lossy(&out.stderr)).ok_or_else(|| anyhow!("ffmpeg: can't probe"))
}

/// Parse `ffmpeg -i` stderr: "Duration: 00:03:21.45, …" and "Stream #0:0: Audio: wavpack, 44100 Hz, stereo, s16p".
pub(crate) fn parse_banner(text: &str) -> Option<Probe> {
    let mut p = Probe::default();
    if let Some(i) = text.find("Duration: ") {
        let t = &text[i + 10..];
        let t = &t[..t.find(',').unwrap_or(t.len())];
        let parts: Vec<f64> = t.split(':').filter_map(|x| x.trim().parse().ok()).collect();
        if parts.len() == 3 {
            p.duration = Some(parts[0] * 3600.0 + parts[1] * 60.0 + parts[2]);
        }
    }
    let line = text.lines().find(|l| l.contains("Audio: "))?;
    let a = &line[line.find("Audio: ")? + 7..];
    let fields: Vec<&str> = a.split(',').map(str::trim).collect();
    p.codec = fields.first()?.split_whitespace().next()?.to_string();
    for f in &fields[1..] {
        if let Some(hz) = f.strip_suffix(" Hz") {
            p.rate = hz.trim().parse().ok()?;
        } else if *f == "mono" {
            p.channels = 1;
        } else if *f == "stereo" {
            p.channels = 2;
        } else if let Some(n) = f.strip_suffix(" channels") {
            p.channels = n.trim().parse().unwrap_or(2);
        } else if f.starts_with("5.1") {
            p.channels = 6;
        } else if f.starts_with("7.1") {
            p.channels = 8;
        } else if f.starts_with("s16") {
            p.bits = Some(16);
        } else if f.starts_with("s32") {
            p.bits = Some(if f.contains("(24 bit)") { 24 } else { 32 });
        }
    }
    if p.channels == 0 {
        p.channels = 2;
    }
    (p.rate > 0).then_some(p)
}

fn display_codec(codec: &str, dsd_rate: Option<u32>) -> (String, bool) {
    if let Some(r) = dsd_rate {
        return (format!("DSD{}", r / 44100), true);
    }
    let (n, lossless) = match codec {
        "wavpack" => ("WavPack", true),
        "ape" => ("APE", true),
        "tta" => ("TTA", true),
        "tak" => ("TAK", true),
        "flac" => ("FLAC", true),
        "alac" => ("ALAC", true),
        "wmalossless" => ("WMA Lossless", true),
        "wmav1" | "wmav2" | "wmapro" => ("WMA", false),
        "opus" => ("Opus", false),
        "vorbis" => ("Vorbis", false),
        "aac" => ("AAC", false),
        "mp3" | "mp3float" => ("MP3", false),
        "musepack7" | "musepack8" => ("Musepack", false),
        "ac3" | "eac3" => ("AC3", false),
        "dts" => ("DTS", false),
        c if c.starts_with("pcm_") => ("PCM", true),
        c => return (c.to_uppercase(), false),
    };
    (n.to_string(), lossless)
}

/// An ffmpeg that produces nothing for this long is killed (its blocked reader then fails).
const READ_STALL: Duration = Duration::from_secs(20);

/// A running ffmpeg whose pipe is being read. A blocking pipe read has no timeout of its own: a
/// file on a stalled network path would hang the reader (the decoder thread) for good. The
/// reader marks when it enters a read; the watchdog thread kills the process if it is still in
/// there `READ_STALL` later — the read then returns and reports a timeout.
struct Watch {
    /// Unix ms when the current read started (0 = not inside a read).
    reading_since: std::sync::atomic::AtomicI64,
    killed: std::sync::atomic::AtomicBool,
    child: parking_lot::Mutex<Option<Child>>,
}

struct Watchdog {
    list: Vec<std::sync::Weak<Watch>>,
    running: bool,
}

static WATCHDOG: parking_lot::Mutex<Watchdog> = parking_lot::Mutex::new(Watchdog { list: Vec::new(), running: false });

fn watch(w: &std::sync::Arc<Watch>) {
    let mut g = WATCHDOG.lock();
    g.list.push(std::sync::Arc::downgrade(w));
    if g.running {
        return;
    }
    g.running = true;
    let spawned = std::thread::Builder::new().name("riff-ffmpeg-watchdog".into()).spawn(|| loop {
        std::thread::sleep(Duration::from_secs(1));
        let mut g = WATCHDOG.lock();
        let now = riff_core::now_ms();
        g.list.retain(|w| {
            let Some(w) = w.upgrade() else { return false };
            let since = w.reading_since.load(std::sync::atomic::Ordering::Acquire);
            if since != 0 && now - since > READ_STALL.as_millis() as i64 && !w.killed.swap(true, std::sync::atomic::Ordering::AcqRel) {
                log::warn!("ffmpeg produced no audio for {} s — killing it", READ_STALL.as_secs());
                if let Some(c) = w.child.lock().as_mut() {
                    let _ = c.kill();
                }
            }
            true
        });
        if g.list.is_empty() {
            g.running = false; // nothing to watch: the next `watch` starts a new thread
            return;
        }
    });
    if spawned.is_err() {
        g.running = false;
    }
}

pub struct FfmpegDecoder {
    path: PathBuf,
    ffmpeg: PathBuf,
    child: Option<std::sync::Arc<Watch>>,
    stdout: Option<ChildStdout>,
    info: SourceInfo,
    /// `-ar` passed to ffmpeg (DSD only).
    out_rate_arg: Option<u32>,
    rate: u32,
    ch: usize,
    start_abs: f64,
    end: Option<u64>,
    total: Option<u64>,
    /// File frame index of the next frame to read.
    pos: u64,
    bytes: Vec<u8>,
    eof: bool,
}

impl FfmpegDecoder {
    pub fn open(path: &Path, start: f64, end: Option<f64>) -> anyhow::Result<Self> {
        let ffmpeg = ffmpeg_path().ok_or_else(|| SourceError::new(SourceErrorKind::NoDecoder, "ffmpeg not found (this format needs it)"))?;
        let p = probe(path)?;
        if p.rate == 0 {
            bail!("ffmpeg: no audio stream");
        }
        let is_dsd = p.codec.starts_with("dsd_");
        // ffmpeg reports DSD streams at bitrate/8 (DSD64 → 352800); real DSD rate = ×8.
        let dsd_rate = is_dsd.then_some(p.rate * 8);
        let out_rate_arg = dsd_rate.map(|r| if r % 44100 == 0 { 176_400 } else { 192_000 });
        let rate = out_rate_arg.unwrap_or(p.rate);
        let (codec, lossless) = display_codec(&p.codec, dsd_rate);
        let ch = p.channels.max(1);
        let total = p.duration.map(|d| sec_to_frames(d, rate));
        let end_f = end.map(|e| sec_to_frames(e, rate));
        let start_f = sec_to_frames(start, rate);
        let duration = end_f.or(total).map(|e| e.saturating_sub(start_f) as f64 / rate as f64);
        let info = SourceInfo {
            sample_rate: rate,
            channels: ch,
            bits: if is_dsd { Some(1) } else if lossless { p.bits } else { None },
            lossless,
            codec,
            duration,
            exact: !is_dsd,
        };
        let mut d = FfmpegDecoder {
            path: path.to_path_buf(),
            ffmpeg: ffmpeg.to_path_buf(),
            child: None,
            stdout: None,
            info,
            out_rate_arg,
            rate,
            ch,
            start_abs: start.max(0.0),
            end: end_f,
            total,
            pos: start_f,
            bytes: Vec::new(),
            eof: false,
        };
        d.spawn(start.max(0.0))?;
        Ok(d)
    }

    fn spawn(&mut self, at_abs: f64) -> anyhow::Result<()> {
        self.kill();
        let mut c = command(&self.ffmpeg);
        c.args(["-nostdin", "-hide_banner", "-loglevel", "error"]);
        if at_abs > 0.0 {
            c.args(["-ss", &format!("{at_abs:.6}")]);
        }
        c.arg("-i").arg(&self.path);
        c.args(["-map", "0:a:0", "-vn", "-sn", "-dn", "-f", "f32le", "-acodec", "pcm_f32le"]);
        if let Some(r) = self.out_rate_arg {
            c.args(["-ar", &r.to_string()]);
        }
        c.arg("-");
        c.stdout(Stdio::piped()).stderr(Stdio::null());
        let mut child = c.spawn().context("spawn ffmpeg")?;
        self.stdout = child.stdout.take();
        let w = std::sync::Arc::new(Watch {
            reading_since: std::sync::atomic::AtomicI64::new(0),
            killed: std::sync::atomic::AtomicBool::new(false),
            child: parking_lot::Mutex::new(Some(child)),
        });
        watch(&w);
        self.child = Some(w);
        self.pos = sec_to_frames(at_abs, self.rate);
        self.eof = false;
        Ok(())
    }

    fn kill(&mut self) {
        self.stdout = None;
        if let Some(w) = self.child.take() {
            if let Some(mut c) = w.child.lock().take() {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
    }
}

impl Drop for FfmpegDecoder {
    fn drop(&mut self) {
        self.kill();
    }
}

impl Decoder for FfmpegDecoder {
    fn info(&self) -> &SourceInfo {
        &self.info
    }

    fn read(&mut self, out: &mut Vec<f32>) -> anyhow::Result<bool> {
        const CHUNK: u64 = 4096;
        if self.eof {
            return Ok(false);
        }
        let mut want = CHUNK;
        if let Some(e) = self.end {
            if self.pos >= e {
                return Ok(false);
            }
            want = want.min(e - self.pos);
        }
        let frame_bytes = self.ch * 4;
        let need = want as usize * frame_bytes;
        self.bytes.resize(need, 0);
        let Some(so) = self.stdout.as_mut() else { return Ok(false) };
        let watch = self.child.clone();
        let mark = |ms: i64| {
            if let Some(w) = &watch {
                w.reading_since.store(ms, std::sync::atomic::Ordering::Release);
            }
        };
        mark(riff_core::now_ms()); // from here the watchdog bounds the (blocking) read
        let mut got = 0;
        let mut failed = None;
        while got < need {
            match so.read(&mut self.bytes[got..need]) {
                Ok(0) => break,
                Ok(n) => got += n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => {
                    failed = Some(e);
                    break;
                }
            }
        }
        mark(0);
        if watch.as_ref().is_some_and(|w| w.killed.load(std::sync::atomic::Ordering::Acquire)) {
            self.eof = true;
            return Err(anyhow::Error::new(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                format!("ffmpeg produced no audio for {} s", READ_STALL.as_secs()),
            )));
        }
        if let Some(e) = failed {
            return Err(anyhow!("ffmpeg pipe: {e}"));
        }
        let frames = got / frame_bytes;
        if frames == 0 {
            self.eof = true;
            return Ok(false);
        }
        if got < need {
            // Partial tail: keep only whole frames; the stream ended.
            self.eof = true;
        }
        out.reserve(frames * self.ch);
        for b in self.bytes[..frames * frame_bytes].as_chunks::<4>().0 {
            out.push(f32::from_le_bytes(*b));
        }
        self.pos += frames as u64;
        Ok(true)
    }

    fn seek(&mut self, sec: f64) -> anyhow::Result<()> {
        self.spawn(self.start_abs + sec.max(0.0))
    }

    fn set_end(&mut self, end_abs: Option<f64>) {
        self.end = end_abs.map(|e| sec_to_frames(e, self.rate));
        let start_f = sec_to_frames(self.start_abs, self.rate);
        self.info.duration =
            self.end.or(self.total).map(|e| e.saturating_sub(start_f) as f64 / self.rate as f64);
    }

    fn range_start(&self) -> f64 {
        self.start_abs
    }

    fn remaining_frames(&self) -> Option<u64> {
        Some(self.end.or(self.total)?.saturating_sub(self.pos))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A tool that does not finish in time is killed and reported as a timeout (typed, so the
    /// player can tell "source not answering" from "bad file"); a normal one returns its output.
    #[cfg(windows)]
    #[test]
    fn tool_runs_are_bounded() {
        let mut quick = Command::new("cmd");
        quick.args(["/c", "echo", "riff"]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
        let out = output_with_timeout(&mut quick, Duration::from_secs(20)).unwrap();
        assert!(out.status.success());
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "riff");
        // `ping -n 30` runs for ~29 s: must be cut off at the limit
        let mut slow = Command::new("ping");
        slow.args(["-n", "30", "127.0.0.1"]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
        let t0 = Instant::now();
        let err = output_with_timeout(&mut slow, Duration::from_millis(400)).unwrap_err();
        assert!(t0.elapsed() < Duration::from_secs(10), "not killed at the limit: {:?}", t0.elapsed());
        assert_eq!(err.downcast_ref::<std::io::Error>().map(|e| e.kind()), Some(std::io::ErrorKind::TimedOut), "{err:#}");
        assert_eq!(crate::decode::source_error_kind(&err), Some(SourceErrorKind::Network));
    }

    #[test]
    fn banner_parse() {
        let t = "Input #0, wv, from 'x.wv':\n  Duration: 00:03:21.50, start: 0.000000, bitrate: 900 kb/s\n  Stream #0:0: Audio: wavpack, 44100 Hz, stereo, s16p\n";
        let p = parse_banner(t).unwrap();
        assert_eq!(p.codec, "wavpack");
        assert_eq!(p.rate, 44100);
        assert_eq!(p.channels, 2);
        assert_eq!(p.bits, Some(16));
        assert!((p.duration.unwrap() - 201.5).abs() < 1e-9);
    }
}
