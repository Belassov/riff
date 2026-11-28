//! Fallback tag / duration probe through `ffmpeg` for files the built-in reader (lofty) cannot
//! parse but the player can still play through its ffmpeg decoder: WMA, MP4 files with atoms lofty
//! rejects («atom with invalid characters»), exotic containers. Without it such a track sits in
//! the library with duration 0:00, no artist / album and the file name as its title.
//!
//! How: `ffmpeg -hide_banner -nostdin -i <file>` with no output — ffmpeg prints what it found
//! (container tags, duration, the audio stream) to stderr and exits at once without decoding
//! anything; [`parse_banner`] reads that text. Nothing is written anywhere.
//!
//! Bounds: one process per file, killed after [`TIMEOUT`]; at most [`MAX_PARALLEL`] at a time
//! (the scanner reads files on all cores); at most [`MAX_STDERR`] bytes of output are kept. The
//! result is stored like any other tag read — the file is not looked at again until it changes
//! (rows that an older version left at duration 0 get exactly one retry, see `rescan.rs`).
//! No ffmpeg on the machine → no fallback, exactly the behaviour before.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use crate::tags::FileInfo;

/// A probe that has not finished after this long is killed (stalled network path, broken file).
pub const TIMEOUT: Duration = Duration::from_secs(10);
/// ffmpeg processes running at the same time.
pub const MAX_PARALLEL: usize = 4;
/// Kept bytes of ffmpeg's output (the banner of a normal file is 1–3 KB).
const MAX_STDERR: usize = 256 * 1024;

/// What ffmpeg reported about a file.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Probed {
    /// Seconds (0 = ffmpeg did not know either).
    pub duration: f64,
    /// ffmpeg's codec name of the first audio stream (`aac`, `wmav2`, `flac` …).
    pub codec: String,
    pub sample_rate: u32,
    pub channels: u32,
    pub bit_depth: Option<u32>,
    /// kb/s of the audio stream (or of the file).
    pub bitrate: Option<u32>,
    /// Lower-cased tag name → value (container tags first, then those of the audio stream).
    pub tags: Vec<(String, String)>,
}

impl Probed {
    fn tag(&self, names: &[&str]) -> Option<String> {
        names.iter().find_map(|n| self.tags.iter().find(|(k, _)| k == n).map(|(_, v)| v.clone())).filter(|v| !v.trim().is_empty())
    }

    /// Display codec name + lossless flag (`None` = keep what the extension said).
    pub fn codec_label(&self) -> Option<(&'static str, bool)> {
        Some(match self.codec.as_str() {
            "aac" => ("AAC", false),
            "mp3" | "mp3float" => ("MP3", false),
            "mp2" => ("MP2", false),
            "flac" => ("FLAC", true),
            "alac" => ("ALAC", true),
            "vorbis" => ("Vorbis", false),
            "opus" => ("Opus", false),
            "wmav1" | "wmav2" | "wmapro" | "wmavoice" => ("WMA", false),
            "wmalossless" => ("WMA Lossless", true),
            "ape" => ("APE", true),
            "wavpack" => ("WavPack", true),
            "tta" => ("TTA", true),
            "musepack7" | "musepack8" => ("Musepack", false),
            "ac3" => ("AC-3", false),
            "eac3" => ("E-AC-3", false),
            "dts" => ("DTS", false),
            c if c.starts_with("pcm_") => ("PCM", true),
            c if c.starts_with("dsd_") => ("DSD", true),
            _ => return None,
        })
    }

