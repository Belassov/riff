//! Minimal MP4 box reader for what Symphonia's isomp4 demuxer does not expose:
//! - AAC encoder delay / padding (gapless): `iTunSMPB` (iTunes freeform tag) or the edit list
//!   (`elst` media_time + segment_duration) of the audio track;
//! - total length of *fragmented* MP4 (Tidal FLAC/ALAC-in-MP4) from `mvex/mehd`, where the sample
//!   tables are empty and Symphonia reports no duration.
//!
//! Reads only the top-level box headers and the `moov` box (bounded), never sample data.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

/// Facts about the first audio track. Durations are in the track's media timescale.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Mp4Probe {
    /// Media timescale of the audio track (`mdhd`), usually the sample rate.
    pub timescale: u32,
    /// Encoder delay to drop at the start (media units).
    pub priming: u64,
    /// Number of valid (presented) samples, if signalled (media units).
    pub valid: Option<u64>,
    /// Fragmented file: total duration in seconds (`mehd`).
    pub fragmented_secs: Option<f64>,
}

const MAX_MOOV: u64 = 64 << 20;

fn be_u32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

fn be_u64(b: &[u8], at: usize) -> Option<u64> {
    Some(u64::from_be_bytes(b.get(at..at + 8)?.try_into().ok()?))
}

/// Iterate child boxes of `b`: yields (type, payload).
fn boxes(b: &[u8]) -> impl Iterator<Item = ([u8; 4], &[u8])> {
    let mut pos = 0usize;
    std::iter::from_fn(move || {
        if pos + 8 > b.len() {
            return None;
        }
        let size = be_u32(b, pos)? as u64;
        let typ: [u8; 4] = b[pos + 4..pos + 8].try_into().ok()?;
        let (hdr, size) = match size {
            1 => (16usize, be_u64(b, pos + 8)?),
            0 => (8, (b.len() - pos) as u64),
            s => (8, s),
        };
        if size < hdr as u64 || pos as u64 + size > b.len() as u64 {
            return None;
        }
        let payload = &b[pos + hdr..pos + size as usize];
        pos += size as usize;
        Some((typ, payload))
    })
}

fn child<'a>(b: &'a [u8], name: &[u8; 4]) -> Option<&'a [u8]> {
    boxes(b).find(|(t, _)| t == name).map(|(_, p)| p)
}

/// Parse `iTunSMPB`: " 00000000 PPPPPPPP QQQQQQQQ VVVVVVVVVVVVVVVV …" (hex: priming, padding, valid).
pub(crate) fn parse_itunsmpb(s: &str) -> Option<(u64, u64, u64)> {
    let v: Vec<u64> = s.split_whitespace().take(4).map(|x| u64::from_str_radix(x, 16)).collect::<Result<_, _>>().ok()?;
    (v.len() == 4).then(|| (v[1], v[2], v[3]))
}

fn itunsmpb(moov: &[u8]) -> Option<(u64, u64, u64)> {
    let meta = child(child(moov, b"udta")?, b"meta")?;
    // `meta` is a full box (4 bytes version/flags) in iTunes files; QuickTime style has none.
    let ilst = child(meta.get(4..)?, b"ilst").or_else(|| child(meta, b"ilst"))?;
    for (t, item) in boxes(ilst) {
        if &t != b"----" {
            continue;
        }
        let name = child(item, b"name").and_then(|n| std::str::from_utf8(n.get(4..)?).ok());
        if !name.is_some_and(|n| n.eq_ignore_ascii_case("iTunSMPB")) {
            continue;
        }
        let data = child(item, b"data")?;
        return parse_itunsmpb(std::str::from_utf8(data.get(8..)?).ok()?);
    }
    None
}

fn full_box_version(b: &[u8]) -> Option<u8> {
    b.first().copied()
}

