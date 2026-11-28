//! Listening features glue: similar tracks (radio), auto-continue, smart-shuffle hints.
//!
//! - `similar_tracks` command → `riff_library::similar` (the UI builds «Радио по треку» from it).
//! - Auto-continue («Автопродолжение похожими», `AudioSettings::auto_continue`): the engine fires
//!   `PlayerEvent::ContextEnding` when the context runs out; `on_context_ending` appends ~20 tracks
//!   similar to the last few played ones (`Player::extend_context`) and marks the context name
//!   with «→ радио». The engine never asks while stop-after-current / repeat are in the way.
//! - Smart shuffle / album shuffle: `shuffle_hints` turns library metadata (artist, album, track
//!   number, last played) into the engine's generic `ShuffleHint`s.

use std::collections::VecDeque;
use std::sync::Arc;

use parking_lot::Mutex;
use riff_core::TrackId;
use riff_engine::ShuffleHint;
use riff_library::Library;
use tauri::State;

use crate::state::AppState;

/// How many tracks an auto-continue step appends.
const CONTINUE_TRACKS: usize = 20;
/// How many of the last played tracks seed it.
const CONTINUE_SEEDS: usize = 5;
/// Suffix of a context that was continued with similar tracks, in the UI language.
pub fn radio_mark() -> String {
    riff_core::i18n::tr("listening.radioMark", "→ radio")
}

/// Marks a saved context name may already carry: the Russian one versions before the i18n wrote
/// (session.json keeps the name) and the English default — besides the current `radio_mark()`.
const KNOWN_RADIO_MARKS: [&str; 2] = ["→ радио", "→ radio"]; // i18n-ok: detection of names saved by older versions

/// Last played library tracks, oldest first (process-wide: there is one player).
static RECENT: Mutex<VecDeque<TrackId>> = Mutex::new(VecDeque::new());

/// A library track became audible (called from the engine's `TrackStarted`).
pub fn note_played(id: TrackId) {
    if id <= 0 {
        return; // Spotify / external
    }
    let mut r = RECENT.lock();
    r.retain(|x| *x != id);
    r.push_back(id);
    while r.len() > 16 {
        r.pop_front();
    }
}

fn recent_seeds(current: Option<TrackId>) -> Vec<TrackId> {
    let r = RECENT.lock();
    let mut seeds: Vec<TrackId> = r.iter().rev().take(CONTINUE_SEEDS).rev().copied().collect();
    // restored session: nothing was "played" in this run yet → the current track
    if let Some(c) = current.filter(|c| *c > 0 && !seeds.contains(c)) {
        seeds.push(c);
    }
    seeds
}

/// «Плейлист → радио» (idempotent).
pub fn radio_name(name: &str) -> String {
    let mark = radio_mark();
    let t = name.trim_end();
    if t.ends_with(mark.as_str()) || KNOWN_RADIO_MARKS.iter().any(|m| t.ends_with(m)) {
        name.to_string()
    } else {
        format!("{t} {mark}")
    }
}

impl AppState {
    /// Engine thread → keep it short: the similarity query runs on its own thread.
    pub fn on_context_ending(self: &Arc<Self>, token: u64) {
        let me = self.clone();
        let spawned = std::thread::Builder::new().name("riff-auto-continue".into()).spawn(move || {
            let st = me.player.state();
            let Some(ctx) = st.context else { return };
            if !me.player.audio_settings().auto_continue {
                return;
            }
            let seeds = recent_seeds(st.track_id);
            if seeds.is_empty() {
                return; // only non-library tracks (Spotify) were played
            }
            let mut exclude = ctx.track_ids.clone();
            exclude.extend(&st.queue);
            match me.lib.similar_tracks(&seeds, CONTINUE_TRACKS, &exclude) {
                Ok(ids) if !ids.is_empty() => {
                    log::info!("auto-continue: +{} similar tracks after «{}»", ids.len(), ctx.source_name);
                    me.player.extend_context(token, ids, Some(radio_name(&ctx.source_name)));
                }
                Ok(_) => log::info!("auto-continue: nothing similar left for «{}»", ctx.source_name),
                Err(e) => log::warn!("auto-continue: {e:#}"),
            }
        });
        if let Err(e) = spawned {
            log::warn!("auto-continue thread: {e}");
        }
    }
}

/// Engine hints for the non-random shuffle modes (in-memory; called on the engine thread).
pub fn shuffle_hints(lib: &Library, ids: &[TrackId]) -> Option<Vec<ShuffleHint>> {
    let info = lib.shuffle_info(ids).ok()?;
    Some(info.into_iter().map(|i| ShuffleHint { artist: i.artist, album: i.album, album_pos: i.album_pos, weight: i.weight }).collect())
}

type S<'a> = State<'a, Arc<AppState>>;

/// Up to `n` library tracks that sound like `seed_ids` (oldest → newest), never the seeds or `exclude`.
#[tauri::command]
pub async fn similar_tracks(st: S<'_>, seed_ids: Vec<TrackId>, n: usize, exclude: Vec<TrackId>) -> Result<Vec<TrackId>, String> {
    let lib = st.lib.clone();
    tauri::async_runtime::spawn_blocking(move || lib.similar_tracks(&seed_ids, n.min(500), &exclude).map_err(|e| format!("{e:#}")))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn radio_name_marks_once() {
        // no UI language in tests: the English mark
        assert_eq!(radio_name("Nu-Metal"), "Nu-Metal → radio");
        assert_eq!(radio_name("Nu-Metal → radio"), "Nu-Metal → radio");
        assert_eq!(radio_name("Радио: Papercut "), "Радио: Papercut → radio");
        // a name saved by an older (Russian-only) version is not marked twice
        assert_eq!(radio_name("Nu-Metal → радио"), "Nu-Metal → радио");
    }

    #[test]
    fn recent_seeds_are_the_last_five_oldest_first() {
        RECENT.lock().clear();
        assert_eq!(recent_seeds(Some(7)), vec![7], "nothing played yet → the current track");
        assert!(recent_seeds(Some(-3)).is_empty(), "Spotify track: no seed");
        for id in [1, 2, 3, -5, 4, 5, 6, 2] {
            note_played(id);
        }
        assert_eq!(recent_seeds(Some(2)), vec![3, 4, 5, 6, 2], "replayed track moves to the end; negative ids ignored");
        assert_eq!(recent_seeds(Some(9)), vec![3, 4, 5, 6, 2, 9]);
        RECENT.lock().clear();
    }
}
