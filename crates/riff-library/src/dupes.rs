//! Duplicate finder: groups tracks that look like the same recording so the user can see which
//! copy is better (FLAC next to an old MP3, the same song on an album and on a compilation …).
//!
//! Same recording = same normalized artist + title (optionally + album) and durations within
//! [`DURATION_SLACK`] seconds — unless the file names carry different version suffixes after the
//! title ([`file_version`]: «(Acoustic Version)» vs «(Strings Version)»). Pure, read-only: nothing is ever deleted or modified here — the UI
//! only offers «Показать в Проводнике» and swapping the worse copies inside playlists.

use riff_core::{DuplicateGroup, DuplicateTrack, LibrarySnapshot, Track, TrackId};
use std::collections::HashMap;

/// Two copies of a recording may differ by encoder padding / trimmed silence.
pub const DURATION_SLACK: f64 = 2.0;

/// Lowercase letters and digits, everything else collapsed into single spaces
/// («Papercut (Live)» and «papercut - live» are the same; «Papercut» is not).
pub fn norm(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut gap = false;
    for c in s.chars().flat_map(|c| c.to_lowercase()) {
        if c.is_alphanumeric() {
            if gap && !out.is_empty() {
                out.push(' ');
            }
            gap = false;
            out.push(c);
        } else {
            gap = true;
        }
    }
    out
}

/// Bigger = better copy: DSD > lossless (bit depth, then sample rate) > lossy (bitrate).
pub fn quality(t: &Track) -> u64 {
    if t.codec.starts_with("DSD") {
        return 4_000_000_000 + (t.sample_rate / 1000) as u64;
    }
    if t.lossless {
        return 2_000_000_000 + t.bit_depth.unwrap_or(16) as u64 * 1_000_000 + (t.sample_rate / 100) as u64;
    }
    t.bitrate.unwrap_or(0) as u64
}

/// What the file name says after the title: «12 - Creed - With Arms Wide Open (Strings Version)»
/// with title «with arms wide open» → «strings version». Empty when the name ends with the title
/// or does not contain it at all (CUE images, «track05») — such files are compatible with each other.
/// `title` must already be normalized ([`norm`]).
pub fn file_version(path: &str, title: &str) -> String {
    let stem = std::path::Path::new(path).file_stem().map(|s| norm(&s.to_string_lossy())).unwrap_or_default();
    let (words, want): (Vec<&str>, Vec<&str>) = (stem.split(' ').collect(), title.split(' ').collect());
    if want.is_empty() || words.len() < want.len() {
        return String::new();
    }
    // last whole-word occurrence of the title (the artist may repeat it: «Bad Company - Bad Company»)
    match (0..=words.len() - want.len()).rev().find(|&i| words[i..i + want.len()] == want[..]) {
        Some(i) => words[i + want.len()..].join(" "),
        None => String::new(),
    }
}

