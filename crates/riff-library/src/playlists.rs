//! Playlists: DB CRUD helpers and M3U/M3U8 parsing/formatting.
//!
//! - Ids are 8-char random base36 strings (`util::short_id`); built-in auto playlists use the
//!   fixed ids `all`, `hires`, `recent`, `most`, `loved` (created once on first open).
//! - Auto playlists store no items — the UI computes them from `rule` (see src/store/playlists.ts).
//! - User-defined smart playlists are auto playlists whose rule is `smart:<json>` (rule builder,
//!   src/features/smart). The rule is evaluated only in the UI (one evaluator, no drift); to
//!   export one, the UI passes the resolved track ids (`Library::export_playlist_ids`).
//! - M3U import accepts absolute and relative paths (relative to the playlist file), `file:///`
//!   URLs, `#EXTINF`, `#PLAYLIST:`; `.m3u` falls back to CP1251 when not valid UTF-8.
//! - M3U8 export writes `#EXTINF:<secs>,<artist> - <title>`; CUE virtual tracks are written as the
//!   image path preceded by `#RIFF-CUE:<track number>` so a re-import maps back to the exact track.

use anyhow::{anyhow, Result};
use riff_core::{Playlist, PlaylistKind, Track, TrackId};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::{Path, PathBuf};

/// Built-in auto playlists: (id, name, rule). The names are seed data written once into the
/// database (never translated here): the UI shows the built-in ones in its own language, and
/// recognises both these English seeds and the Russian ones older versions wrote.
pub const AUTO_PLAYLISTS: &[(&str, &str, &str)] = &[
    ("all", "All tracks", "all"),
    ("hires", "Hi-Res 24/96", "hires"),
    ("recent", "Recently added", "recent"),
    ("most", "Most played", "most-played"),
    ("loved", "Loved", "loved"),
];

pub fn ensure_auto_playlists(conn: &Connection) -> Result<()> {
    if crate::db::get_setting(conn, "auto_playlists_created")?.is_some() {
        return Ok(());
    }
    let base: i64 = conn.query_row("SELECT COALESCE(MAX(position)+1, 0) FROM playlists", [], |r| r.get(0))?;
    for (i, (id, name, rule)) in AUTO_PLAYLISTS.iter().enumerate() {
        conn.execute(
            "INSERT OR IGNORE INTO playlists(id, name, kind, rule, position, created_at) VALUES(?1,?2,'auto',?3,?4,?5)",
            params![id, name, rule, base + i as i64, crate::util::now_ms()],
        )?;
    }
    crate::db::set_setting(conn, "auto_playlists_created", Some("1"))?;
    Ok(())
}

pub fn list(conn: &Connection) -> Result<Vec<Playlist>> {
    let mut st = conn.prepare("SELECT id, name, kind, rule, eq_preset FROM playlists ORDER BY position, created_at")?;
    let mut items = conn.prepare_cached("SELECT track_id FROM playlist_items WHERE playlist_id=?1 ORDER BY pos")?;
    type Row = (String, String, String, Option<String>, Option<String>);
    let rows: Vec<Row> =
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?.collect::<rusqlite::Result<_>>()?;
    let mut out = Vec::with_capacity(rows.len());
    for (id, name, kind, rule, eq) in rows {
        let kind = if kind == "auto" { PlaylistKind::Auto } else { PlaylistKind::Normal };
        let track_ids = if kind == PlaylistKind::Normal {
            items.query_map([&id], |r| r.get(0))?.collect::<rusqlite::Result<Vec<TrackId>>>()?
        } else {
            vec![]
        };
        out.push(Playlist { id, name, kind, rule, track_ids, eq_preset: eq });
    }
    Ok(out)
}

