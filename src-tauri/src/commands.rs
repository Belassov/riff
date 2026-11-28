//! Tauri commands — 1:1 with `src/api/tauri.ts` (TS `fooBar` ↔ Rust `foo_bar`). Keep them thin:
//! real logic lives in riff-engine / riff-library. Mutations emit the matching change event.

use std::path::PathBuf;
use std::sync::Arc;

use riff_core::*;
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

// ---------------- library ----------------
// Everything that touches the DB runs on the blocking pool: a sync `#[tauri::command]` runs on the
// main (UI) thread, and a DB write can wait for a scan transaction.

/// Pre-serialized JSON (cached per library version) → no re-serialization per call.
#[tauri::command]
pub async fn get_library(st: S<'_>) -> R<tauri::ipc::Response> {
    let s = st.inner().clone();
    let r = blocking(move || s.snapshot_json().map(|j| tauri::ipc::Response::new(String::clone(&j))).map_err(e)).await;
    static FIRST: std::sync::Once = std::sync::Once::new();
    FIRST.call_once(|| log::info!("startup: first get_library served"));
    r
}

#[tauri::command]
pub async fn set_library_roots(st: S<'_>, roots: Vec<String>) -> R<()> {
    let s = st.inner().clone();
    blocking(move || {
        s.lib.set_roots(&roots).map_err(e)?;
        s.restart_watcher();
        s.emit_library(); // roots are part of the snapshot
        s.spawn_rescan(false);
        Ok(())
    })
    .await
}

#[tauri::command]
pub fn rescan(st: S<'_>, full: bool) {
    st.spawn_rescan(full);
}

#[tauri::command]
pub async fn import_paths(st: S<'_>, paths: Vec<String>) -> R<Vec<TrackId>> {
    let s = st.inner().clone();
    blocking(move || {
        let ids = s.lib.import_paths(&paths.iter().map(PathBuf::from).collect::<Vec<_>>()).map_err(e)?;
        s.emit_library();
        Ok(ids)
    })
    .await
}

#[tauri::command]
pub async fn get_track_details(st: S<'_>, id: TrackId) -> R<TrackDetails> {
    let lib = st.lib.clone();
    blocking(move || lib.track_details(id).map_err(e)).await
}

#[tauri::command]
pub async fn set_loved(st: S<'_>, id: TrackId, loved: bool) -> R<()> {
    let s = st.inner().clone();
    blocking(move || {
        s.lib.set_loved(id, loved).map_err(e)?;
        s.emit_patch(&[id]);
        Ok(())
    })
    .await
}

/// Stylized custom covers on/off. Cover keys change with the source, so the UI re-fetches the
/// library and every <img> URL changes (thumbnails are served `immutable`).
#[tauri::command]
pub async fn set_custom_covers(st: S<'_>, on: bool) -> R<()> {
    let s = st.inner().clone();
    blocking(move || {
        let cur = s.lib.get_setting("custom_covers").map_err(e)?.map(|v| v != "0" && v != "false").unwrap_or(true);
        if cur != on {
            s.lib.set_setting("custom_covers", Some(if on { "1" } else { "0" })).map_err(e)?;
            s.emit_library();
        }
        Ok(())
    })
    .await
}

/// Seekbar peaks: DB cache first, otherwise decode (fast, off the main thread) and cache.
#[tauri::command]
pub async fn get_waveform(st: S<'_>, id: TrackId) -> R<Vec<f32>> {
    if id < 0 {
        // Spotify: peaks would need a second full download of the stream → flat bar seekbar.
        return Ok(vec![0.35; 512]);
    }
    let lib = st.lib.clone();
    blocking(move || {
        if let Some(p) = lib.get_waveform(id).map_err(e)? {
            return Ok(p);
        }
        let src = lib.resolve_source(id).map_err(e)?.ok_or("track not found")?;
        let peaks = riff_engine::compute_peaks(&src.path, src.cue_start.unwrap_or(0.0), src.cue_end, 1024).map_err(e)?;
        let _ = lib.put_waveform(id, &peaks);
        Ok(peaks)
    })
    .await
}