/// Groups of ≥ 2 present tracks, ordered by artist/title; inside a group the best copy is first.
/// `sizes` = track id → file size (0 for CUE virtual tracks). `same_album` also requires the same
/// normalized album title (finds true double files, ignores album vs. compilation).
pub fn find(snap: &LibrarySnapshot, sizes: &HashMap<TrackId, u64>, same_album: bool) -> Vec<DuplicateGroup> {
    /// (artist, title, album or "") — all normalized.
    type Key = (String, String, String);
    let mut by_key: HashMap<Key, Vec<&Track>> = HashMap::new();
    for t in &snap.tracks {
        if t.missing || t.id < 0 {
            continue;
        }
        let (artist, title) = (norm(&t.artist), norm(&t.title));
        // untagged files («Track 01» without an artist) would only produce false positives
        if artist.is_empty() || title.is_empty() {
            continue;
        }
        let album = if same_album { norm(&t.album) } else { String::new() };
        by_key.entry((artist, title, album)).or_default().push(t);
    }
    let size = |t: &Track| sizes.get(&t.id).copied().unwrap_or(0);
    let mut keyed: Vec<(Key, Vec<&Track>)> = by_key.into_iter().filter(|(_, v)| v.len() > 1).collect();
    keyed.sort_by(|a, b| a.0.cmp(&b.0));
    let mut out = Vec::new();
    for (_, mut v) in keyed {
        v.sort_by(|a, b| a.duration.total_cmp(&b.duration).then(a.id.cmp(&b.id)));
        let mut i = 0;
        while i < v.len() {
            // cluster = everything within DURATION_SLACK of the cluster's shortest track
            let mut j = i + 1;
            while j < v.len() && v[j].duration - v[i].duration <= DURATION_SLACK {
                j += 1;
            }
            if j - i > 1 {
                // Same tags, same length, but the file names say «(Acoustic Version)» vs «(Strings
                // Version)»: stores often keep the version only in the file name → different recordings.
                let mut by_version: Vec<(String, Vec<&Track>)> = Vec::new();
                for &t in &v[i..j] {
                    let ver = file_version(&t.path, &norm(&t.title));
                    match by_version.iter_mut().find(|(k, _)| *k == ver) {
                        Some((_, g)) => g.push(t),
                        None => by_version.push((ver, vec![t])),
                    }
                }
                for (_, mut g) in by_version {
                    if g.len() < 2 {
                        continue;
                    }
                    g.sort_by(|a, b| quality(b).cmp(&quality(a)).then(size(b).cmp(&size(a))).then(a.id.cmp(&b.id)));
                    out.push(DuplicateGroup { tracks: g.into_iter().map(|t| DuplicateTrack { id: t.id, file_size: size(t) }).collect() });
                }
            }
            i = j;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[allow(clippy::too_many_arguments)]
    fn track(id: TrackId, artist: &str, title: &str, album: &str, dur: f64, codec: &str, lossless: bool, bits: Option<u32>, rate: u32, kbps: Option<u32>) -> Track {
        Track {
            id,
            path: format!("C:\\m\\{id}.x"),
            cue_start: None,
            cue_end: None,
            title: title.into(),
            artist: artist.into(),
            album_artist: artist.into(),
            album: album.into(),
            album_id: 1,
            track_no: None,
            disc_no: None,
            year: None,
            genre: String::new(),
            duration: dur,
            codec: codec.into(),
            lossless,
            sample_rate: rate,
            bit_depth: bits,
            channels: 2,
            bitrate: kbps,
            cover_key: None,
            rg_track_gain: None,
            rg_album_gain: None,
            rg_track_peak: None,
            rg_album_peak: None,
            play_count: 0,
            last_played: None,
            added_at: 0,
            loved: false,
            missing: false,
        }
    }

    #[test]
    fn normalizes() {
        assert_eq!(norm("  Papercut (Live!) "), "papercut live");
        assert_eq!(norm("papercut - LIVE"), "papercut live");
        assert_eq!(norm("Кино — Группа Крови"), "кино группа крови");
        assert_eq!(norm("!!!"), "");
    }

    #[test]
    fn groups_same_recordings_best_first() {
        let tracks = vec![
            track(1, "Linkin Park", "Papercut", "Hybrid Theory", 184.0, "MP3", false, None, 44100, Some(320)),
            track(2, "LINKIN PARK", "Papercut", "Hybrid Theory (Deluxe)", 185.2, "FLAC", true, Some(16), 44100, Some(900)),
            track(3, "Linkin Park", "papercut", "Best Of", 184.9, "FLAC", true, Some(24), 96000, Some(2800)),
            // live version: same title, much longer → not a duplicate
            track(4, "Linkin Park", "Papercut", "Live in Texas", 191.0, "FLAC", true, Some(16), 44100, Some(900)),
            // other song
            track(5, "Linkin Park", "Crawling", "Hybrid Theory", 209.0, "FLAC", true, Some(16), 44100, Some(900)),
            // no artist → ignored
            track(6, "", "Papercut", "", 184.0, "MP3", false, None, 44100, Some(128)),
            track(7, "", "Papercut", "", 184.0, "MP3", false, None, 44100, Some(128)),
        ];
        let mut snap = LibrarySnapshot { tracks, ..Default::default() };
        let sizes: HashMap<TrackId, u64> = HashMap::new();
        let g = find(&snap, &sizes, false);
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].tracks.iter().map(|t| t.id).collect::<Vec<_>>(), vec![3, 2, 1]);

        // same album required: three different albums → nothing
        assert!(find(&snap, &sizes, true).is_empty());
        snap.tracks[1].album = "hybrid theory".into();
        let g = find(&snap, &sizes, true);
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].tracks.iter().map(|t| t.id).collect::<Vec<_>>(), vec![2, 1]);

        // missing files never show up
        snap.tracks[1].missing = true;
        assert!(find(&snap, &sizes, true).is_empty());
    }

    #[test]
    fn file_names_with_different_versions_are_not_duplicates() {
        assert_eq!(file_version(r"E:\m\12 - Creed - With Arms Wide Open (Strings Version - Remastered 2024).flac", "with arms wide open"), "strings version remastered 2024");
        assert_eq!(file_version(r"E:\m\09. Aching.mp3", "aching"), "");
        assert_eq!(file_version(r"E:\m\image.flac", "aching"), ""); // CUE image / unrelated name
        assert_eq!(file_version(r"E:\m\Bad Company - Bad Company.flac", "bad company"), "");
        assert_eq!(file_version(r"E:\m\01 Linkin Park - I.flac", "i"), ""); // whole words only («i» ≠ «linkin»)
        assert_eq!(file_version(r"E:\m\x.flac", ""), "");

        let mut a = track(1, "Creed", "With Arms Wide Open", "Human Clay", 236.0, "FLAC", true, Some(16), 44100, Some(962));
        let mut b = track(2, "Creed", "With Arms Wide Open", "Human Clay", 236.4, "FLAC", true, Some(16), 44100, Some(932));
        let mut c = track(3, "Creed", "With Arms Wide Open", "Human Clay", 236.2, "MP3", false, None, 44100, Some(320));
        a.path = r"E:\m\21 - Creed - With Arms Wide Open (Acoustic Version).flac".into();
        b.path = r"E:\m\12 - Creed - With Arms Wide Open (Strings Version).flac".into();
        c.path = r"E:\old\With Arms Wide Open (Strings Version).mp3".into();
        let snap = LibrarySnapshot { tracks: vec![a, b, c], ..Default::default() };
        let g = find(&snap, &HashMap::new(), false);
        // acoustic stays alone; the two «strings version» files are one recording (FLAC first)
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].tracks.iter().map(|t| t.id).collect::<Vec<_>>(), vec![2, 3]);
    }

    #[test]
    fn quality_order() {
        let mp3 = track(1, "a", "b", "", 1.0, "MP3", false, None, 44100, Some(320));
        let cd = track(2, "a", "b", "", 1.0, "FLAC", true, Some(16), 44100, Some(900));
        let hi = track(3, "a", "b", "", 1.0, "FLAC", true, Some(24), 96000, Some(2800));
        let dsd = track(4, "a", "b", "", 1.0, "DSD64", true, Some(1), 2_822_400, None);
        assert!(quality(&mp3) < quality(&cd) && quality(&cd) < quality(&hi) && quality(&hi) < quality(&dsd));
    }
}
