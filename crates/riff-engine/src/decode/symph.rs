//! Symphonia decoder (primary path).
//!
//! Positions are tracked as frame indices on the file timeline (`buf_start + buf_off` = index of the
//! next frame to hand out). After a seek the first packet's PTS (+ trim) re-syncs the index, and
//! frames before the exact target are discarded, so seeks and CUE starts are sample-accurate.
//! Decoded frames beyond the range end stay buffered (`buf`) so `set_end` can extend the range
//! later without losing anything (seamless CUE continuation).
//!
//! AAC in MP4 (gapless): Symphonia neither trims the encoder delay nor the padding. `mp4.rs` reads
//! them from `iTunSMPB` or the edit list; the internal timeline is then the *decoded* timeline
//! (`delay` frames ahead of the presented one): every range/seek position is shifted by `delay`
//! and the file end is clamped to `delay + valid`. Fragmented MP4 (Tidal) gets its length from
//! `mvex/mehd`.

use super::{sec_to_frames, Decoder, SourceInfo};
use anyhow::{anyhow, Context};
use std::fs::File;
use std::path::Path;
use symphonia::core::codecs::audio::well_known::*;
use symphonia::core::codecs::audio::{AudioCodecId, AudioDecoder, AudioDecoderOptions};
use symphonia::core::errors::Error as SymError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo, TrackType};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::units::{Duration as SymDuration, Time, TimeBase, Timestamp};

#[path = "mp4.rs"]
mod mp4;

const MP4_EXTS: &[&str] = &["m4a", "mp4", "m4b", "m4p", "m4v", "mov", "3gp", "3g2"];

pub struct SymphoniaDecoder {
    reader: Box<dyn FormatReader>,
    dec: Box<dyn AudioDecoder>,
    track_id: u32,
    tb: Option<TimeBase>,
    info: SourceInfo,
    rate: u32,
    ch: usize,
    start_abs: f64,
    /// Exclusive end frame (decoded timeline).
    end: Option<u64>,
    /// End of the presented audio when the container signals padding (decoded timeline).
    file_end: Option<u64>,
    /// Total frames up to the end of the presented audio, if known (decoded timeline).
    total: Option<u64>,
    /// Encoder delay: decoded frames before presented frame 0 (AAC in MP4).
    delay: u64,
    /// Decoded-but-not-yet-returned frames (interleaved).
    buf: Vec<f32>,
    /// File frame index of `buf[0]`.
    buf_start: u64,
    /// Frames of `buf` already returned.
    buf_off: usize,
    /// Frame index right after the last decoded packet.
    next_pos: u64,
    /// After a seek: discard frames before this index.
    skip_to: Option<u64>,
    /// After a seek: take the next packet's PTS as the position.
    resync: bool,
    at_eof: bool,
    /// Packets skipped because of decode errors (the warning is rate-limited by this).
    bad_packets: u32,
}

/// Keep an `io::Error` as a typed cause (timeouts / connection errors of a network source are
/// recognised by `source_error_kind`); everything else is just text.
fn sym_err(what: &'static str, e: SymError) -> anyhow::Error {
    match e {
        SymError::IoError(io) => anyhow::Error::new(io).context(what),
        e => anyhow!("{what}: {e}"),
    }
}

fn codec_name(id: AudioCodecId) -> (&'static str, bool) {
    match id {
        CODEC_ID_FLAC => ("FLAC", true),
        CODEC_ID_ALAC => ("ALAC", true),
        CODEC_ID_WAVPACK => ("WavPack", true),
        CODEC_ID_MP3 => ("MP3", false),
        CODEC_ID_MP2 => ("MP2", false),
        CODEC_ID_MP1 => ("MP1", false),
        CODEC_ID_AAC => ("AAC", false),
        CODEC_ID_VORBIS => ("Vorbis", false),
        CODEC_ID_OPUS => ("Opus", false),
        _ => ("PCM", true),
    }
}

