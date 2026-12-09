//! Minimal ISO-BMFF (MP4/M4A) box walker used to complement lofty:
//! - audio sample-entry fourcc (`mp4a` AAC, `alac`, `fLaC` FLAC-in-MP4, `.mp3`, `Opus`, `ec-3`…)
//! - duration of **fragmented** MP4 (Tidal-style downloads: `mdhd` duration = 0), from
//!   `mvex/mehd`, else `sidx`, else the sum of `moof/traf/trun` sample durations.
//!
//! Only box headers and a few small boxes are read; `mdat` payloads are skipped by seeking.
//!
//! The input is untrusted (any file with an `.m4a`/`.mp4` name): box sizes are added with
//! overflow checks and must stay inside the parent, every box list must move forward, the total
//! number of box headers read is capped ([`MAX_BOXES`]), entry counts from the file are clamped
//! to what their box can hold, and nothing is allocated from a size found in the file. A
//! malformed or truncated file yields a partial [`Mp4Probe`] — never a panic or a long loop.

use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

/// Box headers read per file before the walk gives up (a 2-hour fragmented file has ~10 000).
pub const MAX_BOXES: u32 = 200_000;
/// `trun` sample entries summed per file (sizes are also clamped to their box).
const MAX_SAMPLES: u64 = 20_000_000;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Mp4Probe {
    /// Sample entry type of the first audio track (`*b"fLaC"`, `*b"alac"`, `*b"mp4a"` …).
    pub codec: Option<[u8; 4]>,
    /// Duration in seconds when it could be determined from fragments / mehd / sidx / mdhd.
    pub duration: Option<f64>,
    pub fragmented: bool,
    /// True when the container has a video track (`hdlr` subtype `vide`).
    pub has_video: bool,
}

type BoxRef = ([u8; 4], u64, u64);

struct R<T: Read + Seek> {
    r: T,
    len: u64,
    /// Remaining box headers this walk may read.
    budget: u32,
}

impl<T: Read + Seek> R<T> {
    fn u8(&mut self) -> Option<u8> {
        let mut b = [0u8; 1];
        self.r.read_exact(&mut b).ok()?;
        Some(b[0])
    }
    fn u32(&mut self) -> Option<u32> {
        let mut b = [0u8; 4];
        self.r.read_exact(&mut b).ok()?;
        Some(u32::from_be_bytes(b))
    }
    fn u64(&mut self) -> Option<u64> {
        let mut b = [0u8; 8];
        self.r.read_exact(&mut b).ok()?;
        Some(u64::from_be_bytes(b))
    }
    fn fourcc(&mut self) -> Option<[u8; 4]> {
        let mut b = [0u8; 4];
        self.r.read_exact(&mut b).ok()?;
        Some(b)
    }
    /// Seek to an absolute position inside the file.
    fn seek(&mut self, pos: u64) -> Option<()> {
        if pos > self.len {
            return None;
        }
        self.r.seek(SeekFrom::Start(pos)).ok().map(|_| ())
    }
    fn pos(&mut self) -> Option<u64> {
        self.r.stream_position().ok()
    }
    /// Read a box header at the current position → (type, payload start, box end).
    /// `None` = no (valid) box here: truncated, size overflow, box leaving the file, budget spent.
    fn header(&mut self, limit: u64) -> Option<BoxRef> {
        let limit = limit.min(self.len);
        let start = self.pos()?;
        if start.checked_add(8)? > limit {
            return None;
        }
        self.budget = self.budget.checked_sub(1)?;
        let size = self.u32()? as u64;
        let ty = self.fourcc()?;
        let (payload, end) = match size {
            1 => {
                let s = self.u64()?;
                (start.checked_add(16)?, start.checked_add(s)?)
            }
            0 => (start + 8, limit),
            s => (start + 8, start.checked_add(s)?),
        };
        // A box may not leave the file; one that overruns its parent is cut at the parent's end.
        if end < payload || end > self.len {
            return None;
        }
        Some((ty, payload, end.min(limit)))
    }
    /// Child boxes in [from, to). Stops at the first invalid box; always moves forward.
    fn children(&mut self, from: u64, to: u64) -> Vec<BoxRef> {
        let mut out = Vec::new();
        let to = to.min(self.len);
        let mut p = from;
        while p.checked_add(8).is_some_and(|e| e <= to) {
            if self.seek(p).is_none() {
                break;
            }
            let Some(h) = self.header(to) else { break };
            out.push(h);
            if h.2 <= p {
                break;
            }
            p = h.2;
        }
        out
    }
}

/// Probe an MP4 file. Never panics; returns what it could find (`None` = cannot open).
pub fn probe(path: &Path) -> Option<Mp4Probe> {
    let f = File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    Some(probe_reader(BufReader::with_capacity(16 * 1024, f), len))
}

/// Probe MP4 data of `len` bytes from any reader (tests feed damaged files from memory).
pub fn probe_reader<T: Read + Seek>(reader: T, len: u64) -> Mp4Probe {
    let mut r = R { r: reader, len, budget: MAX_BOXES };
    let mut out = Mp4Probe::default();
    // Whatever was found before a read failed is kept (the codec is usually known by then).
    let _ = walk(&mut r, &mut out);
    out
}

fn secs(d: u64, ts: u32) -> Option<f64> {
    (ts > 0 && d > 0).then(|| d as f64 / ts as f64)
}