/// Start the background loudness pass now; `full` forgets computed values first.
#[tauri::command]
pub async fn analyze_loudness(st: S<'_>, full: bool) -> R<()> {
    let s = st.inner().clone();
    blocking(move || {
        if full {
            s.lib.reset_loudness().map_err(e)?;
        }
        s.kick_analyzer();
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn get_analyze_progress(st: S<'_>) -> R<AnalyzeProgress> {
    let s = st.inner().clone();
    blocking(move || {
        let p = s.analyzer.progress.lock().clone();
        Ok(if p.running { p } else { s.analyze_status(false, AnalyzePhase::Idle, None) })
    })
    .await
}

// ---------------- auto-EQ (per-album tonal balance) ----------------

/// Album curve (100 %), effective curve at the current strength, explanation, override.
#[tauri::command]
pub async fn get_album_auto_eq(st: S<'_>, album_id: AlbumId) -> R<AlbumAutoEq> {
    let s = st.inner().clone();
    blocking(move || {
        let strength = s.auto_eq.read().strength;
        s.lib.album_auto_eq(album_id, strength).map_err(e)
    })
    .await
}

/// `null` = back to the automatic curve; `{kind:'off'}` = no Auto-EQ; `{kind:'curve',…}` = own curve.
/// Applies from the next track on (the playing track keeps its resolved curve).
#[tauri::command]
pub async fn set_album_auto_eq_override(st: S<'_>, album_id: AlbumId, value: Option<AutoEqOverride>) -> R<()> {
    let s = st.inner().clone();
    blocking(move || s.lib.set_album_auto_eq_override(album_id, value.as_ref()).map_err(e)).await
}

#[tauri::command]
pub async fn set_track_auto_eq_override(st: S<'_>, track_id: TrackId, value: Option<AutoEqOverride>) -> R<()> {
    let s = st.inner().clone();
    blocking(move || s.lib.set_track_auto_eq_override(track_id, value.as_ref()).map_err(e)).await
}

#[tauri::command]
pub async fn set_auto_eq_settings(st: S<'_>, settings: AutoEqSettings) -> R<()> {
    let s = st.inner().clone();
    blocking(move || s.set_auto_eq_settings(settings).map_err(e)).await
}

/// Rebuild the album curves from the stored spectra now; `full` = forget the spectra and measure
/// every file again (background pass).
#[tauri::command]
pub async fn recompute_auto_eq(st: S<'_>, full: bool) -> R<()> {
    let s = st.inner().clone();
    blocking(move || {
        if full {
            s.lib.reset_spectra().map_err(e)?;
        } else {
            s.recompute_curves();
            let p = s.analyzer.progress.lock().clone();
            let p = if p.running { p } else { s.analyze_status(false, AnalyzePhase::Idle, None) };
            let _ = tauri::Emitter::emit(&s.app, "library:analyze", &p);
        }
        s.kick_analyzer();
        Ok(())
    })
    .await
}

// ---------------- playlists ----------------

#[tauri::command]
pub async fn get_playlists(st: S<'_>) -> R<Vec<Playlist>> {
    let lib = st.lib.clone();
    blocking(move || lib.playlists().map_err(e)).await
}

#[tauri::command]
pub async fn create_playlist(st: S<'_>, name: String, track_ids: Vec<TrackId>) -> R<Playlist> {
    let s = st.inner().clone();
    blocking(move || {
        let p = s.lib.create_playlist(&name, &track_ids).map_err(e)?;
        s.emit_playlists();
        Ok(p)
    })
    .await
}

#[tauri::command]
pub async fn rename_playlist(st: S<'_>, id: String, name: String) -> R<()> {
    let s = st.inner().clone();
    blocking(move || {
        s.lib.rename_playlist(&id, &name).map_err(e)?;
        s.emit_playlists();
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn delete_playlist(st: S<'_>, id: String) -> R<()> {
    let s = st.inner().clone();
    blocking(move || {
        s.lib.delete_playlist(&id).map_err(e)?;
        s.emit_playlists();
        Ok(())
    })
    .await
}

/// No event here: the UI already applied the change optimistically (undo stack).
#[tauri::command]
pub async fn set_playlist_tracks(st: S<'_>, id: String, track_ids: Vec<TrackId>) -> R<()> {
    let lib = st.lib.clone();
    blocking(move || lib.set_playlist_tracks(&id, &track_ids).map_err(e)).await
}

#[tauri::command]
pub async fn set_playlist_order(st: S<'_>, ids: Vec<String>) -> R<()> {
    let s = st.inner().clone();
    blocking(move || {
        s.lib.set_playlist_order(&ids).map_err(e)?;
        s.emit_playlists();
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn set_playlist_eq_preset(st: S<'_>, id: String, preset: Option<String>) -> R<()> {
    let s = st.inner().clone();
    blocking(move || {
        s.lib.set_playlist_eq_preset(&id, preset.as_deref()).map_err(e)?;
        s.emit_playlists();
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn import_playlist_files(st: S<'_>, paths: Vec<String>) -> R<Vec<Playlist>> {
    let s = st.inner().clone();
    blocking(move || {
        let r = s.lib.import_playlist_files(&paths.iter().map(PathBuf::from).collect::<Vec<_>>()).map_err(e)?;
        s.emit_library();
        s.emit_playlists();
        Ok(r)
    })
    .await
}

#[tauri::command]
pub async fn export_playlist(st: S<'_>, id: String, path: String) -> R<()> {
    let lib = st.lib.clone();
    blocking(move || lib.export_playlist(&id, std::path::Path::new(&path)).map_err(e)).await
}

// ---------------- player ----------------

#[tauri::command]
pub fn get_player_state(st: S<'_>) -> PlayerState {
    st.player.state()
}
#[tauri::command]
pub fn play_context(st: S<'_>, ctx: PlayContext) {
    st.player.play_context(ctx)
}
#[tauri::command]
pub fn toggle_play(st: S<'_>) {
    st.player.toggle_play()
}
#[tauri::command]
pub fn play(st: S<'_>) {
    st.player.play()
}
#[tauri::command]
pub fn pause(st: S<'_>) {
    st.player.pause()
}
#[tauri::command]
pub fn stop(st: S<'_>) {
    st.player.stop()
}
#[tauri::command]
pub fn next(st: S<'_>) {
    st.player.next()
}
#[tauri::command]
pub fn prev(st: S<'_>) {
    st.player.prev()
}
#[tauri::command]
pub fn seek(st: S<'_>, seconds: f64) {
    st.player.seek(seconds)
}
#[tauri::command]
pub fn set_volume(st: S<'_>, volume: f32) {
    st.player.set_volume(volume)
}
#[tauri::command]
pub fn set_muted(st: S<'_>, muted: bool) {
    st.player.set_muted(muted)
}
#[tauri::command]
pub fn set_shuffle(st: S<'_>, on: bool) {
    st.player.set_shuffle(on)
}
#[tauri::command]
pub fn set_repeat(st: S<'_>, mode: RepeatMode) {
    st.player.set_repeat(mode)
}
#[tauri::command]
pub fn set_stop_after_current(st: S<'_>, on: bool) {
    st.player.set_stop_after_current(on)
}
#[tauri::command]
pub fn set_queue(st: S<'_>, track_ids: Vec<TrackId>) {
    st.player.set_queue(track_ids)
}
#[tauri::command]
pub fn play_next(st: S<'_>, track_ids: Vec<TrackId>) {
    st.player.play_next(track_ids)
}
#[tauri::command]
pub fn enqueue(st: S<'_>, track_ids: Vec<TrackId>) {
    st.player.enqueue(track_ids)
}

// ---------------- audio ----------------

#[tauri::command]
pub fn get_eq(st: S<'_>) -> EqState {
    st.player.eq()
}
#[tauri::command]
pub fn set_eq(st: S<'_>, eq: EqState) {
    st.player.set_eq(eq);
    st.dirty.store(true, std::sync::atomic::Ordering::Relaxed);
}
#[tauri::command]
pub fn get_audio_settings(st: S<'_>) -> AudioSettings {
    st.player.audio_settings()
}
#[tauri::command]
pub fn set_audio_settings(st: S<'_>, settings: AudioSettings) {
    st.player.set_audio_settings(settings);
    st.save_session();
}
#[tauri::command]
pub async fn list_output_devices(st: S<'_>) -> R<Vec<OutputDevice>> {
    let p = st.player.clone();
    blocking(move || Ok(p.list_output_devices())).await
}
#[tauri::command]
pub fn set_viz_enabled(st: S<'_>, on: bool) {
    st.player.set_viz_enabled(on)
}
