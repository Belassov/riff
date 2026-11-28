//! Minimal ISO-BMFF (MP4/M4A) box walker used to complement lofty:
//! - audio sample-entry fourcc (`mp4a` AAC, `alac`, `fLaC` FLAC-in-MP4, `.mp3`, `Opus`, `ec-3`…)
//! - duration of **fragmented** MP4 (Tidal-style downloads: `mdhd` duration = 0), from
//!   `mvex/mehd`, else `sidx`, else the sum of `moof/traf/trun` sample durations.
//!
//! Only box headers and a few small boxes are read; `mdat` payloads are skipped by seeking.

use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Mp4Probe {
    /// Sample entry type of the first audio track (`*b"fLaC"`, `*b"alac"`, `*b"mp4a"` …).
    pub codec: Option<[u8; 4]>,
    /// Duration in seconds when it could be determined from fragments / mehd / sidx / mdhd.
    pub duration: Option<f64>,
    pub fragmented: bool,
}

struct R<T: Read + Seek> {
    r: T,
    len: u64,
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
    fn seek(&mut self, pos: u64) -> Option<()> {
        self.r.seek(SeekFrom::Start(pos)).ok().map(|_| ())
    }
    fn pos(&mut self) -> Option<u64> {
        self.r.stream_position().ok()
    }
    /// Read a box header at the current position → (type, payload start, box end).
    fn header(&mut self, limit: u64) -> Option<([u8; 4], u64, u64)> {
        let start = self.pos()?;
        if start + 8 > limit {
            return None;
        }
        let size = self.u32()? as u64;
        let ty = self.fourcc()?;
        let (payload, end) = match size {
            1 => {
                let s = self.u64()?;
                (start + 16, start + s)
            }
            0 => (start + 8, limit),
            s => (start + 8, start + s),
        };
        if end < payload || end > limit.max(self.len) {
            return None;
        }
        Some((ty, payload, end.min(limit)))
    }
    /// Iterate child boxes in [from, to).
    fn children(&mut self, from: u64, to: u64) -> Vec<([u8; 4], u64, u64)> {
        let mut out = Vec::new();
        let mut p = from;
        while p + 8 <= to {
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

/// Probe an MP4 file. Never panics; returns what it could find.
pub fn probe(path: &Path) -> Option<Mp4Probe> {
    let f = File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    let mut r = R { r: BufReader::with_capacity(16 * 1024, f), len };
    let top = r.children(0, len);
    let mut out = Mp4Probe::default();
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
                    r.seek(s + if v == 1 { 20 } else { 12 })?;
                    movie_ts = r.u32()?;
                }
                b"mvex" => {
                    out.fragmented = true;
                    for (cty, cs, _) in r.children(s, e) {
                        if &cty == b"mehd" {
                            r.seek(cs)?;
                            let v = r.u8()?;
                            r.seek(cs + 4)?;
                            mehd_dur = if v == 1 { r.u64()? } else { r.u32()? as u64 };
                        }
                    }
                }
                b"trak" if out.codec.is_none() => {
                    // trak/mdia/{hdlr,mdhd,minf/stbl/stsd}
                    let Some(&(_, ds, de)) = r.children(s, e).iter().find(|b| &b.0 == b"mdia") else { continue };
                    let mdia = r.children(ds, de);
                    let is_audio = mdia.iter().find(|b| &b.0 == b"hdlr").and_then(|&(_, hs, _)| {
                        r.seek(hs + 8)?;
                        r.fourcc()
                    }) == Some(*b"soun");
                    if !is_audio {
                        continue;
                    }
                    if let Some(&(_, hs, _)) = mdia.iter().find(|b| &b.0 == b"mdhd") {
                        r.seek(hs)?;
                        let v = r.u8()?;
                        r.seek(hs + if v == 1 { 20 } else { 12 })?;
                        track_ts = r.u32()?;
                        mdhd_dur = if v == 1 { r.u64()? } else { r.u32()? as u64 };
                    }
                    let Some(&(_, ns, ne)) = mdia.iter().find(|b| &b.0 == b"minf") else { continue };
                    let Some(&(_, ts, te)) = r.children(ns, ne).iter().find(|b| &b.0 == b"stbl") else { continue };
                    let Some(&(_, ss, se)) = r.children(ts, te).iter().find(|b| &b.0 == b"stsd") else { continue };
                    // stsd: version/flags(4) entry_count(4) then sample entries (boxes)
                    if let Some(&(ety, _, _)) = r.children(ss + 8, se).first() {
                        out.codec = Some(ety);
                    }
                }
                _ => {}
            }
        }
    }

    let secs = |d: u64, ts: u32| (ts > 0 && d > 0).then(|| d as f64 / ts as f64);
    out.duration = secs(mdhd_dur, track_ts).or_else(|| secs(mehd_dur, movie_ts));
    if out.duration.is_none() {
        // sidx: sum of subsegment durations
        if let Some(&(_, s, _)) = top.iter().find(|b| &b.0 == b"sidx") {
            r.seek(s)?;
            let v = r.u8()?;
            r.seek(s + 8)?;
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
            let count = u16::from_be_bytes([b[2], b[3]]) as usize;
            let mut total = 0u64;
            for _ in 0..count {
                r.u32()?;
                total += r.u32()? as u64;
                r.u32()?;
            }
            out.duration = secs(total, ts);
        }
    }
    if out.duration.is_none() && track_ts > 0 {
        // sum trun sample durations over all fragments
        let mut total = 0u64;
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
                for (cty, cs, _) in r.children(ts, te) {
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
                            let n = r.u32()?;
                            if vf & 0x01 != 0 {
                                r.u32()?;
                            }
                            if vf & 0x04 != 0 {
                                r.u32()?;
                            }
                            if vf & 0x100 == 0 {
                                total += n as u64 * default_dur as u64;
                            } else {
                                let per = [0x100u32, 0x200, 0x400, 0x800].iter().filter(|f| vf & **f != 0).count() as u64;
                                for i in 0..n as u64 {
                                    let p = r.pos()?;
                                    total += r.u32()? as u64;
                                    r.seek(p + per * 4)?;
                                    let _ = i;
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
    Some(out)
}
