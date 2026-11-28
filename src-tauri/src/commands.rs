//! Tauri commands — 1:1 with `src/api/tauri.ts` (TS `fooBar` ↔ Rust `foo_bar`). Keep them thin:
//! real logic lives in riff-engine / riff-library. Mutations emit the matching change event.

use std::path::PathBuf;
use std::sync::Arc;

use riff_core::*;
use tauri::State;

use crate::state::{AppState, SnapRef};

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

fn e<E: std::fmt::Display>(err: E) -> String {
    format!("{err:#}")
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> R<T> + Send + 'static) -> R<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(e)?
}

// ---------------- library ----------------

#[tauri::command]
pub async fn get_library(st: S<'_>) -> R<SnapRef> {
    let lib = st.lib.clone();
    blocking(move || lib.snapshot().map(SnapRef).map_err(e)).await
}

#[tauri::command]
pub fn set_library_roots(st: S<'_>, roots: Vec<String>) -> R<()> {
    st.lib.set_roots(&roots).map_err(e)?;
    st.restart_watcher();
    st.spawn_rescan(false);
    Ok(())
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
pub fn set_loved(st: S<'_>, id: TrackId, loved: bool) -> R<()> {
    st.lib.set_loved(id, loved).map_err(e)?;
    st.emit_library();
    Ok(())
}

/// Seekbar peaks: DB cache first, otherwise decode (fast, off the main thread) and cache.
#[tauri::command]
pub async fn get_waveform(st: S<'_>, id: TrackId) -> R<Vec<f32>> {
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

// ---------------- playlists ----------------

#[tauri::command]
pub fn get_playlists(st: S<'_>) -> R<Vec<Playlist>> {
    st.lib.playlists().map_err(e)
}

#[tauri::command]
pub fn create_playlist(st: S<'_>, name: String, track_ids: Vec<TrackId>) -> R<Playlist> {
    let p = st.lib.create_playlist(&name, &track_ids).map_err(e)?;
    st.emit_playlists();
    Ok(p)
}

#[tauri::command]
pub fn rename_playlist(st: S<'_>, id: String, name: String) -> R<()> {
    st.lib.rename_playlist(&id, &name).map_err(e)?;
    st.emit_playlists();
    Ok(())
}

#[tauri::command]
pub fn delete_playlist(st: S<'_>, id: String) -> R<()> {
    st.lib.delete_playlist(&id).map_err(e)?;
    st.emit_playlists();
    Ok(())
}

/// No event here: the UI already applied the change optimistically (undo stack).
#[tauri::command]
pub fn set_playlist_tracks(st: S<'_>, id: String, track_ids: Vec<TrackId>) -> R<()> {
    st.lib.set_playlist_tracks(&id, &track_ids).map_err(e)
}

#[tauri::command]
pub fn set_playlist_order(st: S<'_>, ids: Vec<String>) -> R<()> {
    st.lib.set_playlist_order(&ids).map_err(e)?;
    st.emit_playlists();
    Ok(())
}

#[tauri::command]
pub fn set_playlist_eq_preset(st: S<'_>, id: String, preset: Option<String>) -> R<()> {
    st.lib.set_playlist_eq_preset(&id, preset.as_deref()).map_err(e)?;
    st.emit_playlists();
    Ok(())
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
pub fn export_playlist(st: S<'_>, id: String, path: String) -> R<()> {
    st.lib.export_playlist(&id, std::path::Path::new(&path)).map_err(e)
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
