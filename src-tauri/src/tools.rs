//! Commands of the library tools (mirror of the «library tools» block in src/api/tauri.ts):
//! duplicate finder, missing-files cleanup, user-defined smart playlists.
//! History / stats commands live next to the listened-time tracker in history.rs.
//! Nothing here ever touches the audio files: removal = database rows + playlist membership only.

use std::sync::Arc;

use riff_core::{DuplicateGroup, Playlist, TrackId};
use tauri::State;

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

fn e<E: std::fmt::Display>(err: E) -> String {
    format!("{err:#}")
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> R<T> + Send + 'static) -> R<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(e)?
}

/// Groups of tracks that are the same recording, best copy first (riff-library `dupes.rs`).
#[tauri::command]
pub async fn find_duplicates(st: S<'_>, same_album: bool) -> R<Vec<DuplicateGroup>> {
    let lib = st.lib.clone();
    blocking(move || lib.find_duplicates(same_album).map_err(e)).await
}

/// «Убрать из библиотеки» for missing files: forgets the rows (and their playlist entries).
/// Returns how many were removed (tracks whose file is back are skipped).
#[tauri::command]
pub async fn remove_missing_tracks(st: S<'_>, ids: Vec<TrackId>) -> R<usize> {
    let s = st.inner().clone();
    blocking(move || {
        let n = s.lib.remove_missing_tracks(&ids).map_err(e)?;
        if n > 0 {
            log::info!("removed {n} missing tracks from the library");
            s.emit_library();
            s.emit_playlists();
        }
        Ok(n)
    })
    .await
}

/// New smart playlist; `rule` = `smart:<json>` (evaluated by the UI, stored as is).
#[tauri::command]
pub async fn create_smart_playlist(st: S<'_>, name: String, rule: String) -> R<Playlist> {
    let s = st.inner().clone();
    blocking(move || {
        let p = s.lib.create_smart_playlist(&name, &rule).map_err(e)?;
        s.emit_playlists();
        Ok(p)
    })
    .await
}

#[tauri::command]
pub async fn set_playlist_rule(st: S<'_>, id: String, rule: String) -> R<()> {
    let s = st.inner().clone();
    blocking(move || {
        s.lib.set_playlist_rule(&id, &rule).map_err(e)?;
        s.emit_playlists();
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn update_smart_playlist(st: S<'_>, id: String, name: String, rule: String) -> R<()> {
    let s = st.inner().clone();
    blocking(move || {
        s.lib.update_smart_playlist(&id, &name, &rule).map_err(e)?;
        s.emit_playlists();
        Ok(())
    })
    .await
}

/// «Дублировать»: a copy of a normal / smart playlist right below it (name chosen by the UI, in its language).
#[tauri::command]
pub async fn duplicate_playlist(st: S<'_>, id: String, name: String) -> R<Playlist> {
    let s = st.inner().clone();
    blocking(move || {
        let p = s.lib.duplicate_playlist(&id, &name).map_err(e)?;
        s.emit_playlists();
        Ok(p)
    })
    .await
}

/// «Сделать обычным плейлистом»: the smart playlist keeps `track_ids` (resolved by the UI) and loses its rule.
/// Returns the old rule (the UI's undo hands it to `unfreeze_playlist`).
#[tauri::command]
pub async fn freeze_playlist(st: S<'_>, id: String, track_ids: Vec<TrackId>) -> R<String> {
    let s = st.inner().clone();
    blocking(move || {
        let rule = s.lib.freeze_playlist(&id, &track_ids).map_err(e)?;
        s.emit_playlists();
        Ok(rule)
    })
    .await
}

#[tauri::command]
pub async fn unfreeze_playlist(st: S<'_>, id: String, rule: String) -> R<()> {
    let s = st.inner().clone();
    blocking(move || {
        s.lib.unfreeze_playlist(&id, &rule).map_err(e)?;
        s.emit_playlists();
        Ok(())
    })
    .await
}