    /// Fill `info` (the extension-based fallback, or a lofty read that lacked the duration) with
    /// what ffmpeg knows. Values `info` already has are kept.
    pub fn apply(&self, info: &mut FileInfo) {
        if info.duration <= 0.0 {
            info.duration = self.duration;
        }
        if let Some((codec, lossless)) = self.codec_label() {
            if info.sample_rate == 0 {
                // the reader knew nothing about the stream: ffmpeg's word on the codec counts
                info.codec = codec.to_string();
                info.lossless = lossless;
            }
        }
        if info.sample_rate == 0 {
            info.sample_rate = self.sample_rate;
            if self.channels > 0 {
                info.channels = self.channels;
            }
        }
        if info.lossless && info.bit_depth.is_none() {
            info.bit_depth = self.bit_depth.or(Some(16));
        }
        if info.bitrate.is_none() {
            info.bitrate = self.bitrate.filter(|b| *b > 0);
        }
        let first_number = |s: String| s.split(['/', ' ']).next().and_then(|n| n.trim().parse::<u32>().ok()).filter(|n| *n > 0);
        let gain = |s: String| s.trim().trim_end_matches("dB").trim_end_matches("DB").trim().parse::<f32>().ok().filter(|g| g.is_finite());
        info.title = info.title.take().or_else(|| self.tag(&["title"]));
        info.artist = info.artist.take().or_else(|| self.tag(&["artist"]));
        info.album_artist = info.album_artist.take().or_else(|| self.tag(&["album_artist", "albumartist", "album artist", "wm/albumartist"]));
        info.album = info.album.take().or_else(|| self.tag(&["album", "wm/albumtitle"]));
        info.genre = info.genre.take().or_else(|| self.tag(&["genre", "wm/genre"]));
        info.track_no = info.track_no.or_else(|| self.tag(&["track", "wm/tracknumber", "tracknumber"]).and_then(first_number));
        info.disc_no = info.disc_no.or_else(|| self.tag(&["disc", "discnumber", "wm/partofset"]).and_then(first_number));
        info.year = info.year.or_else(|| self.tag(&["date", "year", "wm/year", "originaldate", "creation_time"]).as_deref().and_then(crate::util::parse_year));
        info.rg_track_gain = info.rg_track_gain.or_else(|| self.tag(&["replaygain_track_gain"]).and_then(gain));
        info.rg_album_gain = info.rg_album_gain.or_else(|| self.tag(&["replaygain_album_gain"]).and_then(gain));
        info.rg_track_peak = info.rg_track_peak.or_else(|| self.tag(&["replaygain_track_peak"]).and_then(gain));
        info.rg_album_peak = info.rg_album_peak.or_else(|| self.tag(&["replaygain_album_peak"]).and_then(gain));
    }
}

/// `HH:MM:SS.xx` → seconds.
fn parse_clock(t: &str) -> Option<f64> {
    let parts: Vec<f64> = t.trim().split(':').map(|x| x.trim().parse::<f64>()).collect::<Result<_, _>>().ok()?;
    (parts.len() == 3 && parts.iter().all(|p| p.is_finite() && *p >= 0.0)).then(|| parts[0] * 3600.0 + parts[1] * 60.0 + parts[2])
}

fn channels_of(layout: &str) -> u32 {
    let l = layout.trim();
    match l {
        "mono" => 1,
        "stereo" => 2,
        "2.1" | "3.0" | "3.0(back)" => 3,
        "quad" | "4.0" | "3.1" => 4,
        "5.0" | "5.0(side)" | "4.1" => 5,
        "5.1" | "5.1(side)" | "6.0" => 6,
        "6.1" | "7.0" => 7,
        "7.1" | "7.1(wide)" => 8,
        _ => l.strip_suffix(" channels").and_then(|n| n.trim().parse().ok()).unwrap_or(0),
    }
}