/// One playlist (a direct lookup — does not load every other playlist's items).
pub fn get(conn: &Connection, id: &str) -> Result<Option<Playlist>> {
    type Row = (String, String, Option<String>, Option<String>);
    let row: Option<Row> = conn
        .query_row("SELECT name, kind, rule, eq_preset FROM playlists WHERE id=?1", [id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })
        .optional()?;
    let Some((name, kind, rule, eq_preset)) = row else { return Ok(None) };
    let kind = if kind == "auto" { PlaylistKind::Auto } else { PlaylistKind::Normal };
    let track_ids = if kind == PlaylistKind::Normal {
        conn.prepare_cached("SELECT track_id FROM playlist_items WHERE playlist_id=?1 ORDER BY pos")?
            .query_map([id], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<TrackId>>>()?
    } else {
        vec![]
    };
    Ok(Some(Playlist { id: id.to_string(), name, kind, rule, track_ids, eq_preset }))
}

pub fn create(conn: &Connection, name: &str, track_ids: &[TrackId], eq_preset: Option<&str>) -> Result<Playlist> {
    let mut id = crate::util::short_id();
    while conn.query_row("SELECT 1 FROM playlists WHERE id=?1", [&id], |_| Ok(())).optional()?.is_some() {
        id = crate::util::short_id();
    }
    let pos: i64 = conn.query_row("SELECT COALESCE(MAX(position)+1, 0) FROM playlists", [], |r| r.get(0))?;
    conn.execute(
        "INSERT INTO playlists(id, name, kind, eq_preset, position, created_at) VALUES(?1,?2,'normal',?3,?4,?5)",
        params![id, name, eq_preset, pos, crate::util::now_ms()],
    )?;
    set_tracks(conn, &id, track_ids)?;
    Ok(Playlist {
        id,
        name: name.to_string(),
        kind: PlaylistKind::Normal,
        rule: None,
        track_ids: track_ids.to_vec(),
        eq_preset: eq_preset.map(|s| s.to_string()),
    })
}

fn must_exist(n: usize, id: &str) -> Result<()> {
    if n == 0 {
        Err(anyhow!("playlist not found: {id}"))
    } else {
        Ok(())
    }
}

pub fn rename(conn: &Connection, id: &str, name: &str) -> Result<()> {
    must_exist(conn.execute("UPDATE playlists SET name=?2 WHERE id=?1", params![id, name])?, id)
}

pub fn delete(conn: &Connection, id: &str) -> Result<()> {
    conn.execute("DELETE FROM playlist_items WHERE playlist_id=?1", [id])?;
    must_exist(conn.execute("DELETE FROM playlists WHERE id=?1", [id])?, id)
}

pub fn set_tracks(conn: &Connection, id: &str, track_ids: &[TrackId]) -> Result<()> {
    let kind: Option<String> = conn.query_row("SELECT kind FROM playlists WHERE id=?1", [id], |r| r.get(0)).optional()?;
    match kind.as_deref() {
        None => return Err(anyhow!("playlist not found: {id}")),
        Some("auto") => return Err(anyhow!("auto playlist contents are computed: {id}")),
        _ => {}
    }
    conn.execute("DELETE FROM playlist_items WHERE playlist_id=?1", [id])?;
    let mut st = conn.prepare_cached("INSERT INTO playlist_items(playlist_id, pos, track_id) VALUES(?1,?2,?3)")?;
    for (i, t) in track_ids.iter().enumerate() {
        st.execute(params![id, i as i64, t])?;
    }
    Ok(())
}

/// Reorder the sidebar: listed ids first in the given order, the rest keep their relative order.
pub fn set_order(conn: &Connection, ids: &[String]) -> Result<()> {
    let all = list(conn)?;
    let mut order: Vec<String> = ids.iter().filter(|i| all.iter().any(|p| &p.id == *i)).cloned().collect();
    for p in &all {
        if !order.contains(&p.id) {
            order.push(p.id.clone());
        }
    }
    let mut st = conn.prepare_cached("UPDATE playlists SET position=?2 WHERE id=?1")?;
    for (i, id) in order.iter().enumerate() {
        st.execute(params![id, i as i64])?;
    }
    Ok(())
}

/// Rule prefix of user-defined smart playlists: `smart:<json>` (kind 'auto'). The JSON is the
/// UI's rule model (src/features/smart/evaluate.ts) — the backend only stores it.
pub const SMART_PREFIX: &str = "smart:";

pub fn is_smart_rule(rule: &str) -> bool {
    rule.starts_with(SMART_PREFIX)
}

fn check_smart_rule(rule: &str) -> Result<()> {
    let json = rule.strip_prefix(SMART_PREFIX).ok_or_else(|| anyhow!("smart rule must start with `{SMART_PREFIX}`"))?;
    let v: serde_json::Value = serde_json::from_str(json).map_err(|e| anyhow!("smart rule is not valid JSON: {e}"))?;
    if !v.is_object() {
        return Err(anyhow!("smart rule must be a JSON object"));
    }
    Ok(())
}

/// Create a user-defined smart playlist (kind 'auto', no stored items).
pub fn create_smart(conn: &Connection, name: &str, rule: &str) -> Result<Playlist> {
    check_smart_rule(rule)?;
    let mut id = crate::util::short_id();
    while conn.query_row("SELECT 1 FROM playlists WHERE id=?1", [&id], |_| Ok(())).optional()?.is_some() {
        id = crate::util::short_id();
    }
    let pos: i64 = conn.query_row("SELECT COALESCE(MAX(position)+1, 0) FROM playlists", [], |r| r.get(0))?;
    conn.execute(
        "INSERT INTO playlists(id, name, kind, rule, position, created_at) VALUES(?1,?2,'auto',?3,?4,?5)",
        params![id, name, rule, pos, crate::util::now_ms()],
    )?;
    Ok(Playlist { id, name: name.to_string(), kind: PlaylistKind::Auto, rule: Some(rule.to_string()), track_ids: vec![], eq_preset: None })
}

/// Replace the rule of a smart playlist. Built-in auto playlists (`all`, `hires` …) and normal
/// playlists are refused.
pub fn set_rule(conn: &Connection, id: &str, rule: &str) -> Result<()> {
    check_smart_rule(rule)?;
    let cur: Option<(String, Option<String>)> =
        conn.query_row("SELECT kind, rule FROM playlists WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    match cur {
        None => Err(anyhow!("playlist not found: {id}")),
        Some((kind, old)) if kind == "auto" && old.as_deref().is_some_and(is_smart_rule) => {
            conn.execute("UPDATE playlists SET rule=?2 WHERE id=?1", params![id, rule])?;
            Ok(())
        }
        Some(_) => Err(anyhow!("not a smart playlist: {id}")),
    }
}

/// Atomically replace both name and rule of a user-defined smart playlist.
pub fn update_smart(conn: &Connection, id: &str, name: &str, rule: &str) -> Result<()> {
    check_smart_rule(rule)?;
    let cur: Option<(String, Option<String>)> =
        conn.query_row("SELECT kind, rule FROM playlists WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    match cur {
        None => Err(anyhow!("playlist not found: {id}")),
        Some((kind, old)) if kind == "auto" && old.as_deref().is_some_and(is_smart_rule) => {
            conn.execute("UPDATE playlists SET name=?2, rule=?3 WHERE id=?1", params![id, name, rule])?;
            Ok(())
        }
        Some(_) => Err(anyhow!("not a smart playlist: {id}")),
    }
}

/// Copy of a normal or user-defined smart playlist (items or rule, Auto-EQ preset) named `name`, placed right
/// below the original in the sidebar. Built-in auto playlists are refused (the UI saves a snapshot of them instead).
pub fn duplicate(conn: &Connection, id: &str, name: &str) -> Result<Playlist> {
    let src = get(conn, id)?.ok_or_else(|| anyhow!("playlist not found: {id}"))?;
    if src.kind == PlaylistKind::Auto && !src.rule.as_deref().is_some_and(is_smart_rule) {
        return Err(anyhow!("built-in playlists cannot be duplicated: {id}"));
    }
    let pos: i64 = conn.query_row("SELECT position FROM playlists WHERE id=?1", [id], |r| r.get(0))?;
    let mut new_id = crate::util::short_id();
    while conn.query_row("SELECT 1 FROM playlists WHERE id=?1", [&new_id], |_| Ok(())).optional()?.is_some() {
        new_id = crate::util::short_id();
    }
    conn.execute("UPDATE playlists SET position=position+1 WHERE position>?1", [pos])?;
    let kind = if src.kind == PlaylistKind::Auto { "auto" } else { "normal" };
    conn.execute(
        "INSERT INTO playlists(id, name, kind, rule, eq_preset, position, created_at) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![new_id, name, kind, src.rule, src.eq_preset, pos + 1, crate::util::now_ms()],
    )?;
    if src.kind == PlaylistKind::Normal {
        set_tracks(conn, &new_id, &src.track_ids)?;
    }
    Ok(Playlist { id: new_id, name: name.to_string(), ..src })
}

/// «Заморозить»: a user-defined smart playlist becomes a normal one holding `track_ids` (what the UI resolved
/// from its rule) — same id, name, place and Auto-EQ preset. Returns the rule it had (the UI's undo passes it
/// back to `unfreeze`). Built-in and normal playlists are refused.
pub fn freeze(conn: &Connection, id: &str, track_ids: &[TrackId]) -> Result<String> {
    let cur: Option<(String, Option<String>)> =
        conn.query_row("SELECT kind, rule FROM playlists WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    let rule = match cur {
        None => return Err(anyhow!("playlist not found: {id}")),
        Some((kind, Some(rule))) if kind == "auto" && is_smart_rule(&rule) => rule,
        Some(_) => return Err(anyhow!("not a smart playlist: {id}")),
    };
    conn.execute("UPDATE playlists SET kind='normal', rule=NULL WHERE id=?1", [id])?;
    set_tracks(conn, id, track_ids)?;
    Ok(rule)
}

/// Undo of `freeze`: the normal playlist `id` becomes a smart playlist with `rule` again (its items are dropped).
pub fn unfreeze(conn: &Connection, id: &str, rule: &str) -> Result<()> {
    check_smart_rule(rule)?;
    let kind: Option<String> = conn.query_row("SELECT kind FROM playlists WHERE id=?1", [id], |r| r.get(0)).optional()?;
    match kind.as_deref() {
        None => Err(anyhow!("playlist not found: {id}")),
        Some("normal") => {
            conn.execute("DELETE FROM playlist_items WHERE playlist_id=?1", [id])?;
            conn.execute("UPDATE playlists SET kind='auto', rule=?2 WHERE id=?1", params![id, rule])?;
            Ok(())
        }
        Some(_) => Err(anyhow!("already a smart playlist: {id}")),
    }
}

pub fn set_eq_preset(conn: &Connection, id: &str, preset: Option<&str>) -> Result<()> {
    must_exist(conn.execute("UPDATE playlists SET eq_preset=?2 WHERE id=?1", params![id, preset])?, id)
}

/// Largest file `Library::import_m3u` reads as a playlist.
pub const MAX_PLAYLIST_FILE_BYTES: u64 = 64 << 20;

/// Result of importing one playlist file.
#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct M3uImportStats {
    pub entries: usize,
    /// Entries mapped to a track id.
    pub matched: usize,
    /// Entries whose files existed but were not in the DB yet (indexed during import).
    pub indexed: usize,
    pub not_found: Vec<String>,
}