/// ALAC magic cookie (ALACSpecificConfig, optionally wrapped in its 'alac' atom): bitDepth at +5.
fn alac_bit_depth(cookie: &[u8]) -> Option<u32> {
    let c = if cookie.len() >= 12 && &cookie[4..8] == b"alac" { &cookie[12..] } else { cookie };
    let b = *c.get(5)? as u32;
    (8..=32).contains(&b).then_some(b)
}

impl SymphoniaDecoder {
    pub fn open(path: &Path, start: f64, end: Option<f64>) -> anyhow::Result<Self> {
        let file = File::open(path).context("open file")?;
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        let mp4 = if MP4_EXTS.contains(&ext.to_ascii_lowercase().as_str()) { mp4::probe(path) } else { None };
        Self::open_inner(Box::new(file), ext, start, end, mp4)
    }

    /// Open any seekable byte source (used by non-file sources, e.g. riff-spotify's decrypted
    /// stream). `ext` is a format hint ("ogg", "mp3", "flac" …).
    pub fn open_source(
        source: Box<dyn symphonia::core::io::MediaSource>,
        ext: &str,
        start: f64,
        end: Option<f64>,
    ) -> anyhow::Result<Self> {
        Self::open_inner(source, ext, start, end, None)
    }

    fn open_inner(
        source: Box<dyn symphonia::core::io::MediaSource>,
        ext: &str,
        start: f64,
        end: Option<f64>,
        mp4: Option<mp4::Mp4Probe>,
    ) -> anyhow::Result<Self> {
        let mss = MediaSourceStream::new(source, Default::default());
        let mut hint = Hint::new();
        if !ext.is_empty() {
            hint.with_extension(ext);
        }
        let reader = symphonia::default::get_probe()
            .probe(&hint, mss, FormatOptions::default(), MetadataOptions::default())
            .map_err(|e| sym_err("probe", e))?;
        let track = reader
            .default_track(TrackType::Audio)
            .ok_or_else(|| anyhow!("no audio track"))?;
        let params = track
            .codec_params
            .as_ref()
            .and_then(|p| p.audio())
            .ok_or_else(|| anyhow!("no audio codec params"))?
            .clone();
        let track_id = track.id;
        let tb = track.time_base;
        // Prefer the exact frame count; MP4 often only gives a duration in timebase units.
        let total = track.num_frames.or_else(|| {
            let rate = params.sample_rate? as f64;
            let t = tb?.calc_duration(track.duration?)?;
            Some((t.as_secs_f64() * rate).round() as u64)
        });
        let total = total.filter(|&f| f > 0); // fragmented MP4 reports 0 = unknown
        let dec = symphonia::default::get_codecs()
            .make_audio_decoder(&params, &AudioDecoderOptions::default())
            .map_err(|e| anyhow!("codec: {e}"))?;
        let rate = params.sample_rate.filter(|&r| r > 0).ok_or_else(|| anyhow!("unknown sample rate"))?;
        let ch = params.channels.as_ref().map(|c| c.count()).unwrap_or(2).max(1);
        let (mut codec, lossless) = codec_name(params.codec);
        // MP4 facts in decoder frames.
        let (mut delay, mut file_end, mut total) = (0u64, None, total);
        if let Some(m) = mp4.filter(|m| m.timescale > 0) {
            let to_frames = |units: u64| (units as u128 * rate as u128 / m.timescale as u128) as u64;
            if params.codec == CODEC_ID_AAC && m.priming > 0 && m.priming < m.timescale as u64 {
                delay = to_frames(m.priming);
            }
            if params.codec == CODEC_ID_AAC {
                if let Some(v) = m.valid.filter(|&v| v > 0) {
                    file_end = Some(delay + to_frames(v));
                }
            }
            if total.is_none() {
                total = m.fragmented_secs.map(|s| sec_to_frames(s, rate) + delay);
            }
        }
        if let Some(fe) = file_end {
            total = Some(total.map_or(fe, |t| t.min(fe)));
        }
        let ext = ext.to_ascii_lowercase();
        if codec == "PCM" {
            codec = match ext.as_str() {
                "aif" | "aiff" | "aifc" => "AIFF",
                "wav" | "wave" => "WAV",
                _ => "PCM",
            };
        }
        let bits = if lossless {
            dec.codec_params()
                .bits_per_sample
                .or(params.bits_per_sample)
                .or_else(|| alac_bit_depth(params.extra_data.as_deref()?))
                .or(params.bits_per_coded_sample)
        } else {
            None
        };
        let end_f = end.map(|e| sec_to_frames(e, rate) + delay).or(file_end);
        let start_f = sec_to_frames(start, rate) + delay;
        let range_end = end_f.or(total);
        let duration = range_end.map(|e| e.saturating_sub(start_f) as f64 / rate as f64);
        let info = SourceInfo {
            sample_rate: rate,
            channels: ch,
            bits,
            lossless,
            codec: codec.to_string(),
            duration,
            exact: true,
        };
        let mut d = SymphoniaDecoder {
            reader,
            dec,
            track_id,
            tb,
            info,
            rate,
            ch,
            start_abs: start.max(0.0),
            end: end_f,
            file_end,
            total,
            delay,
            buf: Vec::with_capacity(16384),
            buf_start: 0,
            buf_off: 0,
            next_pos: 0,
            skip_to: None,
            resync: false,
            at_eof: false,
            bad_packets: 0,
        };
        if start_f > delay {
            d.seek(0.0)?;
        } else if delay > 0 {
            d.skip_to = Some(delay); // drop the encoder delay at the file start
        }
        Ok(d)
    }