/// Parse the text `ffmpeg -i <file>` prints. `None` = no input was recognised, or it has no
/// audio stream (cover image, damaged file) — nothing worth storing.
pub fn parse_banner(text: &str) -> Option<Probed> {
    let mut p = Probed::default();
    let mut lines = text.lines().skip_while(|l| !l.starts_with("Input #0"));
    lines.next()?;
    // 0 = container level, 1 = inside the first audio stream, 2 = inside another stream
    let (mut section, mut in_meta, mut have_audio) = (0u8, false, false);
    let mut stream_tags: Vec<(String, String)> = Vec::new();
    for line in lines {
        let indent = line.len() - line.trim_start().len();
        let t = line.trim();
        if indent == 0 && !t.is_empty() {
            break; // "Output #0", "At least one output file must be specified", errors …
        }
        if let Some(rest) = t.strip_prefix("Duration:") {
            in_meta = false;
            if indent <= 2 {
                let mut it = rest.split(',');
                p.duration = it.next().and_then(parse_clock).unwrap_or(0.0);
                p.bitrate = it.find_map(|x| x.trim().strip_prefix("bitrate:").and_then(|b| b.trim().strip_suffix("kb/s")).and_then(|b| b.trim().parse().ok()));
            }
            continue;
        }
        if t.starts_with("Stream #") {
            in_meta = false;
            let audio = t.find("Audio: ");
            section = match audio {
                Some(_) if !have_audio => 1,
                _ => 2,
            };
            if let (1, Some(i)) = (section, audio) {
                have_audio = true;
                let desc = &t[i + 7..];
                p.codec = desc.split([' ', ',']).next().unwrap_or("").to_lowercase();
                for part in desc.split(',').map(str::trim) {
                    if let Some(hz) = part.strip_suffix(" Hz") {
                        p.sample_rate = hz.trim().parse().unwrap_or(0);
                    } else if let Some(kb) = part.split(" kb/s").next().filter(|_| part.contains(" kb/s")) {
                        p.bitrate = kb.trim().parse().ok().or(p.bitrate);
                    } else if channels_of(part.split('(').next().unwrap_or(part)) > 0 && p.channels == 0 {
                        p.channels = channels_of(part.split('(').next().unwrap_or(part));
                    } else if let Some(bits) = part.strip_suffix(" bit)").and_then(|x| x.rsplit('(').next()) {
                        p.bit_depth = bits.trim().parse().ok(); // "s32 (24 bit)"
                    } else if p.bit_depth.is_none() {
                        p.bit_depth = match part.split(' ').next().unwrap_or("") {
                            "u8" | "u8p" => Some(8),
                            "s16" | "s16p" => Some(16),
                            "s32" | "s32p" | "s64" | "s64p" => Some(32),
                            _ => None,
                        };
                    }
                }
            }
            continue;
        }
        if t == "Metadata:" {
            in_meta = true;
            continue;
        }
        if in_meta {
            // "    title           : Some title" (a value that wraps continues on lines starting with ":")
            let Some((k, v)) = t.split_once(':') else { continue };
            let (k, v) = (k.trim().to_lowercase(), v.trim().to_string());
            if k.is_empty() || v.is_empty() || k.len() > 64 || v.len() > 4096 {
                continue;
            }
            match section {
                0 => p.tags.push((k, v)),
                1 => stream_tags.push((k, v)),
                _ => {}
            }
        }
    }
    // Ogg / Opus / some Matroska files carry their tags on the audio stream
    p.tags.extend(stream_tags);
    have_audio.then_some(p)
}

fn exe_name(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

/// Where `ffmpeg` is (same places, same order as the player's decoder looks): `RIFF_FFMPEG_DIR`,
/// `ffmpeg\` next to the exe, next to the exe, `C:\ffmpeg\bin`, `PATH`. Cached.
pub fn ffmpeg_path() -> Option<&'static Path> {
    static P: OnceLock<Option<PathBuf>> = OnceLock::new();
    P.get_or_init(|| {
        let file = exe_name("ffmpeg");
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
            cands.extend(std::env::split_paths(&path).map(|d| d.join(&file)));
        }
        cands.into_iter().find(|p| p.is_file())
    })
    .as_deref()
}

/// Counting gate: at most [`MAX_PARALLEL`] probes at once.
struct Gate;
static RUNNING: (parking_lot::Mutex<usize>, parking_lot::Condvar) = (parking_lot::Mutex::new(0), parking_lot::Condvar::new());

