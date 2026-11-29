//! CUE sheet parsing and image resolution.
//!
//! - `decode_cue_bytes`: UTF-8 (with/without BOM), UTF-16 (BOM), else the most plausible of
//!   CP1251 (default) / CP1252 (German umlauts …) / Shift_JIS / EUC-JP (`plausibility` score).
//! - `parse_cue`: FILE / TRACK / INDEX 01 / TITLE / PERFORMER / REM DATE / REM GENRE /
//!   REM DISCNUMBER / REM REPLAYGAIN_{ALBUM,TRACK}_{GAIN,PEAK}. INDEX 00 (pregap) is ignored;
//!   a track spans from its INDEX 01 to the next track's INDEX 01 in the same FILE.
//! - `is_image_cue`: decides whether a sheet describes big image file(s) that must be split into
//!   virtual tracks (most FILE entries hold ≥2 tracks), or merely sits next to already-split files
//!   (one track per FILE) — then it is ignored and the files are indexed normally.
//! - `resolve_file`: finds the referenced audio file; tolerates wrong extensions (`.wav` in the
//!   cue, `.flac`/`.wv`/`.ape` on disk), case differences and broken encodings of the name.

use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default, PartialEq)]
pub struct CueSheet {
    pub performer: Option<String>,
    pub title: Option<String>,
    pub date: Option<String>,
    pub genre: Option<String>,
    pub disc_no: Option<u32>,
    pub rg_album_gain: Option<f32>,
    pub rg_album_peak: Option<f32>,
    pub files: Vec<CueFile>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct CueFile {
    /// Name as written in the sheet (relative to the cue's folder).
    pub name: String,
    pub tracks: Vec<CueTrack>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct CueTrack {
    pub number: u32,
    pub title: Option<String>,
    pub performer: Option<String>,
    /// INDEX 01 position in seconds (75 frames per second).
    pub start: f64,
    pub rg_track_gain: Option<f32>,
    pub rg_track_peak: Option<f32>,
}

/// A virtual track: one TRACK of an image FILE with absolute bounds.
#[derive(Debug, Clone, PartialEq)]
pub struct CueSpan {
    pub track: CueTrack,
    pub start: f64,
    /// `None` = to the end of the image file.
    pub end: Option<f64>,
}

/// Part of every cue track's stored signature (`scan.rs`): bump it when decoding / parsing changes what a sheet
/// yields, so the next ordinary scan re-reads every cue once (rows are updated in place: ids, play counts, ♥ stay).
/// 2 — Latin words with a CJK character inside no longer pass for Shift-JIS («It’s» → «It痴»).
pub const DECODER_VERSION: u32 = 2;

/// Decode raw cue bytes to text (see module docs for the heuristics).
pub fn decode_cue_bytes(b: &[u8]) -> String {
    if let Some(rest) = b.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(rest).into_owned();
    }
    if b.starts_with(&[0xFF, 0xFE]) {
        return encoding_rs::UTF_16LE.decode(b).0.into_owned();
    }
    if b.starts_with(&[0xFE, 0xFF]) {
        return encoding_rs::UTF_16BE.decode(b).0.into_owned();
    }
    if let Ok(s) = std::str::from_utf8(b) {
        return s.to_string();
    }
    // Legacy code pages: decode with each candidate (strict), keep the most plausible text.
    // Order matters for ties: CP1251 (the common case here) wins.
    let mut best: Option<(i64, String)> = None;
    for enc in [encoding_rs::WINDOWS_1251, encoding_rs::WINDOWS_1252, encoding_rs::SHIFT_JIS, encoding_rs::EUC_JP] {
        let Some(s) = enc.decode_without_bom_handling_and_without_replacement(b) else { continue };
        let sc = plausibility(&s);
        if best.as_ref().is_none_or(|(b, _)| sc > *b) {
            best = Some((sc, s.into_owned()));
        }
    }
    best.map(|b| b.1).unwrap_or_else(|| encoding_rs::WINDOWS_1251.decode(b).0.into_owned())
}

/// Heuristic score of decoded text: rewards whole-Cyrillic words, accented letters inside Latin
/// words and kana; punishes mixed Latin/Cyrillic words, stray Latin-1 symbols (`¡º¥`),
/// half-width katakana and C1 controls — typical artifacts of a wrong code page.
pub fn plausibility(s: &str) -> i64 {
    let mut score = 0i64;
    for w in s.split(|c: char| c.is_whitespace() || c.is_ascii_punctuation()) {
        let (mut lat, mut cyr, mut l1, mut kana, mut kanji, mut half, mut sym) = (0i64, 0i64, 0i64, 0i64, 0i64, 0i64, 0i64);
        for c in w.chars() {
            match c {
                'a'..='z' | 'A'..='Z' => lat += 1,
                '\u{0400}'..='\u{04FF}' => cyr += 1,
                '\u{00C0}'..='\u{00FF}' if c != '\u{00D7}' && c != '\u{00F7}' => l1 += 1,
                '\u{3040}'..='\u{30FF}' => kana += 1,
                '\u{4E00}'..='\u{9FFF}' | '\u{3000}'..='\u{303F}' | '\u{FF01}'..='\u{FF5E}' => kanji += 1,
                '\u{FF61}'..='\u{FF9F}' => half += 1,
                '\u{0080}'..='\u{00BF}' | '\u{FFFD}' | '\u{2500}'..='\u{25FF}' => sym += 1,
                _ => {}
            }
        }
        if cyr > 0 && (lat > 0 || l1 > 0) {
            score -= 10;
        } else {
            score += cyr;
        }
        if l1 > 0 {
            score += if lat > 0 && cyr == 0 { l1 } else { -2 * l1 };
        }
        // A CJK character glued to Latin letters inside one word («It痴», «Won稚») is a Western code page read as
        // Shift-JIS: CP1252 `’` (0x92) + the next letter form one double-byte character there.
        if (kana > 0 || kanji > 0) && lat > 0 {
            score -= 10;
        } else {
            score += 3 * kana + kanji;
        }
        score += -3 * half - 5 * sym;
    }
    score
}

/// Read + decode + parse a cue file.
pub fn read_cue(path: &Path) -> std::io::Result<CueSheet> {
    let b = std::fs::read(path)?;
    Ok(parse_cue(&decode_cue_bytes(&b)))
}

/// `mm:ss:ff` → seconds.
pub fn parse_msf(s: &str) -> Option<f64> {
    // plain non-negative numbers only: `nan`, `inf`, `-1`, `1e9` are not positions
    fn num(s: &str) -> Option<f64> {
        let s = s.trim();
        if s.is_empty() || s.len() > 12 || !s.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
            return None;
        }
        s.parse::<f64>().ok().filter(|v| v.is_finite())
    }
    let mut it = s.trim().split(':');
    let m = num(it.next()?)?;
    let sec = num(it.next()?)?;
    let f = it.next().and_then(num).unwrap_or(0.0);
    Some(m * 60.0 + sec + f / 75.0)
}