    fn ts_to_frames(&self, ts: Timestamp) -> i64 {
        match self.tb {
            Some(tb) => match tb.calc_time(ts) {
                Some(t) => (t.as_secs_f64() * self.rate as f64).round() as i64,
                None => ts.get(),
            },
            None => ts.get(),
        }
    }

    fn dur_to_frames(&self, d: SymDuration) -> u64 {
        match self.tb.and_then(|tb| tb.calc_duration(d)) {
            Some(t) => (t.as_secs_f64() * self.rate as f64).round() as u64,
            None => d.get(),
        }
    }

    fn buffered_frames(&self) -> usize {
        self.buf.len() / self.ch
    }

    /// Decode the next packet into `buf`. Returns false at end of stream.
    fn decode_packet(&mut self) -> anyhow::Result<bool> {
        loop {
            let packet = match self.reader.next_packet() {
                Ok(Some(p)) => p,
                Ok(None) => return Ok(false),
                Err(SymError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                    return Ok(false)
                }
                Err(SymError::ResetRequired) => return Ok(false),
                Err(e) => return Err(sym_err("demux", e)),
            };
            if packet.track_id != self.track_id {
                continue;
            }
            let pts_pos = if self.resync {
                self.resync = false;
                Some((self.ts_to_frames(packet.pts) + packet.trim_start.get() as i64).max(0) as u64)
            } else {
                None
            };
            let buf = match self.dec.decode(&packet) {
                Ok(b) => b,
                Err(SymError::DecodeError(m)) => {
                    // Keep the timeline (range end, CUE boundaries) right: the lost packet still
                    // occupied its duration.
                    // A badly damaged file fails on every packet: log the first few, then one in
                    // 500 (this runs on the decoder thread and the log is written synchronously).
                    self.bad_packets = self.bad_packets.saturating_add(1);
                    if self.bad_packets <= 3 {
                        log::warn!("decode error (packet skipped): {m}");
                    } else if self.bad_packets.is_multiple_of(500) {
                        log::warn!("decode errors: {} packets skipped so far (last: {m})", self.bad_packets);
                    }
                    if let Some(p) = pts_pos {
                        self.next_pos = p;
                    }
                    self.next_pos += self.dur_to_frames(packet.block_dur());
                    continue;
                }
                Err(SymError::ResetRequired) => return Ok(false),
                Err(e) => return Err(sym_err("decode", e)),
            };
            let n = buf.frames();
            if n == 0 {
                continue;
            }
            let ch = buf.spec().channels().count().max(1);
            buf.copy_to_vec_interleaved::<f32>(&mut self.buf);
            if ch != self.ch {
                // Channel layout changed mid-stream (very rare): remap to the announced count.
                let mut fixed = Vec::with_capacity(n * self.ch);
                for f in 0..n {
                    for c in 0..self.ch {
                        fixed.push(self.buf[f * ch + c.min(ch - 1)]);
                    }
                }
                self.buf = fixed;
            }
            if let Some(p) = pts_pos {
                self.next_pos = p;
            }
            self.buf_start = self.next_pos;
            self.buf_off = 0;
            self.next_pos += n as u64;
            return Ok(true);
        }
    }
}