/// Evaluate a built-in auto rule over a snapshot (mirror of `resolvePlaylistIds` in
/// src/store/playlists.ts; used for exporting auto playlists).
pub fn auto_rule_ids(s: &riff_core::LibrarySnapshot, rule: &str) -> Vec<TrackId> {
    use std::collections::HashMap;
    let by_id: HashMap<TrackId, &Track> = s.tracks.iter().map(|t| (t.id, t)).collect();
    let mut albums: Vec<&riff_core::Album> = s.albums.iter().collect();
    albums.sort_by(|a, b| {
        a.artist.to_lowercase().cmp(&b.artist.to_lowercase()).then(a.year.cmp(&b.year)).then(a.title.to_lowercase().cmp(&b.title.to_lowercase()))
    });
    let all: Vec<&Track> = albums.iter().flat_map(|a| a.track_ids.iter()).filter_map(|i| by_id.get(i).copied()).collect();
    let mut v: Vec<&Track> = match rule {
        "all" => all,
        "hires" => all.into_iter().filter(|t| t.codec.starts_with("DSD") || (t.bit_depth.unwrap_or(0) > 16 && t.sample_rate > 88_000)).collect(),
        "recent" => {
            let mut v: Vec<&Track> = all.into_iter().filter(|t| t.added_at > 0).collect();
            v.sort_by_key(|t| std::cmp::Reverse(t.added_at));
            v.truncate(300);
            v
        }
        "most-played" => {
            let mut v: Vec<&Track> = all.into_iter().filter(|t| t.play_count > 0).collect();
            v.sort_by_key(|t| std::cmp::Reverse(t.play_count));
            v.truncate(200);
            v
        }
        "loved" => all.into_iter().filter(|t| t.loved).collect(),
        _ => vec![],
    };
    v.dedup_by_key(|t| t.id);
    v.into_iter().map(|t| t.id).collect()
}