/// (timescale, media duration, first non-empty edit: (media_time, segment_duration in movie units))
fn audio_trak(moov: &[u8]) -> Option<(u32, Option<(u64, u64)>)> {
    for (t, trak) in boxes(moov) {
        if &t != b"trak" {
            continue;
        }
        let Some(mdia) = child(trak, b"mdia") else { continue };
        let is_audio = child(mdia, b"hdlr").and_then(|h| h.get(8..12)) == Some(b"soun".as_slice());
        if !is_audio {
            continue;
        }
        let mdhd = child(mdia, b"mdhd")?;
        let timescale = match full_box_version(mdhd)? {
            1 => be_u32(mdhd, 4 + 16)?,
            _ => be_u32(mdhd, 4 + 8)?,
        };
        let edit = child(trak, b"edts").and_then(|e| child(e, b"elst")).and_then(|elst| {
            let v1 = full_box_version(elst)? == 1;
            let n = be_u32(elst, 4)? as usize;
            let esz = if v1 { 20 } else { 12 };
            (0..n.min(16)).find_map(|i| {
                let at = 8 + i * esz;
                let (seg, mt) = if v1 {
                    (be_u64(elst, at)?, be_u64(elst, at + 8)? as i64)
                } else {
                    (be_u32(elst, at)? as u64, be_u32(elst, at + 4)? as i32 as i64)
                };
                (mt >= 0).then_some((mt as u64, seg))
            })
        });
        return Some((timescale, edit));
    }
    None
}

fn movie_timescale(moov: &[u8]) -> Option<u32> {
    let mvhd = child(moov, b"mvhd")?;
    match full_box_version(mvhd)? {
        1 => be_u32(mvhd, 4 + 16),
        _ => be_u32(mvhd, 4 + 8),
    }
}

fn mehd_duration(moov: &[u8]) -> Option<u64> {
    let mehd = child(child(moov, b"mvex")?, b"mehd")?;
    match full_box_version(mehd)? {
        1 => be_u64(mehd, 4),
        _ => be_u32(mehd, 4).map(u64::from),
    }
    .filter(|&d| d > 0)
}

/// Parse a complete `moov` payload.
pub(crate) fn parse_moov(moov: &[u8]) -> Option<Mp4Probe> {
    let (timescale, edit) = audio_trak(moov)?;
    if timescale == 0 {
        return None;
    }
    let movie_ts = movie_timescale(moov).filter(|&t| t > 0);
    let mut p = Mp4Probe { timescale, ..Default::default() };
    if let Some((priming, _padding, valid)) = itunsmpb(moov) {
        p.priming = priming;
        p.valid = (valid > 0).then_some(valid);
    } else if let Some((media_time, seg)) = edit {
        p.priming = media_time;
        // segment_duration is in movie units; 0 = "until the end" (fragmented files).
        if let (Some(mts), true) = (movie_ts, seg > 0) {
            p.valid = Some((seg as u128 * timescale as u128 / mts as u128) as u64);
        }
    }
    if let (Some(d), Some(mts)) = (mehd_duration(moov), movie_ts) {
        p.fragmented_secs = Some(d as f64 / mts as f64);
    }
    Some(p)
}

