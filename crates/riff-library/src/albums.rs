//! Album grouping (pure functions; the DB side lives in `store.rs::rebuild_albums`).
//!
//! Rule: tracks belong to the same album when they share the normalized album title AND the same
//! "group dir" — the track's folder, or its parent when the folder is a disc folder
//! (`CD1`, `Disc 2`, `2014 - X CD 1`, `диск 2` …). Disc suffixes in titles (`Album (CD 2)`) are
//! ignored for grouping. Grouping by folder (not by artist) keeps compilations and
//! "feat." tracks together; the album artist is then resolved per group:
//!   1. most common non-empty ALBUMARTIST tag, else
//!   2. most common ARTIST if it covers ≥ 50% of tracks, else "Various Artists".
//!
//! Album year = min track year. Track order = disc, track number, title.

use riff_core::TrackId;
use std::collections::HashMap;

pub const VARIOUS: &str = "Various Artists";

#[derive(Debug, Clone)]
pub struct AlbumInput {
    pub id: TrackId,
    pub path: String,
    pub dir: String,
    pub title: String,
    pub artist: String,
    pub album_artist: String,
    pub album: String,
    pub disc_no: Option<u32>,
    pub track_no: Option<u32>,
    pub year: Option<i32>,
    pub has_art: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AlbumGroup {
    /// Stable identity (group dir key + normalized title).
    pub key: String,
    pub title: String,
    pub artist: String,
    pub year: Option<i32>,
    /// Group dir (album folder).
    pub dir: String,
    /// Distinct track folders (album folder and/or disc folders).
    pub dirs: Vec<String>,
    pub track_ids: Vec<TrackId>,
    /// First track (in order) with embedded art.
    pub art_track: Option<String>,
}

/// True for disc sub-folders like `CD1`, `Disc 2`, `2014 - X CD 1`.
pub fn is_disc_folder(name: &str) -> bool {
    disc_number(name).is_some()
}

/// Disc number from a folder name / title fragment (`CD 2` → 2, `Disc1` → 1, `диск 3` → 3).
pub fn disc_number(name: &str) -> Option<u32> {
    let n = name.to_lowercase();
    let chars: Vec<char> = n.chars().collect();
    for needle in ["cd", "disc", "disk", "диск"] {
        let nd: Vec<char> = needle.chars().collect();
        let mut i = 0;
        while i + nd.len() <= chars.len() {
            if chars[i..i + nd.len()] == nd[..] && (i == 0 || !chars[i - 1].is_alphanumeric()) {
                let mut j = i + nd.len();
                while j < chars.len() && matches!(chars[j], ' ' | '-' | '_' | '.' | '#') {
                    j += 1;
                }
                let digits: String = chars[j..].iter().take_while(|c| c.is_ascii_digit()).collect();
                if let Ok(d) = digits.parse::<u32>() {
                    return Some(d);
                }
            }
            i += 1;
        }
    }
    None
}

/// Album folder for a track folder (parent when the folder is a disc folder).
pub fn group_dir(track_dir: &str) -> String {
    let p = std::path::Path::new(track_dir);
    let name = crate::util::dir_name(p);
    if is_disc_folder(&name) {
        if let Some(parent) = p.parent() {
            let ps = parent.to_string_lossy();
            if !ps.is_empty() {
                return ps.into_owned();
            }
        }
    }
    track_dir.to_string()
}

/// Remove trailing disc markers: `Album (CD 1)`, `Album [Disc 2]`, `Album - CD2`, `Album CD1`.
pub fn strip_disc_suffix(title: &str) -> String {
    let t = title.trim();
    let lower = t.to_lowercase();
    // bracketed suffix
    for (open, close) in [('(', ')'), ('[', ']'), ('{', '}')] {
        if lower.ends_with(close) {
            if let Some(pos) = lower.rfind(open) {
                let inner = &lower[pos + open.len_utf8()..lower.len() - close.len_utf8()];
                if is_disc_folder(inner) && inner.split_whitespace().count() <= 3 {
                    if let Some(head) = t.get(..pos) {
                        return head.trim_end_matches([' ', '-']).trim().to_string();
                    }
                }
            }
        }
    }
    // bare suffix: "... CD1", "... - Disc 2"
    let words: Vec<&str> = t.split_whitespace().collect();
    for take in 1..=2usize {
        if words.len() > take {
            let tail = words[words.len() - take..].join(" ");
            if is_disc_folder(&tail) && tail.chars().next().is_some_and(|c| c.is_alphabetic()) {
                let head = words[..words.len() - take].join(" ");
                return head.trim_end_matches([' ', '-']).trim().to_string();
            }
        }
    }
    t.to_string()
}

fn norm(s: &str) -> String {
    strip_disc_suffix(s).to_lowercase().split_whitespace().collect::<Vec<_>>().join(" ")
}

fn most_common<'a>(it: impl Iterator<Item = &'a str>) -> Option<(&'a str, usize)> {
    let mut m: HashMap<&str, usize> = HashMap::new();
    let mut order: Vec<&str> = Vec::new();
    for s in it {
        if s.is_empty() {
            continue;
        }
        let e = m.entry(s).or_insert(0);
        if *e == 0 {
            order.push(s);
        }
        *e += 1;
    }
    // ties → first seen (tracks are pre-sorted, so deterministic)
    order.into_iter().map(|s| (s, m[s])).fold(None, |acc: Option<(&str, usize)>, x| match acc {
        Some(a) if a.1 >= x.1 => Some(a),
        _ => Some(x),
    })
}

