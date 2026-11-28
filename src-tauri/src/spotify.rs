//! Spotify commands — 1:1 with `src/api/spotify.ts` (TS `spotifyFoo` ↔ Rust `spotify_foo`) — and
//! the `spotify:changed` event. Logic lives in `crates/riff-spotify`; everything here is a thin
//! blocking wrapper (network calls run off the main thread).
//!
//! Spotify mode is OFF by default (`settings.spotifyEnabled`) and the backend follows the UI:
//! [`init`] only creates an inert instance (no runtime, no tokens read, no network). The UI calls
//! `spotify_set_enabled(true)` at boot when the setting is on, and on every toggle. Until then
//! every other command answers «Spotify отключён».

use std::sync::Arc;

use riff_core::{Track, TrackId};
use riff_spotify::{SpAlbum, SpList, SpPlaylist, SpSearch, SpStatus, Spotify};
use tauri::{AppHandle, Emitter};

type R<T> = Result<T, String>;

/// Create the (inert) instance, register the `spotify:` decoder scheme and forward change events.
/// Must run before the Player restores a session that may contain Spotify tracks. Does NOT start
/// anything: no session prewarm, no token read, no network — see the module docs.
pub fn init(app: &AppHandle) {
    let sp = Spotify::init(&riff_core::paths::data_dir());
    let app = app.clone();
    sp.set_listener(move |e| {
        let _ = app.emit("spotify:changed", &e);
    });
}

/// App exit: persist pending Spotify state (id map, play counts) — a no-op if it was never used.
pub fn shutdown() {
    if let Some(sp) = riff_spotify::get() {
        sp.shutdown();
    }
}

fn sp() -> R<Arc<Spotify>> {
    riff_spotify::get().cloned().ok_or_else(|| riff_core::i18n::tr("spotify.unavailable", "Spotify is unavailable"))
}

async fn blocking<T: Send + 'static>(f: impl FnOnce(Arc<Spotify>) -> anyhow::Result<T> + Send + 'static) -> R<T> {
    let s = sp()?;
    if !s.is_enabled() {
        return Err(riff_spotify::SpError::Disabled.to_string()); // «Spotify отключён»
    }
    tauri::async_runtime::spawn_blocking(move || f(s).map_err(|e| format!("{e:#}"))).await.map_err(|e| e.to_string())?
}

/// The UI's «Spotify» switch (`settings.spotifyEnabled`), reported at boot and on every toggle.
/// On: the stored login is read and the streaming session connects in the background (only for a
/// confirmed Premium account, see riff-spotify). Off: the session is dropped, nothing else runs.
#[tauri::command]
pub async fn spotify_set_enabled(on: bool) -> R<()> {
    let s = sp()?;
    tauri::async_runtime::spawn_blocking(move || {
        s.set_enabled(on).map_err(|e| format!("{e:#}"))?;
        // test mode: a test instance never opens a streaming session on its own
        if on && !crate::testmode::enabled() {
            s.prewarm();
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn spotify_status() -> R<SpStatus> {
    blocking(|s| Ok(s.status())).await
}

/// Opens the system browser; resolves when the user comes back (or cancels / 5 min timeout).
#[tauri::command]
pub async fn spotify_login(own_client: bool) -> R<SpStatus> {
    if crate::testmode::enabled() {
        return Err("Spotify login is disabled in a test instance (it opens the system browser)".into());
    }
    blocking(move |s| s.login(own_client)).await
}

#[tauri::command]
pub async fn spotify_cancel_login() -> R<()> {
    blocking(|s| {
        s.cancel_login();
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn spotify_logout() -> R<()> {
    blocking(|s| {
        s.logout();
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn spotify_set_client_id(client_id: Option<String>) -> R<()> {
    blocking(move |s| s.set_client_id(client_id)).await
}

#[tauri::command]
pub async fn spotify_set_bitrate(kbps: u32) -> R<()> {
    blocking(move |s| s.set_bitrate(kbps)).await
}

#[tauri::command]
pub async fn spotify_playlists(force: bool) -> R<Vec<SpPlaylist>> {
    blocking(move |s| s.playlists(force)).await
}

/// `key`: "saved" | "playlist:<id>" | "album:<id>" | "artist:<id>".
#[tauri::command]
pub async fn spotify_list(key: String, force: bool) -> R<SpList> {
    blocking(move |s| s.list(&key, force)).await
}

#[tauri::command]
pub async fn spotify_playlist_tracks(id: String, force: bool) -> R<SpList> {
    blocking(move |s| s.list(&format!("playlist:{id}"), force)).await
}

#[tauri::command]
pub async fn spotify_saved_tracks(force: bool) -> R<SpList> {
    blocking(move |s| s.list("saved", force)).await
}

#[tauri::command]
pub async fn spotify_saved_albums(force: bool) -> R<Vec<SpAlbum>> {
    blocking(move |s| s.saved_albums(force)).await
}

#[tauri::command]
pub async fn spotify_search(query: String) -> R<SpSearch> {
    blocking(move |s| s.search(&query)).await
}

#[tauri::command]
pub async fn spotify_tracks(ids: Vec<TrackId>) -> R<Vec<Track>> {
    blocking(move |s| Ok(s.tracks(&ids))).await
}

/// Every Spotify track seen so far (the UI merges them so restored queues/sessions render).
#[tauri::command]
pub async fn spotify_known_tracks() -> R<Vec<Track>> {
    blocking(|s| Ok(s.known_tracks())).await
}
