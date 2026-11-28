//! Tag + audio-property reading (lofty), plus tiny native parsers for DSD (`.dsf`, `.dff`),
//! which lofty does not support.
//!
//! `read_file` never fails: on any error it returns `FileInfo` with the codec guessed from the
//! extension and empty tags, so the scanner still indexes the file (title falls back to the
//! file name later). Codec display names follow the contract in `src/api/types.ts`:
//! FLAC, ALAC, AAC, MP3, WavPack, DSD64/DSD128/…, Opus, Vorbis, WAV, AIFF, APE, Musepack, WMA, TTA.
//! M4A: the sample-entry fourcc from `mp4box::probe` decides ALAC / FLAC (FLAC-in-MP4) / AAC;
//! fragmented MP4 durations (lofty reports 0) also come from `mp4box`.

use crate::util::{ext_lower, parse_lead_f32, parse_lead_u32, parse_year};
use lofty::config::{ParseOptions, ParsingMode};
use lofty::file::{FileType, TaggedFile};
use lofty::prelude::*;
use lofty::probe::Probe;
use lofty::tag::{ItemValue, Tag};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufReader, Cursor, Read, Seek, SeekFrom};
use std::path::Path;

/// Everything the scanner needs from one audio file.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct FileInfo {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album_artist: Option<String>,
    pub album: Option<String>,
    pub genre: Option<String>,
    pub track_no: Option<u32>,
    pub disc_no: Option<u32>,
    pub year: Option<i32>,
    pub duration: f64,
    pub codec: String,
    pub lossless: bool,
    pub sample_rate: u32,
    pub bit_depth: Option<u32>,
    pub channels: u32,
    pub bitrate: Option<u32>,
    pub rg_track_gain: Option<f32>,
    pub rg_album_gain: Option<f32>,
    pub rg_track_peak: Option<f32>,
    pub rg_album_peak: Option<f32>,
    /// Embedded picture present (only detected when `read_art` was requested).
    pub has_art: bool,
}

/// Codec name + lossless flag guessed from an extension (used when parsing fails).
pub fn codec_from_ext(ext: &str) -> (&'static str, bool) {
    match ext {
        "flac" => ("FLAC", true),
        "alac" => ("ALAC", true),
        "m4a" | "mp4" | "aac" => ("AAC", false),
        "mp3" => ("MP3", false),
        "ogg" | "oga" => ("Vorbis", false),
        "opus" => ("Opus", false),
        "wav" => ("WAV", true),
        "aif" | "aiff" => ("AIFF", true),
        "wv" => ("WavPack", true),
        "ape" => ("APE", true),
        "dsf" | "dff" => ("DSD", true),
        "wma" => ("WMA", false),
        "tta" => ("TTA", true),
        "mpc" => ("Musepack", false),
        _ => ("?", false),
    }
}

fn fallback(ext: &str) -> FileInfo {
    let (c, l) = codec_from_ext(ext);
    FileInfo { codec: c.to_string(), lossless: l, channels: 2, ..Default::default() }
}

fn parse_opts(read_art: bool) -> ParseOptions {
    ParseOptions::new().read_cover_art(read_art).parsing_mode(ParsingMode::Relaxed)
}

fn open_tagged(path: &Path, opts: ParseOptions) -> Option<TaggedFile> {
    let probe = Probe::open(path).ok()?;
    let probe = if probe.file_type().is_none() { probe.guess_file_type().ok()? } else { probe };
    probe.options(opts).read().ok()
}