/// Read the `moov` box of an MP4 file and extract the facts above. None = not MP4 / no audio.
pub(crate) fn probe(path: &Path) -> Option<Mp4Probe> {
    let mut f = File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    let mut pos = 0u64;
    for _ in 0..64 {
        if pos + 8 > len {
            return None;
        }
        f.seek(SeekFrom::Start(pos)).ok()?;
        let mut h = [0u8; 16];
        f.read_exact(&mut h[..8]).ok()?;
        let mut size = u32::from_be_bytes(h[..4].try_into().ok()?) as u64;
        let typ: [u8; 4] = [h[4], h[5], h[6], h[7]];
        let mut hdr = 8u64;
        if size == 1 {
            f.read_exact(&mut h[8..16]).ok()?;
            size = u64::from_be_bytes(h[8..16].try_into().ok()?);
            hdr = 16;
        } else if size == 0 {
            size = len - pos;
        }
        if size < hdr {
            return None;
        }
        if &typ == b"moov" {
            let n = size - hdr;
            if n > MAX_MOOV {
                return None;
            }
            let mut buf = vec![0u8; n as usize];
            f.read_exact(&mut buf).ok()?;
            return parse_moov(&buf);
        }
        pos += size;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bx(name: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut v = ((payload.len() + 8) as u32).to_be_bytes().to_vec();
        v.extend_from_slice(name);
        v.extend_from_slice(payload);
        v
    }

    fn full(name: &[u8; 4], version: u8, payload: &[u8]) -> Vec<u8> {
        let mut p = vec![version, 0, 0, 0];
        p.extend_from_slice(payload);
        bx(name, &p)
    }

    fn trak(timescale: u32, elst: Option<(u32, i32)>) -> Vec<u8> {
        let mut mdhd = vec![0u8; 8];
        mdhd.extend_from_slice(&timescale.to_be_bytes());
        mdhd.extend_from_slice(&[0u8; 8]);
        let mut hdlr = vec![0u8; 4];
        hdlr.extend_from_slice(b"soun");
        hdlr.extend_from_slice(&[0u8; 12]);
        let mdia = [full(b"mdhd", 0, &mdhd), full(b"hdlr", 0, &hdlr)].concat();
        let mut t = bx(b"mdia", &mdia);
        if let Some((seg, mt)) = elst {
            let mut e = 1u32.to_be_bytes().to_vec();
            e.extend_from_slice(&seg.to_be_bytes());
            e.extend_from_slice(&mt.to_be_bytes());
            e.extend_from_slice(&0x0001_0000u32.to_be_bytes());
            t = [bx(b"edts", &full(b"elst", 0, &e)), t].concat();
        }
        bx(b"trak", &t)
    }

    fn mvhd(ts: u32) -> Vec<u8> {
        let mut p = vec![0u8; 8];
        p.extend_from_slice(&ts.to_be_bytes());
        p.extend_from_slice(&[0u8; 84]);
        full(b"mvhd", 0, &p)
    }

    #[test]
    fn itunsmpb_tag_wins() {
        assert_eq!(
            parse_itunsmpb(" 00000000 00000840 00000140 000000000082A280 00000000 00000000"),
            Some((2112, 320, 0x82A280))
        );
        let mut name = vec![0u8; 4];
        name.extend_from_slice(b"iTunSMPB");
        let mut data = vec![0, 0, 0, 1, 0, 0, 0, 0];
        data.extend_from_slice(b" 00000000 00000840 00000140 0000000000001000 00000000");
        let ff = bx(b"----", &[bx(b"mean", b"\0\0\0\0com.apple.iTunes"), bx(b"name", &name), bx(b"data", &data)].concat());
        let meta = full(b"meta", 0, &[full(b"hdlr", 0, &[0u8; 20]), bx(b"ilst", &ff)].concat());
        let moov = [mvhd(1000), trak(44100, Some((5000, 1024))), bx(b"udta", &meta)].concat();
        let p = parse_moov(&moov).unwrap();
        assert_eq!((p.timescale, p.priming, p.valid), (44100, 2112, Some(4096)));
    }

    #[test]
    fn edit_list_and_fragmented_duration() {
        // elst: media_time 1024, 2 s of movie time (timescale 1000) → 88200 valid samples.
        let moov = [mvhd(1000), trak(44100, Some((2000, 1024)))].concat();
        let p = parse_moov(&moov).unwrap();
        assert_eq!((p.priming, p.valid, p.fragmented_secs), (1024, Some(88200), None));
        // Empty edit (media_time −1) is skipped → no priming.
        let p = parse_moov(&[mvhd(1000), trak(48000, Some((0, -1)))].concat()).unwrap();
        assert_eq!(p.priming, 0);
        // Fragmented (Tidal): mvex/mehd duration in movie units.
        let mvex = bx(b"mvex", &full(b"mehd", 0, &26_347_239u32.to_be_bytes()));
        let p = parse_moov(&[mvhd(192_000), trak(192_000, None), mvex].concat()).unwrap();
        assert!((p.fragmented_secs.unwrap() - 137.225).abs() < 1e-3);
        // Garbage never panics.
        assert!(parse_moov(&[0xff; 7]).is_none());
        assert!(parse_moov(&bx(b"trak", &[0x00, 0x00, 0x00, 0x09, b'm', b'd'])).is_none());
    }
}