/// Split a cue line into tokens honoring double quotes.
fn tokens(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_q = false;
    let mut had = false;
    for c in line.chars() {
        match c {
            '"' => {
                in_q = !in_q;
                had = true;
            }
            c if c.is_whitespace() && !in_q => {
                if had || !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                    had = false;
                }
            }
            c => cur.push(c),
        }
    }
    if had || !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Value of a `KEY "value"` line: everything after the command, unquoted.
fn rest_value(t: &[String], from: usize) -> Option<String> {
    if t.len() <= from {
        return None;
    }
    let v = t[from..].join(" ").trim().to_string();
    if v.is_empty() {
        None
    } else {
        Some(v)
    }
}

pub fn parse_cue(text: &str) -> CueSheet {
    let mut sheet = CueSheet::default();
    let mut cur_file: Option<CueFile> = None;
    let mut cur_track: Option<CueTrack> = None;
    let mut track_has_index = false;
    // True after any TRACK line (even non-AUDIO): TITLE/PERFORMER no longer apply to the sheet.
    let mut in_track = false;

    fn flush_track(file: &mut Option<CueFile>, track: &mut Option<CueTrack>, has_index: bool) {
        if let (Some(f), Some(t)) = (file.as_mut(), track.take()) {
            if has_index {
                f.tracks.push(t);
            }
        }
    }

    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        let t = tokens(line);
        if t.is_empty() {
            continue;
        }
        let cmd = t[0].to_ascii_uppercase();
        match cmd.as_str() {
            "FILE" => {
                flush_track(&mut cur_file, &mut cur_track, track_has_index);
                if let Some(f) = cur_file.take() {
                    sheet.files.push(f);
                }
                // FILE "name" TYPE — the name is everything except the last token (type).
                let name = if t.len() >= 3 { t[1..t.len() - 1].join(" ") } else { t.get(1).cloned().unwrap_or_default() };
                cur_file = Some(CueFile { name, tracks: vec![] });
            }
            "TRACK" => {
                flush_track(&mut cur_file, &mut cur_track, track_has_index);
                let number = t.get(1).and_then(|n| n.trim().parse::<u32>().ok()).unwrap_or(0);
                let is_audio = t.get(2).map(|k| k.eq_ignore_ascii_case("AUDIO")).unwrap_or(true);
                cur_track = if is_audio { Some(CueTrack { number, ..Default::default() }) } else { None };
                track_has_index = false;
                in_track = true;
                if cur_file.is_none() {
                    cur_file = Some(CueFile::default());
                }
            }
            "INDEX" => {
                if let Some(tr) = cur_track.as_mut() {
                    let idx = t.get(1).and_then(|n| n.parse::<u32>().ok()).unwrap_or(99);
                    if idx == 1 {
                        if let Some(s) = t.get(2).and_then(|v| parse_msf(v)) {
                            tr.start = s;
                            track_has_index = true;
                        }
                    }
                }
            }
            "TITLE" => {
                let v = rest_value(&t, 1);
                match cur_track.as_mut() {
                    Some(tr) => tr.title = v,
                    None if !in_track => sheet.title = v,
                    None => {}
                }
            }
            "PERFORMER" => {
                let v = rest_value(&t, 1);
                match cur_track.as_mut() {
                    Some(tr) => tr.performer = v,
                    None if !in_track => sheet.performer = v,
                    None => {}
                }
            }
            "REM" => {
                let key = t.get(1).map(|k| k.to_ascii_uppercase()).unwrap_or_default();
                let v = rest_value(&t, 2);
                match key.as_str() {
                    "DATE" => sheet.date = v,
                    "GENRE" => sheet.genre = v,
                    "DISCNUMBER" => sheet.disc_no = v.as_deref().and_then(crate::util::parse_lead_u32),
                    "REPLAYGAIN_ALBUM_GAIN" => sheet.rg_album_gain = v.as_deref().and_then(crate::util::parse_lead_f32),
                    "REPLAYGAIN_ALBUM_PEAK" => sheet.rg_album_peak = v.as_deref().and_then(crate::util::parse_lead_f32),
                    "REPLAYGAIN_TRACK_GAIN" => {
                        if let Some(tr) = cur_track.as_mut() {
                            tr.rg_track_gain = v.as_deref().and_then(crate::util::parse_lead_f32);
                        }
                    }
                    "REPLAYGAIN_TRACK_PEAK" => {
                        if let Some(tr) = cur_track.as_mut() {
                            tr.rg_track_peak = v.as_deref().and_then(crate::util::parse_lead_f32);
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    flush_track(&mut cur_file, &mut cur_track, track_has_index);
    if let Some(f) = cur_file.take() {
        sheet.files.push(f);
    }
    sheet.files.retain(|f| !f.tracks.is_empty());
    sheet
}

/// True when the sheet describes image file(s) to split (see module docs).
pub fn is_image_cue(s: &CueSheet) -> bool {
    let files = s.files.len();
    if files == 0 {
        return false;
    }
    let tracks: usize = s.files.iter().map(|f| f.tracks.len()).sum();
    let multi = s.files.iter().filter(|f| f.tracks.len() >= 2).count();
    tracks > files && multi * 2 >= files
}

/// Virtual track spans of one FILE entry, ordered by start.
pub fn spans(file: &CueFile) -> Vec<CueSpan> {
    let mut tr = file.tracks.clone();
    tr.sort_by(|a, b| a.start.partial_cmp(&b.start).unwrap_or(std::cmp::Ordering::Equal));
    let n = tr.len();
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let start = tr[i].start;
        let end = if i + 1 < n { Some(tr[i + 1].start) } else { None };
        out.push(CueSpan { track: tr[i].clone(), start, end });
    }
    out
}

/// Find the audio file a FILE entry refers to.
/// `dir_audio` = audio files present in the cue's folder (from the walk).
pub fn resolve_file(cue_path: &Path, name: &str, single_file: bool, dir_audio: &[PathBuf]) -> Option<PathBuf> {
    let dir = cue_path.parent()?;
    let rel = name.replace('/', "\\");
    let want = dir.join(&rel);
    let want_key = crate::util::path_key(&want.to_string_lossy());
    // 1. exact (case-insensitive) match in the folder listing, or on disk for sub-paths.
    if let Some(p) = dir_audio.iter().find(|p| crate::util::path_key(&p.to_string_lossy()) == want_key) {
        return Some(p.clone());
    }
    if rel.contains('\\') && crate::util::is_audio(&want) && want.is_file() {
        return Some(want);
    }
    // 2. same stem, other audio extension.
    let want_stem = crate::util::stem(&want).to_lowercase();
    let want_parent_key = want.parent().map(|p| crate::util::path_key(&p.to_string_lossy()));
    let same_stem = |p: &PathBuf| {
        crate::util::stem(p).to_lowercase() == want_stem
            && p.parent().map(|d| crate::util::path_key(&d.to_string_lossy())) == want_parent_key
    };
    if let Some(p) = dir_audio.iter().find(|p| same_stem(p)) {
        return Some(p.clone());
    }
    if rel.contains('\\') {
        for ext in crate::util::AUDIO_EXTS {
            let c = want.with_extension(ext);
            if c.is_file() {
                return Some(c);
            }
        }
    }
    if !single_file {
        return None;
    }
    // 3. single-FILE sheet: audio named like the cue ("x.cue" / "x.flac.cue").
    let cue_stem = crate::util::stem(cue_path).to_lowercase();
    if let Some(p) = dir_audio.iter().find(|p| {
        let s = crate::util::stem(p).to_lowercase();
        let n = p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
        s == cue_stem || n == cue_stem
    }) {
        return Some(p.clone());
    }
    // 4. the folder has exactly one audio file.
    if dir_audio.len() == 1 {
        return Some(dir_audio[0].clone());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"REM GENRE "Midwest Rap, Hip-Hop"
REM DATE "2013"
REM REPLAYGAIN_ALBUM_GAIN -8.12 dB
REM REPLAYGAIN_ALBUM_PEAK 0.998
PERFORMER "Eminem"
TITLE "The Marshall Mathers LP 2"
FILE "Eminem - The Marshall Mathers LP 2-1.wav" WAVE
  TRACK 01 AUDIO
    TITLE "Bad Guy"
    REM REPLAYGAIN_TRACK_GAIN -7.50 dB
    INDEX 01 00:00:00
  TRACK 02 AUDIO
    TITLE "Parking Lot"
    PERFORMER "Eminem feat. Someone"
    INDEX 00 07:10:00
    INDEX 01 07:12:51
  TRACK 03 AUDIO
    TITLE "Rhyme Or Reason"
    INDEX 01 08:08:00
FILE "Eminem - The Marshall Mathers LP 2-2.wav" WAVE
  TRACK 04 AUDIO
    TITLE "So Much Better"
    INDEX 01 00:00:00
  TRACK 05 AUDIO
    TITLE "Survival"
    INDEX 01 04:20:00
"#;

    #[test]
    fn parses_sample() {
        let s = parse_cue(SAMPLE);
        assert_eq!(s.performer.as_deref(), Some("Eminem"));
        assert_eq!(s.title.as_deref(), Some("The Marshall Mathers LP 2"));
        assert_eq!(s.genre.as_deref(), Some("Midwest Rap, Hip-Hop"));
        assert_eq!(s.date.as_deref(), Some("2013"));
        assert_eq!(s.rg_album_gain, Some(-8.12));
        assert_eq!(s.files.len(), 2);
        assert_eq!(s.files[0].name, "Eminem - The Marshall Mathers LP 2-1.wav");
        let f = &s.files[0];
        assert_eq!(f.tracks.len(), 3);
        assert_eq!(f.tracks[0].rg_track_gain, Some(-7.5));
        assert_eq!(f.tracks[1].performer.as_deref(), Some("Eminem feat. Someone"));
        assert!((f.tracks[1].start - (7.0 * 60.0 + 12.0 + 51.0 / 75.0)).abs() < 1e-9);
        assert!(is_image_cue(&s));
        let sp = spans(f);
        assert_eq!(sp[0].start, 0.0);
        assert_eq!(sp[0].end, Some(sp[1].start));
        assert_eq!(sp[2].end, None);
        assert_eq!(sp[2].track.number, 3);
    }

    #[test]
    fn split_files_cue_is_ignored() {
        let txt = "FILE \"01. A.wav\" WAVE\n TRACK 01 AUDIO\n  TITLE \"A\"\n  INDEX 01 00:00:00\nFILE \"02. B.wav\" WAVE\n TRACK 02 AUDIO\n  INDEX 01 00:00:00\n";
        let s = parse_cue(txt);
        assert_eq!(s.files.len(), 2);
        assert!(!is_image_cue(&s));
        // 10 files, one with a hidden second track → still "split files".
        let mut many = String::new();
        for i in 1..=10 {
            many += &format!("FILE \"{i}.wav\" WAVE\n TRACK {i:02} AUDIO\n  INDEX 01 00:00:00\n");
        }
        many += " TRACK 11 AUDIO\n  INDEX 01 03:00:00\n";
        assert!(!is_image_cue(&parse_cue(&many)));
    }

    #[test]
    fn encodings() {
        // UTF-8 BOM
        let mut b = vec![0xEF, 0xBB, 0xBF];
        b.extend_from_slice("TITLE \"Привет\"".as_bytes());
        assert_eq!(decode_cue_bytes(&b), "TITLE \"Привет\"");
        // CP1251 Cyrillic
        let (enc, _, _) = encoding_rs::WINDOWS_1251.encode("TITLE \"Кино – Группа крови\"");
        assert_eq!(decode_cue_bytes(&enc), "TITLE \"Кино – Группа крови\"");
        // CP1252 German (would be mixed-script in CP1251)
        let (enc, _, _) = encoding_rs::WINDOWS_1252.encode("PERFORMER \"Hämatom\"");
        assert_eq!(decode_cue_bytes(&enc), "PERFORMER \"Hämatom\"");
        // Japanese legacy encodings
        let jp = "TITLE \"[ペルソナ5]オリジナル・サウンドトラック Disc 1\"
PERFORMER \"目黒将司\"";
        let (enc, _, _) = encoding_rs::EUC_JP.encode(jp);
        assert_eq!(decode_cue_bytes(&enc), jp);
        let (enc, _, _) = encoding_rs::SHIFT_JIS.encode(jp);
        assert_eq!(decode_cue_bytes(&enc), jp);
        // Longer Russian text stays CP1251
        let ru = "PERFORMER \"Король и Шут\"
TITLE \"Акустический альбом\"
  TRACK 01 AUDIO
    TITLE \"Кукла колдуна\"";
        let (enc, _, _) = encoding_rs::WINDOWS_1251.encode(ru);
        assert_eq!(decode_cue_bytes(&enc), ru);
        // English with typographic apostrophes (CP1252 0x92) is valid Shift-JIS too («It’s» → «It痴»): stays Western
        let en = "PERFORMER \"Muse\"
TITLE \"Will of the People\"
  TRACK 02 AUDIO
    TITLE \"You Make Me Feel Like It’s Halloween\"
  TRACK 05 AUDIO
    TITLE \"Won’t Stand Down\"";
        let (enc, _, _) = encoding_rs::WINDOWS_1252.encode(en);
        assert!(encoding_rs::SHIFT_JIS.decode_without_bom_handling_and_without_replacement(&enc).is_some());
        assert_eq!(decode_cue_bytes(&enc), en);
    }

    #[test]
    fn msf() {
        assert_eq!(parse_msf("01:02:00"), Some(62.0));
        assert_eq!(parse_msf("00:00:75"), Some(1.0));
        assert_eq!(parse_msf("3:04"), Some(184.0));
        for bad in ["nan:00:00", "inf:00:00", "-1:00:00", "00:-5:00", "1e9:00:00", "", "12", "a:b:c"] {
            assert_eq!(parse_msf(bad), None, "{bad}");
        }
    }

    /// Duplicate TRACK numbers, tracks before any FILE, INDEX without TRACK, odd quoting: the
    /// parser keeps going and never panics.
    #[test]
    fn odd_sheets_parse() {
        let s = parse_cue("TRACK 01 AUDIO\nINDEX 01 00:00:00\nTRACK 01 AUDIO\nINDEX 01 01:00:00\nINDEX 01\nFILE\nTITLE \"\nREM\nREM DATE\n");
        assert_eq!(s.files.len(), 1);
        assert_eq!(spans(&s.files[0]).len(), 2);
        let s = parse_cue("FILE \"a.wav\" WAVE\nTRACK 4294967296 AUDIO\nINDEX 01 99999999999:00:00\n");
        assert_eq!(s.files[0].tracks[0].number, 0);
    }

    #[test]
    fn resolves_other_extension() {
        let dir = tempfile::tempdir().unwrap();
        let cue = dir.path().join("Album.cue");
        let flac = dir.path().join("Album Image.FLAC");
        let other = dir.path().join("bonus.mp3");
        let audio = vec![flac.clone(), other.clone()];
        assert_eq!(resolve_file(&cue, "Album Image.wav", true, &audio), Some(flac.clone()));
        assert_eq!(resolve_file(&cue, "album image.flac", true, &audio), Some(flac.clone()));
        // broken name, single-file cue, cue named like the image
        let audio2 = vec![dir.path().join("Album.wv"), other.clone()];
        assert_eq!(resolve_file(&cue, "Альбом.wav", true, &audio2), Some(dir.path().join("Album.wv")));
        assert_eq!(resolve_file(&cue, "nope.wav", false, &audio2), None);
    }
}