impl Gate {
    fn enter() -> Gate {
        let mut n = RUNNING.0.lock();
        while *n >= MAX_PARALLEL {
            RUNNING.1.wait(&mut n);
        }
        *n += 1;
        Gate
    }
}

impl Drop for Gate {
    fn drop(&mut self) {
        *RUNNING.0.lock() -= 1;
        RUNNING.1.notify_one();
    }
}

#[cfg(test)]
thread_local! {
    /// Unit tests feed the scanner hundreds of deliberately broken files; starting an ffmpeg
    /// process for each would make the suite twenty times slower. In test builds the fallback
    /// therefore only runs on a thread that asked for it.
    pub(crate) static TEST_ENABLE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Is the fallback on? Always — except with `RIFF_NO_FFPROBE` set (a switch for a machine where
/// starting ffmpeg is a problem), and in unit tests (see `TEST_ENABLE`).
fn enabled() -> bool {
    #[cfg(test)]
    {
        TEST_ENABLE.with(|c| c.get())
    }
    #[cfg(not(test))]
    {
        static ON: OnceLock<bool> = OnceLock::new();
        *ON.get_or_init(|| std::env::var_os("RIFF_NO_FFPROBE").is_none())
    }
}

/// Ask ffmpeg about `path`. `None` = no ffmpeg, it did not finish in time, or it found no audio.
pub fn probe(path: &Path) -> Option<Probed> {
    if !enabled() {
        return None;
    }
    probe_with(ffmpeg_path()?, path, TIMEOUT)
}

/// [`probe`] with an explicit binary and deadline.
pub fn probe_with(ffmpeg: &Path, path: &Path, limit: Duration) -> Option<Probed> {
    let _gate = Gate::enter();
    let mut c = Command::new(ffmpeg);
    c.args(["-hide_banner", "-nostdin", "-i"]).arg(path).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flashing up per file
    }
    let mut child = c.spawn().ok()?;
    let stderr = child.stderr.take()?;
    // drained on a helper thread: a full pipe would block ffmpeg, a hung ffmpeg must not block us
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr.take(MAX_STDERR as u64).read_to_end(&mut buf);
        buf
    });
    let t0 = Instant::now();
    let mut nap = Duration::from_millis(2);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if t0.elapsed() >= limit => {
                log::warn!("ffmpeg probe of {} did not finish in {} s — killed", path.display(), limit.as_secs());
                let _ = child.kill();
                let _ = child.wait();
                return None; // (the reader thread ends with the pipe)
            }
            Ok(None) => {
                std::thread::sleep(nap);
                nap = (nap * 2).min(Duration::from_millis(50));
            }
            Err(_) => {
                let _ = child.kill();
                return None;
            }
        }
    }
    let out = reader.join().ok()?;
    parse_banner(&String::from_utf8_lossy(&out))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MP4: &str = r#"Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'E:\music\Nickelback\12 - When We Stand Together.mp4':
  Metadata:
    major_brand     : mp42
    minor_version   : 0
    compatible_brands: isommp42
    title           : When We Stand Together
    artist          : Nickelback
    album_artist    : Nickelback
    album           : Here and Now
    date            : 2011-11-21
    track           : 12/11
    disc            : 1/1
    genre           : Rock
    comment         : a: b
                    : wrapped second line
  Duration: 00:03:10.94, start: 0.000000, bitrate: 2890 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709), 1280x720 [SAR 1:1 DAR 16:9], 2757 kb/s, 23.98 fps, 23.98 tbr, 24k tbn (default)
      Metadata:
        handler_name    : VideoHandler
        title           : not the song title
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 125 kb/s (default)
      Metadata:
        handler_name    : SoundHandler