// ------------------------------------------------------------------ M3U

#[derive(Debug, Clone, PartialEq)]
pub struct M3uEntry {
    pub path: PathBuf,
    /// From `#RIFF-CUE:n` — the CUE track inside an image file.
    pub cue_index: Option<i64>,
    pub duration: Option<f64>,
    pub title: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct M3u {
    pub name: Option<String>,
    pub entries: Vec<M3uEntry>,
}

use crate::util::percent_decode;

pub fn decode_playlist_bytes(b: &[u8]) -> String {
    if let Some(rest) = b.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(rest).into_owned();
    }
    // UTF-16 with BOM (Windows tools such as Notepad "Unicode", some players' exports)
    if b.starts_with(&[0xFF, 0xFE]) {
        return encoding_rs::UTF_16LE.decode(b).0.into_owned();
    }
    if b.starts_with(&[0xFE, 0xFF]) {
        return encoding_rs::UTF_16BE.decode(b).0.into_owned();
    }
    match std::str::from_utf8(b) {
        Ok(s) => s.to_string(),
        Err(_) => encoding_rs::WINDOWS_1251.decode(b).0.into_owned(),
    }
}

/// Parse playlist text. `base` = folder of the playlist file (for relative paths).
pub fn parse_m3u(text: &str, base: &Path) -> M3u {
    let mut m = M3u::default();
    let (mut dur, mut title, mut cue): (Option<f64>, Option<String>, Option<i64>) = (None, None, None);
    for raw in text.lines() {
        let line = raw.trim().trim_start_matches('\u{feff}');
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix('#') {
            if let Some(v) = rest.strip_prefix("EXTINF:") {
                let (d, t) = v.split_once(',').unwrap_or((v, ""));
                dur = d.split_whitespace().next().and_then(|x| x.parse::<f64>().ok()).filter(|x| *x >= 0.0);
                title = (!t.trim().is_empty()).then(|| t.trim().to_string());
            } else if let Some(v) = rest.strip_prefix("PLAYLIST:") {
                m.name = Some(v.trim().to_string()).filter(|s| !s.is_empty());
            } else if let Some(v) = rest.strip_prefix("RIFF-CUE:") {
                cue = v.trim().parse().ok();
            }
            continue;
        }
        let mut p = line.to_string();
        if let Some(u) = p.strip_prefix("file:///").or_else(|| p.strip_prefix("file://")) {
            p = percent_decode(u);
        }
        let pb = PathBuf::from(p.replace('/', "\\"));
        let path = crate::util::normalize(&if pb.is_absolute() || p.starts_with("\\\\") { pb } else { base.join(pb) });
        m.entries.push(M3uEntry { path, cue_index: cue.take(), duration: dur.take(), title: title.take() });
    }
    m
}