fn sort_key(t: &AlbumInput) -> (u32, u32, String) {
    (t.disc_no.unwrap_or(1), t.track_no.unwrap_or(u32::MAX), t.title.to_lowercase())
}

/// Group tracks into albums. Input order does not matter; output is sorted by key.
pub fn group_albums(tracks: &[AlbumInput]) -> Vec<AlbumGroup> {
    let mut groups: HashMap<String, Vec<&AlbumInput>> = HashMap::new();
    for t in tracks {
        let gdir = group_dir(&t.dir);
        let key = format!("{}\u{1f}{}", crate::util::path_key(&gdir), norm(&t.album));
        groups.entry(key).or_default().push(t);
    }
    let mut out: Vec<AlbumGroup> = groups
        .into_iter()
        .map(|(key, mut ts)| {
            ts.sort_by(|a, b| sort_key(a).cmp(&sort_key(b)).then(a.path.cmp(&b.path)));
            let artist = match most_common(ts.iter().map(|t| t.album_artist.as_str())) {
                Some((a, _)) => a.to_string(),
                None => match most_common(ts.iter().map(|t| t.artist.as_str())) {
                    Some((a, n)) if n * 2 >= ts.len() => a.to_string(),
                    Some(_) => VARIOUS.to_string(),
                    None => String::new(),
                },
            };
            let raw_title = most_common(ts.iter().map(|t| t.album.as_str())).map(|x| x.0).unwrap_or("");
            let distinct_titles = {
                let mut v: Vec<&str> = ts.iter().map(|t| t.album.as_str()).collect();
                v.sort();
                v.dedup();
                v.len()
            };
            let title = if distinct_titles > 1 { strip_disc_suffix(raw_title) } else { raw_title.to_string() };
            let year = ts.iter().filter_map(|t| t.year).filter(|y| *y > 0).min();
            let mut dirs: Vec<String> = Vec::new();
            for t in &ts {
                if !dirs.contains(&t.dir) {
                    dirs.push(t.dir.clone());
                }
            }
            let dir = group_dir(&ts[0].dir);
            AlbumGroup {
                key,
                title,
                artist,
                year,
                dir,
                dirs,
                track_ids: ts.iter().map(|t| t.id).collect(),
                art_track: ts.iter().find(|t| t.has_art).map(|t| t.path.clone()),
            }
        })
        .collect();
    out.sort_by(|a, b| a.key.cmp(&b.key));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[allow(clippy::too_many_arguments)]
    fn t(id: i64, dir: &str, album: &str, artist: &str, aa: &str, disc: Option<u32>, no: Option<u32>, year: Option<i32>) -> AlbumInput {
        AlbumInput {
            id,
            path: format!("{dir}\\{id}.flac"),
            dir: dir.into(),
            title: format!("T{id}"),
            artist: artist.into(),
            album_artist: aa.into(),
            album: album.into(),
            disc_no: disc,
            track_no: no,
            year,
            has_art: false,
        }
    }

    #[test]
    fn disc_folders() {
        assert!(is_disc_folder("CD1"));
        assert!(is_disc_folder("Disc 2"));
        assert!(is_disc_folder("2014 - X CD 1"));
        assert!(is_disc_folder("2016 - CD 2 Wir Sind Gott Bonus Tracks"));
        assert!(!is_disc_folder("Hullabaloo (2 CD) [WPCR-12849-50]"));
        assert!(!is_disc_folder("ABCD 1"));
        assert_eq!(disc_number("2016 - CD 2 Wir Sind Gott Bonus Tracks"), Some(2));
        assert_eq!(disc_number("Disc1"), Some(1));
        assert_eq!(group_dir("E:\\m\\Album\\CD2"), "E:\\m\\Album");
        assert_eq!(group_dir("E:\\m\\Album"), "E:\\m\\Album");
        assert_eq!(strip_disc_suffix("Hybrid Theory (CD 2)"), "Hybrid Theory");
        assert_eq!(strip_disc_suffix("Hybrid Theory - Disc 1"), "Hybrid Theory");
        assert_eq!(strip_disc_suffix("Live CD1"), "Live");
        assert_eq!(strip_disc_suffix("Black Holes"), "Black Holes");
    }

    #[test]
    fn groups_multi_disc_and_feat() {
        let tracks = vec![
            t(1, "E:\\m\\LP\\HT\\CD1", "Hybrid Theory", "Linkin Park", "", Some(1), Some(2), Some(2000)),
            t(2, "E:\\m\\LP\\HT\\CD1", "Hybrid Theory", "Linkin Park", "", Some(1), Some(1), Some(2020)),
            t(3, "E:\\m\\LP\\HT\\CD2", "Hybrid Theory", "Linkin Park, Jonathan Davis", "", Some(2), Some(1), None),
            // Same album title but in another folder → another album.
            t(4, "E:\\m\\LP\\HT Deluxe", "Hybrid Theory", "Linkin Park", "", None, Some(1), Some(2001)),
            // Compilation without album artist.
            t(5, "E:\\m\\OST", "Game OST", "A", "", None, Some(1), None),
            t(6, "E:\\m\\OST", "Game OST", "B", "", None, Some(2), None),
            t(7, "E:\\m\\OST", "Game OST", "C", "", None, Some(3), None),
            // Album artist wins.
            t(8, "E:\\m\\Korn", "FTL", "Korn, Fred Durst", "Korn", None, Some(8), None),
            t(9, "E:\\m\\Korn", "FTL", "Korn", "Korn", None, Some(1), None),
        ];
        let g = group_albums(&tracks);
        assert_eq!(g.len(), 4);
        let ht = g.iter().find(|a| a.dir == "E:\\m\\LP\\HT").unwrap();
        assert_eq!(ht.track_ids, vec![2, 1, 3]);
        assert_eq!(ht.year, Some(2000));
        assert_eq!(ht.artist, "Linkin Park");
        assert_eq!(ht.dirs.len(), 2);
        let ost = g.iter().find(|a| a.title == "Game OST").unwrap();
        assert_eq!(ost.artist, VARIOUS);
        let korn = g.iter().find(|a| a.title == "FTL").unwrap();
        assert_eq!(korn.artist, "Korn");
        assert_eq!(korn.track_ids, vec![9, 8]);
        // keys are stable
        let g2 = group_albums(&tracks.iter().rev().cloned().collect::<Vec<_>>());
        assert_eq!(g.iter().map(|a| &a.key).collect::<Vec<_>>(), g2.iter().map(|a| &a.key).collect::<Vec<_>>());
    }
}