At least one output file must be specified
"#;

    #[test]
    fn mp4_banner_gives_duration_stream_and_tags() {
        let p = parse_banner(MP4).unwrap();
        assert!((p.duration - 190.94).abs() < 1e-6);
        assert_eq!((p.codec.as_str(), p.sample_rate, p.channels, p.bitrate), ("aac", 44100, 2, Some(125)));
        assert_eq!(p.codec_label(), Some(("AAC", false)));
        assert_eq!(p.tag(&["title"]).as_deref(), Some("When We Stand Together"), "the container's title, not the video stream's");
        let mut info = FileInfo { codec: "AAC".into(), channels: 2, ..Default::default() };
        p.apply(&mut info);
        assert_eq!(info.title.as_deref(), Some("When We Stand Together"));
        assert_eq!((info.artist.as_deref(), info.album.as_deref(), info.album_artist.as_deref(), info.genre.as_deref()), (Some("Nickelback"), Some("Here and Now"), Some("Nickelback"), Some("Rock")));
        assert_eq!((info.track_no, info.disc_no, info.year), (Some(12), Some(1), Some(2011)));
        assert_eq!((info.duration.round() as u32, info.sample_rate, info.bitrate, info.lossless, info.bit_depth), (191, 44100, Some(125), false, None));
        // what a reader already knew is kept
        let mut known = FileInfo { title: Some("Own".into()), duration: 12.0, sample_rate: 48000, codec: "ALAC".into(), lossless: true, bit_depth: Some(24), ..Default::default() };
        p.apply(&mut known);
        assert_eq!((known.title.as_deref(), known.duration, known.sample_rate, known.codec.as_str(), known.bit_depth), (Some("Own"), 12.0, 48000, "ALAC", Some(24)));
        assert_eq!(known.artist.as_deref(), Some("Nickelback"), "gaps are filled");
    }

    #[test]
    fn wma_ogg_and_lossless_banners() {
        let wma = "Input #0, asf, from 'a.wma':\n  Metadata:\n    WM/TrackNumber  : 7\n    title           : Tone\n    WM/AlbumTitle   : Album W\n  Duration: 00:00:25.03, start: 0.000000, bitrate: 131 kb/s\n  Stream #0:0: Audio: wmav2 (a[1][0][0] / 0x0161), 44100 Hz, mono, fltp, 128 kb/s\nAt least one output file must be specified\n";
        let p = parse_banner(wma).unwrap();
        assert_eq!((p.codec_label(), p.channels, p.bitrate), (Some(("WMA", false)), 1, Some(128)));
        let mut info = FileInfo { codec: "WMA".into(), channels: 2, ..Default::default() };
        p.apply(&mut info);
        assert_eq!((info.title.as_deref(), info.album.as_deref(), info.track_no, info.channels), (Some("Tone"), Some("Album W"), Some(7), 1));
        assert!((info.duration - 25.03).abs() < 1e-6);
        // Ogg: the tags sit on the stream; unknown duration; replay gain
        let ogg = "Input #0, ogg, from 'a.opus':\n  Duration: N/A, start: 0.000000, bitrate: N/A\n  Stream #0:0: Audio: opus, 48000 Hz, 5.1(side), fltp\n      Metadata:\n        TITLE           : Live\n        REPLAYGAIN_TRACK_GAIN: -7.25 dB\n";
        let p = parse_banner(ogg).unwrap();
        assert_eq!((p.duration, p.channels, p.bitrate), (0.0, 6, None));
        let mut info = FileInfo::default();
        p.apply(&mut info);
        assert_eq!((info.title.as_deref(), info.rg_track_gain), (Some("Live"), Some(-7.25)));
        // lossless with a bit depth in the sample format
        let flac = "Input #0, flac, from 'a.flac':\n  Duration: 00:01:00.00, start: 0.000000, bitrate: 2800 kb/s\n  Stream #0:0: Audio: flac, 96000 Hz, stereo, s32 (24 bit)\n";
        let p = parse_banner(flac).unwrap();
        assert_eq!((p.codec_label(), p.sample_rate, p.bit_depth), (Some(("FLAC", true)), 96000, Some(24)));
    }

    #[test]
    fn nothing_usable_gives_none() {
        assert_eq!(parse_banner(""), None);
        assert_eq!(parse_banner("[in#0 @ 0000] Error opening input: Invalid data found when processing input\nError opening input file x.flac.\n"), None);
        // a picture: an input, but no audio stream
        assert_eq!(parse_banner("Input #0, image2, from 'cover.jpg':\n  Duration: 00:00:00.04, start: 0.000000, bitrate: 9000 kb/s\n  Stream #0:0: Video: mjpeg, yuvj420p, 600x600, 25 fps\n"), None);
        // absurd / hostile text does not panic
        let junk = format!("Input #0, x, from 'y':\n  Metadata:\n    {}: {}\n  Duration: 99:99:zz, bitrate: -1 kb/s\n  Stream #0:0: Audio: , Hz, (, bit)\n", "k".repeat(500), "v".repeat(9000));
        let p = parse_banner(&junk).unwrap();
        assert_eq!((p.duration, p.tags.len(), p.sample_rate), (0.0, 0, 0));
        assert_eq!(parse_clock("00:03:10.94"), Some(190.94));
        assert_eq!(parse_clock("N/A"), None);
    }

    /// The real thing, when ffmpeg is installed: a WMA file lofty cannot read at all.
    #[test]
    fn real_ffmpeg_reads_what_the_tag_reader_cannot() {
        let Some(ff) = ffmpeg_path() else {
            eprintln!("skipped: no ffmpeg on this machine");
            return;
        };
        let tmp = tempfile::tempdir().unwrap();
        let wma = tmp.path().join("Привет мир.wma");
        let made = Command::new(ff)
            .args(["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-metadata", "title=Синус", "-metadata", "artist=Tester", "-metadata", "track=5", "-c:a", "wmav2"])
            .arg(&wma)
            .status();
        if !made.is_ok_and(|s| s.success()) {
            eprintln!("skipped: this ffmpeg cannot write WMA");
            return;
        }
        TEST_ENABLE.with(|c| c.set(true));
        let p = probe(&wma).expect("ffmpeg reads its own file");
        assert!((p.duration - 3.0).abs() < 0.3, "{}", p.duration);
        assert_eq!(p.codec_label(), Some(("WMA", false)));
        // through the tag reader: lofty fails, the fallback fills the row
        let (info, status) = crate::tags::read_file_status(&wma, false);
        assert_eq!(status, crate::tags::ReadStatus::Ok);
        assert_eq!((info.title.as_deref(), info.artist.as_deref(), info.track_no, info.codec.as_str()), (Some("Синус"), Some("Tester"), Some(5), "WMA"));
        assert!((info.duration - 3.0).abs() < 0.3 && info.sample_rate == 44100);
        // garbage with an audio extension: ffmpeg finds nothing either → still the plain fallback
        let junk = tmp.path().join("junk.wma");
        std::fs::write(&junk, vec![0x5Au8; 8192]).unwrap();
        assert_eq!(probe(&junk), None);
        let (info, status) = crate::tags::read_file_status(&junk, false);
        assert_eq!((status, info.duration, info.title), (crate::tags::ReadStatus::Unparsed, 0.0, None));
        // a probe that cannot finish in time is killed, not waited for
        let t = Instant::now();
        assert_eq!(probe_with(ff, &wma, Duration::ZERO), None);
        assert!(t.elapsed() < Duration::from_secs(5));
        // switched off (the default in unit tests): the reader behaves as before
        TEST_ENABLE.with(|c| c.set(false));
        let (info, status) = crate::tags::read_file_status(&wma, false);
        assert_eq!((status, info.duration, info.codec.as_str()), (crate::tags::ReadStatus::Unparsed, 0.0, "WMA"));
    }
}