impl Decoder for SymphoniaDecoder {
    fn info(&self) -> &SourceInfo {
        &self.info
    }

    fn read(&mut self, out: &mut Vec<f32>) -> anyhow::Result<bool> {
        loop {
            let nbuf = self.buffered_frames();
            if self.buf_off < nbuf {
                let mut first = self.buf_start + self.buf_off as u64;
                let avail_end = self.buf_start + nbuf as u64;
                if let Some(s) = self.skip_to {
                    if avail_end <= s {
                        self.buf_off = nbuf;
                        continue;
                    }
                    if first < s {
                        self.buf_off = (s - self.buf_start) as usize;
                        first = s;
                    }
                    self.skip_to = None;
                }
                let lim = self.end.map_or(avail_end, |e| e.min(avail_end));
                if lim <= first {
                    return Ok(false); // range end reached (frames stay buffered for set_end)
                }
                let a = self.buf_off * self.ch;
                let b = (lim - self.buf_start) as usize * self.ch;
                out.extend_from_slice(&self.buf[a..b]);
                self.buf_off = (lim - self.buf_start) as usize;
                return Ok(true);
            }
            if let Some(e) = self.end {
                if self.next_pos >= e && self.skip_to.is_none() {
                    return Ok(false);
                }
            }
            if self.at_eof || !self.decode_packet()? {
                self.at_eof = true;
                return Ok(false);
            }
        }
    }

    fn seek(&mut self, sec: f64) -> anyhow::Result<()> {
        let abs = self.start_abs + sec.max(0.0);
        let target = sec_to_frames(abs, self.rate) + self.delay;
        self.buf.clear();
        self.buf_off = 0;
        self.at_eof = false;
        // Lossy codecs (MDCT overlap, MP3 bit reservoir) need pre-roll: decode from ~4096 frames
        // earlier and discard up to the exact target, so the first audible samples are correct.
        let preroll = if self.info.lossless { 0 } else { 4096 };
        let seek_to = target.saturating_sub(preroll) as f64 / self.rate as f64;
        let time = Time::try_from_secs_f64(seek_to).ok_or_else(|| anyhow!("bad seek time"))?;
        let seeked = self
            .reader
            .seek(SeekMode::Accurate, SeekTo::Time { time, track_id: Some(self.track_id) })
            .map_err(|e| sym_err("seek", e))?;
        self.next_pos = self.ts_to_frames(seeked.actual_ts).max(0) as u64;
        self.dec.reset();
        self.buf_start = self.next_pos;
        self.skip_to = Some(target);
        self.resync = true;
        Ok(())
    }

    fn set_end(&mut self, end_abs: Option<f64>) {
        self.end = end_abs.map(|e| sec_to_frames(e, self.rate) + self.delay).or(self.file_end);
        let start_f = sec_to_frames(self.start_abs, self.rate) + self.delay;
        let range_end = self.end.or(self.total);
        self.info.duration = range_end.map(|e| e.saturating_sub(start_f) as f64 / self.rate as f64);
    }

    fn range_start(&self) -> f64 {
        self.start_abs
    }

    fn remaining_frames(&self) -> Option<u64> {
        let end = self.end.or(self.total)?;
        let cur = self.buf_start + self.buf_off as u64;
        Some(end.saturating_sub(cur.max(self.skip_to.unwrap_or(0))))
    }
}

