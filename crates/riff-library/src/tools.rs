//! `Library` methods of the library tools: listening history + stats (`history.rs`), duplicate
//! finder (`dupes.rs`), missing-files cleanup, user-defined smart playlists (`playlists.rs`).
//! Kept in their own `impl` block so `lib.rs` stays the core scan/snapshot/playlist facade.

use crate::{dupes, history, playlists, store, Library};
use anyhow::{anyhow, Result};
use parking_lot::Mutex;
use riff_core::{DuplicateGroup, HistoryStats, Playlist, StatsRange, Track, TrackId};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

/// Cached stats live this long even when nothing changed (the windows move with the clock).
const STATS_TTL_MS: i64 = 5 * 60_000;

struct CachedStats {
    gen: u64,
    history_ver: u64,
    at: i64,
    stats: Arc<HistoryStats>,
}

/// State of the tools inside `Library` (stats cache + history version).
#[derive(Default)]
pub struct ToolsState {
    /// Bumped whenever a `plays` row is added or the history is cleared.
    history_ver: AtomicU64,
    stats: Mutex<HashMap<StatsRange, CachedStats>>,
}

impl Library {
    // ------------------------------------------------------------ listening history

    /// Append one history row (the caller applied the scrobble rule, see `history::counts_as_play`).
    pub fn add_play(&self, track_id: TrackId, started_at: i64, seconds_listened: f64, completed: bool) -> Result<()> {
        history::add_play(&self.writer(), track_id, started_at, seconds_listened, completed)?;
        self.tools.history_ver.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    /// «Очистить историю»: delete every history row. Play counts / last played are not touched.
    pub fn clear_history(&self) -> Result<usize> {
        let n = history::clear(&self.writer())?;
        self.tools.history_ver.fetch_add(1, Ordering::SeqCst);
        self.tools.stats.lock().clear();
        Ok(n)
    }

    pub fn history_count(&self) -> Result<u64> {
        history::count(&self.reader())
    }

    /// Stats page data for `range`, cached until the history or the library changes (or 5 min pass).
    pub fn history_stats(&self, range: StatsRange) -> Result<Arc<HistoryStats>> {
        let now = crate::util::now_ms();
        let (gen, ver) = (self.generation(), self.tools.history_ver.load(Ordering::SeqCst));
        if let Some(c) = self.tools.stats.lock().get(&range) {
            if c.gen == gen && c.history_ver == ver && (now - c.at).abs() < STATS_TTL_MS {
                return Ok(c.stats.clone());
            }
        }
        let (snap, index) = self.cache()?;
        let stats = Arc::new(history::stats(&self.reader(), &snap, &index, range, now)?);
        self.tools.stats.lock().insert(range, CachedStats { gen, history_ver: ver, at: now, stats: stats.clone() });
        Ok(stats)
    }

    // ------------------------------------------------------------ duplicates & missing files

    /// Groups of tracks that are the same recording (see `dupes.rs`). Read-only.
    pub fn find_duplicates(&self, same_album: bool) -> Result<Vec<DuplicateGroup>> {
        let snap = self.snapshot()?;
        let sizes: HashMap<TrackId, u64> = {
            let conn = self.reader();
            let mut st = conn.prepare("SELECT id, CASE WHEN cue_index <> 0 THEN 0 ELSE file_size END FROM tracks WHERE missing=0")?;
            let v = st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?.max(0) as u64)))?.collect::<rusqlite::Result<_>>()?;
            v
        };
        Ok(dupes::find(&snap, &sizes, same_album))
    }

    /// «Убрать из библиотеки»: forget tracks whose files are gone (database rows only — also their
    /// playlist entries; history time is kept). Ids that are not marked missing, or whose file
    /// exists again, are skipped. Returns the number of removed tracks.
    pub fn remove_missing_tracks(&self, ids: &[TrackId]) -> Result<usize> {
        // which of them are marked missing, and is the file really gone? (file system first, the
        // write transaction afterwards)
        let mut gone: Vec<TrackId> = Vec::new();
        {
            let conn = self.reader();
            let mut st = conn.prepare_cached("SELECT path FROM tracks WHERE id=?1 AND missing=1")?;
            let mut paths: Vec<(TrackId, String)> = Vec::new();
            for id in ids {
                if let Some(p) = rusqlite::OptionalExtension::optional(st.query_row([id], |r| r.get::<_, String>(0)))? {
                    paths.push((*id, p));
                }
            }
            drop(st);
            drop(conn);
            gone.extend(paths.into_iter().filter(|(_, p)| !Path::new(p).exists()).map(|(id, _)| id));
        }
        {
            // the user asked for exactly this: the one deliberate delete of rows that carry
            // playlist entries / stats (still only rows that are marked missing)
            let mut conn = self.writer();
            let tx = conn.transaction()?;
            let mut still: Vec<TrackId> = Vec::new();
            {
                let mut st = tx.prepare_cached("SELECT 1 FROM tracks WHERE id=?1 AND missing=1")?;
                for id in &gone {
                    if st.exists([id])? {
                        still.push(*id);
                    }
                }
            }
            store::delete_tracks(&tx, &still)?;
            tx.commit()?;
            gone = still;
        }
        if !gone.is_empty() {
            self.invalidate();
            *self.auto_eq.write() = None;
        }
        Ok(gone.len())
    }

    // ------------------------------------------------------------ smart playlists

    /// New user-defined smart playlist. `rule` = `smart:<json>` (model: src/features/smart/evaluate.ts).
    pub fn create_smart_playlist(&self, name: &str, rule: &str) -> Result<Playlist> {
        playlists::create_smart(&self.writer(), name, rule)
    }

    /// Replace the rule of a smart playlist (built-in auto playlists are refused).
    pub fn set_playlist_rule(&self, id: &str, rule: &str) -> Result<()> {
        playlists::set_rule(&self.writer(), id, rule)
    }

    /// Atomically replace the name and rule of a user smart playlist.
    pub fn update_smart_playlist(&self, id: &str, name: &str, rule: &str) -> Result<()> {
        playlists::update_smart(&self.writer(), id, name, rule)
    }

    /// Copy of a normal / smart playlist right below it (built-in auto playlists are refused).
    pub fn duplicate_playlist(&self, id: &str, name: &str) -> Result<Playlist> {
        let mut w = self.writer();
        let tx = w.transaction()?;
        let p = playlists::duplicate(&tx, id, name)?;
        tx.commit()?;
        Ok(p)
    }

    /// A smart playlist becomes a normal one with `track_ids`; returns its old rule (for `unfreeze_playlist`).
    pub fn freeze_playlist(&self, id: &str, track_ids: &[TrackId]) -> Result<String> {
        let mut w = self.writer();
        let tx = w.transaction()?;
        let rule = playlists::freeze(&tx, id, track_ids)?;
        tx.commit()?;
        Ok(rule)
    }

    /// Undo of `freeze_playlist`.
    pub fn unfreeze_playlist(&self, id: &str, rule: &str) -> Result<()> {
        let mut w = self.writer();
        let tx = w.transaction()?;
        playlists::unfreeze(&tx, id, rule)?;
        tx.commit()?;
        Ok(())
    }

    /// Write `track_ids` (in this order) as the `.m3u8` of playlist `id`. Used for smart playlists:
    /// their rule is evaluated only in the UI, which passes what it shows. Unknown ids are skipped.
    pub fn export_playlist_ids(&self, id: &str, path: &Path, track_ids: &[TrackId]) -> Result<()> {
        let pl = playlists::get(&self.reader(), id)?.ok_or_else(|| anyhow!("playlist not found: {id}"))?;
        let (snap, idx) = self.cache()?;
        let tracks: Vec<Track> = track_ids.iter().filter_map(|i| idx.get(i).map(|x| snap.tracks[*x].clone())).collect();
        self.write_m3u8(&pl.name, &tracks, path)
    }

    pub(crate) fn write_m3u8(&self, name: &str, tracks: &[Track], path: &Path) -> Result<()> {
        let cue_idx: HashMap<TrackId, i64> = {
            let conn = self.reader();
            let mut st = conn.prepare("SELECT id, cue_index FROM tracks WHERE cue_index>0")?;
            let v = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
            v
        };
        let text = playlists::format_m3u8(name, tracks, |t| cue_idx.get(&t.id).copied());
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(text.as_bytes());
        // The one write of this crate whose target the caller picks. It may go anywhere except
        // into the music library (a user error, reported — not an internal bug), and never over a
        // music / image / cue file. Temp file + rename: a failed export leaves no torn file.
        crate::fsguard::check(path).map_err(|_| {
            anyhow!("playlist export refused: {} is inside the music library folder (Riff never writes there)", path.display())
        })?;
        if crate::util::is_audio(path) || crate::util::is_image(path) || crate::util::is_cue(path) {
            return Err(anyhow!("playlist export refused: {} is not a playlist file name", path.display()));
        }
        crate::fsguard::write_via_temp(path, &bytes, true).map_err(|e| anyhow!("{}: {e}", path.display()))?;
        Ok(())
    }
}

#[cfg(test)]
#[path = "tools_tests.rs"]
mod tests;