fn walk<T: Read + Seek>(r: &mut R<T>, out: &mut Mp4Probe) -> Option<()> {
    let len = r.len;
    let top = r.children(0, len);
    let mut movie_ts = 0u32;
    let mut track_ts = 0u32;
    let mut mdhd_dur = 0u64;
    let mut mehd_dur = 0u64;

    if let Some(&(_, ms, me)) = top.iter().find(|b| &b.0 == b"moov") {
        for (ty, s, e) in r.children(ms, me) {
            match &ty {
                b"mvhd" => {
                    r.seek(s)?;
                    let v = r.u8()?;
                    r.seek(s.checked_add(if v == 1 { 20 } else { 12 })?)?;
                    movie_ts = r.u32()?;
                }
                b"mvex" => {
                    out.fragmented = true;
                    for (cty, cs, _) in r.children(s, e) {
                        if &cty == b"mehd" {
                            r.seek(cs)?;
                            let v = r.u8()?;
                            r.seek(cs.checked_add(4)?)?;
                            mehd_dur = if v == 1 { r.u64()? } else { r.u32()? as u64 };
                        }
                    }
                }
                b"trak" => {
                    // trak/mdia/{hdlr,mdhd,minf/stbl/stsd}
                    let Some(&(_, ds, de)) = r.children(s, e).iter().find(|b| &b.0 == b"mdia") else { continue };
                    let mdia = r.children(ds, de);
                    let hdlr = mdia.iter().find(|b| &b.0 == b"hdlr").and_then(|&(_, hs, _)| {
                        r.seek(hs.checked_add(8)?)?;
                        r.fourcc()
                    });
                    if hdlr == Some(*b"vide") {
                        out.has_video = true;
                        continue;
                    }
                    if hdlr != Some(*b"soun") || out.codec.is_some() {
                        continue;
                    }
                    if let Some(&(_, hs, _)) = mdia.iter().find(|b| &b.0 == b"mdhd") {
                        r.seek(hs)?;
                        let v = r.u8()?;
                        r.seek(hs.checked_add(if v == 1 { 20 } else { 12 })?)?;
                        track_ts = r.u32()?;
                        mdhd_dur = if v == 1 { r.u64()? } else { r.u32()? as u64 };
                    }
                    let Some(&(_, ns, ne)) = mdia.iter().find(|b| &b.0 == b"minf") else { continue };
                    let Some(&(_, ts, te)) = r.children(ns, ne).iter().find(|b| &b.0 == b"stbl") else { continue };
                    let Some(&(_, ss, se)) = r.children(ts, te).iter().find(|b| &b.0 == b"stsd") else { continue };
                    // stsd: version/flags(4) entry_count(4) then sample entries (boxes)
                    let Some(entries) = ss.checked_add(8) else { continue };
                    if let Some(&(ety, _, _)) = r.children(entries, se).first() {
                        out.codec = Some(ety);
                    }
                }
                _ => {}
            }
        }
    }

    out.duration = secs(mdhd_dur, track_ts).or_else(|| secs(mehd_dur, movie_ts));
    if out.duration.is_none() {
        // sidx: sum of subsegment durations
        if let Some(&(_, s, e)) = top.iter().find(|b| &b.0 == b"sidx") {
            r.seek(s)?;
            let v = r.u8()?;
            r.seek(s.checked_add(8)?)?;
            let ts = r.u32()?;
            if v == 0 {
                r.u32()?;
                r.u32()?;
            } else {
                r.u64()?;
                r.u64()?;
            }
            let mut b = [0u8; 4];
            r.r.read_exact(&mut b).ok()?;
            // 12 bytes per reference; never more than the box holds
            let room = e.saturating_sub(r.pos()?) / 12;
            let count = (u16::from_be_bytes([b[2], b[3]]) as u64).min(room);
            let mut total = 0u64;
            for _ in 0..count {
                r.u32()?;
                total = total.saturating_add(r.u32()? as u64);
                r.u32()?;
            }
            out.duration = secs(total, ts);
        }
    }
    if out.duration.is_none() && track_ts > 0 {
        // sum trun sample durations over all fragments
        let mut total = 0u64;
        let mut samples = 0u64;
        for &(ty, s, e) in top.iter() {
            if &ty != b"moof" {
                continue;
            }
            out.fragmented = true;
            for (tty, ts, te) in r.children(s, e) {
                if &tty != b"traf" {
                    continue;
                }
                let mut default_dur = 0u32;
                for (cty, cs, ce) in r.children(ts, te) {
                    match &cty {
                        b"tfhd" => {
                            r.seek(cs)?;
                            let vf = r.u32()?;
                            r.u32()?; // track id
                            if vf & 0x01 != 0 {
                                r.u64()?;
                            }
                            if vf & 0x02 != 0 {
                                r.u32()?;
                            }
                            if vf & 0x08 != 0 {
                                default_dur = r.u32()?;
                            }
                        }
                        b"trun" => {
                            r.seek(cs)?;
                            let vf = r.u32()?;
                            let n = r.u32()? as u64;
                            if vf & 0x01 != 0 {
                                r.u32()?;
                            }
                            if vf & 0x04 != 0 {
                                r.u32()?;
                            }
                            if vf & 0x100 == 0 {
                                total = total.saturating_add(n.saturating_mul(default_dur as u64));
                            } else {
                                let per = [0x100u32, 0x200, 0x400, 0x800].iter().filter(|f| vf & **f != 0).count() as u64;
                                // the sample count comes from the file: clamp it to the entries
                                // the box really holds and to a global cap
                                let room = ce.saturating_sub(r.pos()?) / (per * 4);
                                let n = n.min(room).min(MAX_SAMPLES.saturating_sub(samples));
                                samples += n;
                                for _ in 0..n {
                                    let p = r.pos()?;
                                    total = total.saturating_add(r.u32()? as u64);
                                    r.seek(p.checked_add(per * 4)?)?;
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        out.duration = secs(total, track_ts);
    }
    Some(())
}