/// Read tags + properties of one file. `read_art` = also detect embedded pictures (slower for
/// files with big embedded art; the scanner only asks when the folder has no image files).
pub fn read_file(path: &Path, read_art: bool) -> FileInfo {
    let ext = ext_lower(path);
    match ext.as_str() {
        "dsf" => return read_dsf(path, read_art).unwrap_or_else(|| fallback(&ext)),
        "dff" => return read_dff(path, read_art).unwrap_or_else(|| fallback(&ext)),
        _ => {}
    }
    let Some(tf) = open_tagged(path, parse_opts(read_art)) else {
        log::debug!("lofty could not read {}", path.display());
        return fallback(&ext);
    };
    let mut info = fallback(&ext);
    let p = tf.properties();
    info.duration = p.duration().as_secs_f64();
    info.sample_rate = p.sample_rate().unwrap_or(0);
    info.channels = p.channels().map(|c| c as u32).unwrap_or(2);
    info.bitrate = p.audio_bitrate().or(p.overall_bitrate()).filter(|b| *b > 0);
    let bd = p.bit_depth().map(|b| b as u32);
    let (codec, lossless): (&str, bool) = match tf.file_type() {
        FileType::Flac => ("FLAC", true),
        FileType::Mp4 => {
            // lofty does not expose FLAC-in-MP4 nor fragmented-MP4 durations → own box walker.
            let pr = crate::mp4box::probe(path).unwrap_or_default();
            if info.duration <= 0.0 {
                info.duration = pr.duration.unwrap_or(0.0);
            }
            match pr.codec.as_ref() {
                Some(b"fLaC") => ("FLAC", true),
                Some(b"alac") => ("ALAC", true),
                Some(b".mp3") => ("MP3", false),
                Some(b"Opus") => ("Opus", false),
                Some(b"ac-3") => ("AC-3", false),
                Some(b"ec-3") => ("E-AC-3", false),
                Some(b"mp4a") => ("AAC", false),
                _ if bd.is_some() => ("ALAC", true),
                _ => ("AAC", false),
            }
        }
        FileType::Mpeg => ("MP3", false),
        FileType::Aac => ("AAC", false),
        FileType::Opus => ("Opus", false),
        FileType::Vorbis => ("Vorbis", false),
        FileType::Speex => ("Speex", false),
        FileType::Wav => ("WAV", true),
        FileType::Aiff => ("AIFF", true),
        FileType::WavPack => ("WavPack", true),
        FileType::Ape => ("APE", true),
        FileType::Mpc => ("Musepack", false),
        _ => codec_from_ext(&ext),
    };
    if info.bitrate.is_none() && info.duration > 0.0 {
        if let Ok(m) = std::fs::metadata(path) {
            info.bitrate = Some((m.len() as f64 * 8.0 / info.duration / 1000.0).round() as u32);
        }
    }
    info.codec = codec.to_string();
    info.lossless = lossless;
    info.bit_depth = if lossless { bd.or(Some(16)) } else { None };
    fill_from_tags(&mut info, &tf);
    if read_art && !info.has_art && matches!(ext.as_str(), "wv" | "ape") {
        // APE "Cover Art (…)" items are not mapped into lofty's generic Tag.
        info.has_art = ape_picture(path).is_some();
    }
    info
}

fn fill_from_tags(info: &mut FileInfo, tf: &TaggedFile) {
    let tags: Vec<&Tag> = tf.primary_tag().into_iter().chain(tf.tags().iter()).collect();
    fill_from_tag_list(info, &tags);
}