/// Format tracks as M3U8 text.
pub fn format_m3u8(name: &str, tracks: &[Track], cue_index_of: impl Fn(&Track) -> Option<i64>) -> String {
    let mut s = String::from("#EXTM3U\n");
    s += &format!("#PLAYLIST:{name}\n");
    for t in tracks {
        let who = if t.artist.is_empty() { t.title.clone() } else { format!("{} - {}", t.artist, t.title) };
        s += &format!("#EXTINF:{},{}\n", t.duration.round() as i64, who);
        if let Some(i) = cue_index_of(t) {
            s += &format!("#RIFF-CUE:{i}\n");
        }
        s += &t.path;
        s.push('\n');
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_m3u() {
        let txt = "#EXTM3U\n#PLAYLIST:My List\n#EXTINF:185,Linkin Park - Papercut\nE:\\music\\a.flac\n\nsub/b.mp3\nfile:///C:/x%20y/c.flac\n#RIFF-CUE:3\nE:\\img.flac\n";
        let m = parse_m3u(txt, Path::new("D:\\lists"));
        assert_eq!(m.name.as_deref(), Some("My List"));
        assert_eq!(m.entries.len(), 4);
        assert_eq!(m.entries[0].path, PathBuf::from("E:\\music\\a.flac"));
        assert_eq!(m.entries[0].duration, Some(185.0));
        assert_eq!(m.entries[0].title.as_deref(), Some("Linkin Park - Papercut"));
        assert_eq!(m.entries[1].path, PathBuf::from("D:\\lists\\sub\\b.mp3"));
        assert_eq!(m.entries[1].duration, None);
        assert_eq!(m.entries[2].path, PathBuf::from("C:\\x y\\c.flac"));
        assert_eq!(m.entries[3].cue_index, Some(3));
    }

    #[test]
    fn decodes_playlist_encodings() {
        let s = "#EXTM3U\nМузыка\\a.flac\n";
        let mut le = vec![0xFF, 0xFE];
        le.extend(s.encode_utf16().flat_map(|u| u.to_le_bytes()));
        assert_eq!(decode_playlist_bytes(&le), s);
        let mut be = vec![0xFE, 0xFF];
        be.extend(s.encode_utf16().flat_map(|u| u.to_be_bytes()));
        assert_eq!(decode_playlist_bytes(&be), s);
        let (cp, _, _) = encoding_rs::WINDOWS_1251.encode(s);
        assert_eq!(decode_playlist_bytes(&cp), s);
        let mut bom = vec![0xEF, 0xBB, 0xBF];
        bom.extend_from_slice(s.as_bytes());
        assert_eq!(decode_playlist_bytes(&bom), s);
        // relative entries with forward slashes and `..`
        let m = parse_m3u("../Music/x.flac\n./y.mp3\n", Path::new("D:\\lists\\sub"));
        assert_eq!(m.entries[0].path, PathBuf::from("D:\\lists\\Music\\x.flac"));
        assert_eq!(m.entries[1].path, PathBuf::from("D:\\lists\\sub\\y.mp3"));
    }
}
