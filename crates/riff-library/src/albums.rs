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
//!
//! Merge pass (same group dir only; the bigger group keeps its key, so ids stay stable):
//!   - edition suffixes: `Title (Deluxe Edition)` next to `Title` → one album;
//!   - untagged strays: tracks without artist tags whose album fell back to the folder name join
//!     the only tagged album of that folder (or of the parent folder) when it is bigger.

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
    for needle in ["cd", "disc", "disk", "диск"] { // i18n-ok: matches folder / title words (data), not UI text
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

/// Strip trailing bracketed edition markers from a normalized title:
/// `x (deluxe edition)`, `x [remastered 2011]`, `x (explicit)` → `x`.
pub fn strip_edition(norm_title: &str) -> String {
    const WORDS: [&str; 9] = ["deluxe", "edition", "remaster", "expanded", "bonus", "anniversary", "reissue", "explicit", "special"];
    let mut t = norm_title.trim().to_string();
    while let Some(close) = t.chars().last().filter(|c| *c == ')' || *c == ']') {
        let open = if close == ')' { '(' } else { '[' };
        let Some(pos) = t.rfind(open) else { break };
        let inner = &t[pos + 1..t.len() - 1];
        if pos == 0 || !WORDS.iter().any(|w| inner.contains(w)) {
            break;
        }
        t = t[..pos].trim_end_matches([' ', '-']).trim().to_string();
    }
    t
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

fn split_key(k: &str) -> (&str, &str) {
    k.split_once('\u{1f}').unwrap_or((k, ""))
}

fn apply_merges(groups: &mut HashMap<String, Vec<&AlbumInput>>, merges: Vec<(String, String)>) {
    for (from, into) in merges {
        if let Some(v) = groups.remove(&from) {
            groups.entry(into).or_default().extend(v);
        }
    }
}

/// See the module docs ("Merge pass").
fn merge_groups(groups: &mut HashMap<String, Vec<&AlbumInput>>) {
    let size = |g: &HashMap<String, Vec<&AlbumInput>>, k: &str| g.get(k).map_or(0, |v| v.len());
    // edition suffixes
    let mut by_base: HashMap<(String, String), Vec<String>> = HashMap::new();
    for k in groups.keys() {
        let (dir, title) = split_key(k);
        by_base.entry((dir.to_string(), strip_edition(title))).or_default().push(k.clone());
    }
    let mut merges: Vec<(String, String)> = Vec::new(); // (from, into)
    for ks in by_base.values().filter(|v| v.len() > 1) {
        let Some(into) = ks.iter().max_by_key(|k| (size(groups, k), std::cmp::Reverse(k.len()), (*k).clone())).cloned() else { continue };
        merges.extend(ks.iter().filter(|k| **k != into).map(|k| (k.clone(), into.clone())));
    }
    apply_merges(groups, merges);

    // untagged strays
    let is_stray = |ts: &Vec<&AlbumInput>| {
        ts.iter().all(|t| {
            t.artist.is_empty()
                && t.album_artist.is_empty()
                && t.album.eq_ignore_ascii_case(&crate::util::dir_name(std::path::Path::new(&group_dir(&t.dir))))
        })
    };
    let mut tagged_by_dir: HashMap<String, Vec<String>> = HashMap::new();
    for (k, ts) in groups.iter() {
        if !is_stray(ts) {
            tagged_by_dir.entry(split_key(k).0.to_string()).or_default().push(k.clone());
        }
    }
    let mut merges: Vec<(String, String)> = Vec::new();
    for (k, ts) in groups.iter().filter(|(_, ts)| is_stray(ts)) {
        let dir = split_key(k).0;
        let parent = std::path::Path::new(dir).parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
        for d in [dir, parent.as_str()] {
            if let Some(v) = tagged_by_dir.get(d) {
                if let [only] = v.as_slice() {
                    if size(groups, only) > ts.len() {
                        merges.push((k.clone(), only.clone()));
                    }
                }
                break;
            }
        }
    }
    apply_merges(groups, merges);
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
    merge_groups(&mut groups);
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
    fn merges_editions_and_strays() {
        let tracks = vec![
            t(1, "E:\\m\\10Y", "(How To Live) As Ghosts", "10 Years", "10 Years", None, Some(1), None),
            t(2, "E:\\m\\10Y", "(How To Live) As Ghosts", "10 Years", "10 Years", None, Some(2), None),
            t(3, "E:\\m\\10Y", "(how to live) AS GHOSTS (Deluxe Edition)", "10 Years", "10 Years", None, Some(15), None),
            t(4, "E:\\m\\TOOL - Aenima", "Aenima", "TOOL", "TOOL", None, Some(1), None),
            t(5, "E:\\m\\TOOL - Aenima", "Aenima", "TOOL", "TOOL", None, Some(2), None),
            t(6, "E:\\m\\TOOL - Aenima", "TOOL - Aenima", "", "", None, Some(15), None),
            t(7, "E:\\m\\NB\\Here and Now", "Here and Now", "Nickelback", "", None, Some(1), None),
            t(8, "E:\\m\\NB\\Here and Now", "Here and Now", "Nickelback", "", None, Some(2), None),
            t(9, "E:\\m\\NB\\Here and Now\\Nickelback", "Nickelback", "", "", None, Some(12), None),
            // two real albums in one folder stay apart; a stray next to them is ambiguous → stays
            t(10, "E:\\m\\Mix", "A", "X", "", None, Some(1), None),
            t(11, "E:\\m\\Mix", "B", "Y", "", None, Some(1), None),
            t(12, "E:\\m\\Mix", "Mix", "", "", None, Some(1), None),
            // a lone deluxe album keeps its own title
            t(13, "E:\\m\\Solo", "Solo (Deluxe Edition)", "Z", "", None, Some(1), None),
        ];
        let g = group_albums(&tracks);
        let of = |id: i64| g.iter().find(|a| a.track_ids.contains(&id)).unwrap();
        assert_eq!(of(3).track_ids, vec![1, 2, 3]);
        assert_eq!(of(3).title, "(How To Live) As Ghosts");
        assert_eq!(of(6).track_ids, vec![4, 5, 6]);
        assert_eq!(of(6).title, "Aenima");
        assert_eq!(of(6).artist, "TOOL");
        assert_eq!(of(9).track_ids, vec![7, 8, 9]);
        assert_eq!(of(9).dir, "E:\\m\\NB\\Here and Now");
        assert_eq!(g.iter().filter(|a| a.dir == "E:\\m\\Mix").count(), 3);
        assert_eq!(of(13).title, "Solo (Deluxe Edition)");
        assert_eq!(g.len(), 7);
        assert_eq!(strip_edition("x (deluxe edition) [remastered 2011]"), "x");
        assert_eq!(strip_edition("(how to live) as ghosts"), "(how to live) as ghosts");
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