fn non_empty(s: impl AsRef<str>) -> Option<String> {
    let t = s.as_ref().trim().trim_matches('\0').trim();
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

/// Multi-value text joined with ", " (e.g. several ARTIST fields).
fn joined(tag: &Tag, key: ItemKey) -> Option<String> {
    let v: Vec<&str> = tag.get_strings(key).map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
    if v.is_empty() {
        None
    } else {
        let mut out: Vec<&str> = Vec::with_capacity(v.len());
        for s in v {
            if !out.contains(&s) {
                out.push(s);
            }
        }
        non_empty(out.join(", "))
    }
}

fn fill_from_tag_list(info: &mut FileInfo, tags: &[&Tag]) {
    fn first<T>(tags: &[&Tag], f: impl Fn(&Tag) -> Option<T>) -> Option<T> {
        tags.iter().find_map(|t| f(t))
    }
    info.title = first(tags, |t| t.title().and_then(non_empty));
    info.artist = first(tags, |t| joined(t, ItemKey::TrackArtist).or_else(|| t.artist().and_then(non_empty)));
    info.album_artist = first(tags, |t| t.get_string(ItemKey::AlbumArtist).and_then(non_empty));
    info.album = first(tags, |t| t.album().and_then(non_empty));
    info.genre = first(tags, |t| joined(t, ItemKey::Genre).or_else(|| t.genre().and_then(non_empty)));
    info.track_no = first(tags, |t| t.track().or_else(|| t.get_string(ItemKey::TrackNumber).and_then(parse_lead_u32)));
    info.disc_no = first(tags, |t| t.disk().or_else(|| t.get_string(ItemKey::DiscNumber).and_then(parse_lead_u32)));
    info.year = first(tags, |t| {
        t.date()
            .map(|d| d.year as i32)
            .filter(|y| *y > 0)
            .or_else(|| t.get_string(ItemKey::Year).and_then(parse_year))
            .or_else(|| t.get_string(ItemKey::RecordingDate).and_then(parse_year))
            .or_else(|| t.get_string(ItemKey::ReleaseDate).and_then(parse_year))
            .or_else(|| t.get_string(ItemKey::OriginalReleaseDate).and_then(parse_year))
    });
    info.rg_track_gain = first(tags, |t| t.get_string(ItemKey::ReplayGainTrackGain).and_then(parse_lead_f32));
    info.rg_album_gain = first(tags, |t| t.get_string(ItemKey::ReplayGainAlbumGain).and_then(parse_lead_f32));
    info.rg_track_peak = first(tags, |t| t.get_string(ItemKey::ReplayGainTrackPeak).and_then(parse_lead_f32));
    info.rg_album_peak = first(tags, |t| t.get_string(ItemKey::ReplayGainAlbumPeak).and_then(parse_lead_f32));
    info.has_art = tags.iter().any(|t| t.picture_count() > 0);
}

/// All tags of a file as key → values (for the "track details" dialog).
pub fn read_raw_tags(path: &Path) -> BTreeMap<String, Vec<String>> {
    let mut out: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let ext = ext_lower(path);
    let tags: Vec<Tag> = if ext == "dsf" || ext == "dff" {
        dsd_id3(path).into_iter().collect()
    } else {
        open_tagged(path, parse_opts(false)).map(|tf| tf.tags().to_vec()).unwrap_or_default()
    };
    for tag in &tags {
        for item in tag.items() {
            let key = item.key().map_key(tag.tag_type()).map(|k| k.to_string()).unwrap_or_else(|| format!("{:?}", item.key()));
            let val = match item.value() {
                ItemValue::Text(s) | ItemValue::Locator(s) => s.clone(),
                ItemValue::Binary(b) => format!("<{} bytes>", b.len()),
            };
            let e = out.entry(key).or_default();
            if !e.contains(&val) {
                e.push(val);
            }
        }
    }
    // FLAC: raw Vorbis comments include fields lofty's generic Tag drops (unknown keys).
    if ext == "flac" {
        if let Ok(f) = File::open(path) {
            let mut r = BufReader::new(f);
            if let Ok(ff) = lofty::flac::FlacFile::read_from(&mut r, parse_opts(false)) {
                if let Some(vc) = ff.vorbis_comments() {
                    for (k, v) in vc.items() {
                        let e = out.entry(k.to_ascii_uppercase()).or_default();
                        if !e.iter().any(|x| x == v) {
                            e.push(v.to_string());
                        }
                    }
                }
            }
        }
    }
    out
}

/// Embedded front cover (or first picture) bytes + mime.
pub fn read_embedded_picture(path: &Path) -> Option<(String, Vec<u8>)> {
    let ext = ext_lower(path);
    let tags: Vec<Tag> = if ext == "dsf" || ext == "dff" {
        dsd_id3(path).into_iter().collect()
    } else {
        open_tagged(path, parse_opts(true))?.tags().to_vec()
    };
    let mut best: Option<&lofty::picture::Picture> = None;
    for t in &tags {
        for p in t.pictures() {
            if p.pic_type() == lofty::picture::PictureType::CoverFront {
                best = Some(p);
                break;
            }
            if best.is_none() {
                best = Some(p);
            }
        }
    }
    let Some(p) = best else {
        return if matches!(ext.as_str(), "wv" | "ape") { ape_picture(path) } else { None };
    };
    let mime = p.mime_type().map(|m| m.as_str().to_string()).unwrap_or_else(|| "image/jpeg".into());
    Some((mime, p.data().to_vec()))
}

/// Picture stored as an APEv2 binary item (`Cover Art (Front)` …) in WavPack / Monkey's Audio.
pub fn ape_picture(path: &Path) -> Option<(String, Vec<u8>)> {
    let mut r = BufReader::new(File::open(path).ok()?);
    let opts = parse_opts(true);
    let tag = match ext_lower(path).as_str() {
        "wv" => lofty::wavpack::WavPackFile::read_from(&mut r, opts).ok()?.ape()?.clone(),
        "ape" => lofty::ape::ApeFile::read_from(&mut r, opts).ok()?.ape()?.clone(),
        _ => return None,
    };
    let mut keys: Vec<&str> = vec!["Cover Art (Front)"];
    keys.extend(lofty::ape::APE_PICTURE_TYPES.iter().copied());
    for key in keys {
        if let Some(item) = tag.get(key) {
            if let ItemValue::Binary(b) = item.value() {
                if let Ok(pic) = lofty::picture::Picture::from_ape_bytes(key, b) {
                    let mime = pic.mime_type().map(|m| m.as_str().to_string()).unwrap_or_else(|| "image/jpeg".into());
                    return Some((mime, pic.data().to_vec()));
                }
            }
        }
    }
    None
}

// ---------------------------------------------------------------- DSD

fn dsd_codec(fs: u32) -> String {
    let mult = (fs as f64 / 44100.0).round() as u32;
    match mult {
        0 => "DSD".into(),
        m => format!("DSD{m}"),
    }
}

fn read_u32_le(b: &[u8], o: usize) -> u32 {
    u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
}
fn read_u64_le(b: &[u8], o: usize) -> u64 {
    let mut a = [0u8; 8];
    a.copy_from_slice(&b[o..o + 8]);
    u64::from_le_bytes(a)
}

/// Parse an ID3v2 blob by wrapping it into a minimal in-memory WAV (lofty reads `ID3 ` chunks).
fn parse_id3_blob(id3: &[u8]) -> Option<Tag> {
    if !id3.starts_with(b"ID3") {
        return None;
    }
    let mut w: Vec<u8> = Vec::with_capacity(id3.len() + 64);
    let fmt: [u8; 16] = {
        let mut f = [0u8; 16];
        f[0..2].copy_from_slice(&1u16.to_le_bytes()); // PCM
        f[2..4].copy_from_slice(&2u16.to_le_bytes());
        f[4..8].copy_from_slice(&44100u32.to_le_bytes());
        f[8..12].copy_from_slice(&(44100u32 * 4).to_le_bytes());
        f[12..14].copy_from_slice(&4u16.to_le_bytes());
        f[14..16].copy_from_slice(&16u16.to_le_bytes());
        f
    };
    let pad = id3.len() % 2;
    let riff_size = 4 + (8 + 16) + (8 + 4) + (8 + id3.len() + pad);
    w.extend_from_slice(b"RIFF");
    w.extend_from_slice(&(riff_size as u32).to_le_bytes());
    w.extend_from_slice(b"WAVE");
    w.extend_from_slice(b"fmt ");
    w.extend_from_slice(&16u32.to_le_bytes());
    w.extend_from_slice(&fmt);
    w.extend_from_slice(b"data");
    w.extend_from_slice(&4u32.to_le_bytes());
    w.extend_from_slice(&[0, 0, 0, 0]);
    w.extend_from_slice(b"ID3 ");
    w.extend_from_slice(&(id3.len() as u32).to_le_bytes());
    w.extend_from_slice(id3);
    if pad == 1 {
        w.push(0);
    }
    let tf = Probe::with_file_type(Cursor::new(w), FileType::Wav)
        .options(ParseOptions::new().read_properties(false).parsing_mode(ParsingMode::Relaxed))
        .read()
        .ok()?;
    tf.tags().first().cloned()
}

struct DsdProps {
    fs: u32,
    channels: u32,
    samples: u64,
    id3_offset: Option<u64>,
}

fn dsf_props(f: &mut File) -> Option<DsdProps> {
    let mut h = [0u8; 28 + 52];
    f.read_exact(&mut h).ok()?;
    if &h[0..4] != b"DSD " || &h[28..32] != b"fmt " {
        return None;
    }
    let meta = read_u64_le(&h, 20);
    let channels = read_u32_le(&h, 28 + 24);
    let fs = read_u32_le(&h, 28 + 28);
    let samples = read_u64_le(&h, 28 + 36);
    Some(DsdProps { fs, channels, samples, id3_offset: (meta > 0).then_some(meta) })
}

fn dff_props(f: &mut File) -> Option<DsdProps> {
    let mut h = [0u8; 16];
    f.read_exact(&mut h).ok()?;
    if &h[0..4] != b"FRM8" || &h[12..16] != b"DSD " {
        return None;
    }
    let (mut fs, mut channels, mut data_size, mut id3) = (0u32, 2u32, 0u64, None);
    let len = f.metadata().ok()?.len();
    let mut pos = 16u64;
    while pos + 12 <= len {
        f.seek(SeekFrom::Start(pos)).ok()?;
        let mut ck = [0u8; 12];
        f.read_exact(&mut ck).ok()?;
        let id = &ck[0..4];
        let size = u64::from_be_bytes(ck[4..12].try_into().ok()?);
        match id {
            b"PROP" => {
                let mut prop = vec![0u8; size.min(1 << 16) as usize];
                f.read_exact(&mut prop).ok()?;
                let mut p = 4usize; // skip "SND "
                while p + 12 <= prop.len() {
                    let sid = &prop[p..p + 4];
                    let ssz = u64::from_be_bytes(prop[p + 4..p + 12].try_into().ok()?) as usize;
                    let body = p + 12;
                    if sid == b"FS  " && body + 4 <= prop.len() {
                        fs = u32::from_be_bytes(prop[body..body + 4].try_into().ok()?);
                    } else if sid == b"CHNL" && body + 2 <= prop.len() {
                        channels = u16::from_be_bytes(prop[body..body + 2].try_into().ok()?) as u32;
                    }
                    p = body + ssz + (ssz & 1);
                }
            }
            b"DSD " => data_size = size,
            b"ID3 " => id3 = Some(pos + 12),
            _ => {}
        }
        pos += 12 + size + (size & 1);
    }
    let samples = if channels > 0 { data_size * 8 / channels as u64 } else { 0 };
    Some(DsdProps { fs, channels, samples, id3_offset: id3 })
}

fn dsd_props_of(path: &Path) -> Option<(DsdProps, File)> {
    let mut f = File::open(path).ok()?;
    let p = if ext_lower(path) == "dff" { dff_props(&mut f)? } else { dsf_props(&mut f)? };
    Some((p, f))
}

fn dsd_id3(path: &Path) -> Option<Tag> {
    let (p, mut f) = dsd_props_of(path)?;
    let off = p.id3_offset?;
    f.seek(SeekFrom::Start(off)).ok()?;
    let mut hdr = [0u8; 10];
    f.read_exact(&mut hdr).ok()?;
    if &hdr[0..3] != b"ID3" {
        return None;
    }
    // syncsafe size
    let sz = ((hdr[6] as usize & 0x7f) << 21) | ((hdr[7] as usize & 0x7f) << 14) | ((hdr[8] as usize & 0x7f) << 7) | (hdr[9] as usize & 0x7f);
    let total = (10 + sz).min(32 << 20);
    let mut buf = vec![0u8; total];
    buf[..10].copy_from_slice(&hdr);
    let n = f.read(&mut buf[10..]).ok()?;
    buf.truncate(10 + n);
    parse_id3_blob(&buf)
}

fn dsd_info(path: &Path, read_art: bool) -> Option<FileInfo> {
    let (p, _f) = dsd_props_of(path)?;
    let mut info = FileInfo {
        codec: dsd_codec(p.fs),
        lossless: true,
        sample_rate: p.fs,
        bit_depth: Some(1),
        channels: p.channels,
        duration: if p.fs > 0 { p.samples as f64 / p.fs as f64 } else { 0.0 },
        bitrate: Some(((p.fs as u64 * p.channels as u64) / 1000) as u32),
        ..Default::default()
    };
    if let Some(tag) = dsd_id3(path) {
        fill_from_tag_list(&mut info, &[&tag]);
        if !read_art {
            info.has_art = false;
        }
    }
    Some(info)
}

fn read_dsf(path: &Path, read_art: bool) -> Option<FileInfo> {
    dsd_info(path, read_art)
}
fn read_dff(path: &Path, read_art: bool) -> Option<FileInfo> {
    dsd_info(path, read_art)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dsd_names() {
        assert_eq!(dsd_codec(2_822_400), "DSD64");
        assert_eq!(dsd_codec(5_644_800), "DSD128");
    }

    #[test]
    fn reads_generated_wav() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("t.wav");
        crate::testutil::write_wav(&p, 44100, 1.5);
        let i = read_file(&p, false);
        assert_eq!(i.codec, "WAV");
        assert!(i.lossless);
        assert_eq!(i.sample_rate, 44100);
        assert_eq!(i.bit_depth, Some(16));
        assert!((i.duration - 1.5).abs() < 0.05, "{}", i.duration);
    }

    #[test]
    fn unreadable_falls_back() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("broken.flac");
        std::fs::write(&p, b"not a flac").unwrap();
        let i = read_file(&p, false);
        assert_eq!(i.codec, "FLAC");
        assert_eq!(i.title, None);
    }
}