/// Manual check on a real AAC-in-MP4 file against ffmpeg (which applies iTunSMPB/edit lists):
/// `RIFF_TEST_AAC=<file.m4a> cargo test -p riff-engine --release real_aac_ -- --ignored --nocapture`
#[cfg(test)]
mod real_file_tests {
    use super::*;
    use crate::decode::Decoder;

    #[test]
    #[ignore]
    fn real_aac_gapless_matches_ffmpeg() {
        let Ok(p) = std::env::var("RIFF_TEST_AAC") else { return };
        let path = Path::new(&p);
        let mut d = SymphoniaDecoder::open(path, 0.0, None).unwrap();
        let ch = d.info().channels;
        let mut ours = Vec::new();
        while d.read(&mut ours).unwrap() {}
        let ff = crate::decode::ffmpeg::ffmpeg_path().expect("ffmpeg");
        let out = std::process::Command::new(ff)
            .args(["-v", "error", "-i"])
            .arg(path)
            .args(["-map", "0:a:0", "-f", "f32le", "-"])
            .output()
            .unwrap();
        let theirs: Vec<f32> = out.stdout.as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes(*b)).collect();
        eprintln!("ours {} frames, ffmpeg {} frames", ours.len() / ch, theirs.len() / ch);
        // Best alignment lag over ±3000 frames on a 2 s window from 10 s.
        let rate = d.info().sample_rate as usize;
        let (a0, n) = (10 * rate, 2 * rate);
        let err = |lag: i64| -> f64 {
            (0..n)
                .map(|i| {
                    let x = ours[(a0 + i) * ch] as f64;
                    let y = theirs[((a0 + i) as i64 + lag) as usize * ch] as f64;
                    (x - y) * (x - y)
                })
                .sum::<f64>()
        };
        let best = (-3000..=3000).min_by(|&a, &b| err(a).total_cmp(&err(b))).unwrap();
        eprintln!("best lag {best} frames, residual {:.3e}", err(best) / n as f64);
        assert_eq!(best, 0);
        assert!((ours.len() as i64 - theirs.len() as i64).abs() / ch as i64 <= 1024);
    }
}

#[cfg(test)]
mod odd_file_tests {
    use crate::decode::tests::{temp_dir, write_test_wav};
    use crate::decode::open_decoder;

    /// Garbage, empty and truncated files must fail cleanly or decode to nothing — never panic.
    #[test]
    fn odd_files_never_panic() {
        let dir = temp_dir("odd");
        let mut cases = vec![
            ("empty.flac", Vec::new()),
            ("junk.flac", (0..5000u32).map(|i| (i.wrapping_mul(2_654_435_761) >> 24) as u8).collect()),
            ("junk.m4a", b"\0\0\0\x08ftyp\0\0\0\x10moov\0\0\0\x08trak".to_vec()),
            ("short.wav", b"RIFF\x24\0\0\0WAVEfmt ".to_vec()),
        ];
        let ok = write_test_wav(&dir, "ok.wav", 8000, 1, 800, |_, _| 0.1);
        let mut truncated = std::fs::read(&ok).unwrap();
        truncated.truncate(44 + 301); // header + half a sample
        cases.push(("truncated.wav", truncated));
        for (name, bytes) in cases {
            let p = dir.join(name);
            std::fs::write(&p, bytes).unwrap();
            if let Ok(mut d) = open_decoder(&p, 0.0, None) {
                let mut out = Vec::new();
                let mut n = 0;
                while let Ok(true) = d.read(&mut out) {
                    n += 1;
                    assert!(n < 10_000, "{name}: endless read");
                }
                let _ = d.seek(5.0);
                let _ = d.read(&mut out);
            }
        }
        // A valid header with zero frames decodes to nothing.
        let z = write_test_wav(&dir, "zero.wav", 8000, 2, 0, |_, _| 0.0);
        if let Ok(mut d) = open_decoder(&z, 0.0, None) {
            let mut out = Vec::new();
            assert!(!d.read(&mut out).unwrap_or(false));
            assert!(out.is_empty());
        }
    }
}
