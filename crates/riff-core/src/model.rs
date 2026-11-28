//! Shared data model — Rust mirror of `src/api/types.ts`.
//! RULE: any change here must be reflected in src/api/types.ts (and vice versa).
//! All structs serialize as camelCase JSON to match the TypeScript contract.

use serde::{Deserialize, Serialize};

pub type TrackId = i64;
pub type AlbumId = i64;
pub type PlaylistId = String;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: TrackId,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub cue_start: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub cue_end: Option<f64>,
    pub title: String,
    pub artist: String,
    pub album_artist: String,
    pub album: String,
    pub album_id: AlbumId,
    pub track_no: Option<u32>,
    pub disc_no: Option<u32>,
    pub year: Option<i32>,
    pub genre: String,
    pub duration: f64,
    pub codec: String,
    pub lossless: bool,
    pub sample_rate: u32,
    pub bit_depth: Option<u32>,
    pub channels: u32,
    pub bitrate: Option<u32>,
    pub cover_key: Option<String>,
    pub rg_track_gain: Option<f32>,
    pub rg_album_gain: Option<f32>,
    pub rg_track_peak: Option<f32>,
    pub rg_album_peak: Option<f32>,
    pub play_count: u32,
    pub last_played: Option<i64>,
    pub added_at: i64,
    pub loved: bool,
    pub missing: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Album {
    pub id: AlbumId,
    pub title: String,
    pub artist: String,
    pub year: Option<i32>,
    pub cover_key: Option<String>,
    pub track_ids: Vec<TrackId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySnapshot {
    pub tracks: Vec<Track>,
    pub albums: Vec<Album>,
    pub roots: Vec<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PlaylistKind {
    Normal,
    Auto,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Playlist {
    pub id: PlaylistId,
    pub name: String,
    pub kind: PlaylistKind,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub rule: Option<String>,
    pub track_ids: Vec<TrackId>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub eq_preset: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum PlaybackStatus {
    #[default]
    Stopped,
    Playing,
    Paused,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum RepeatMode {
    #[default]
    Off,
    All,
    One,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlayContext {
    pub source_id: String,
    pub source_name: String,
    pub track_ids: Vec<TrackId>,
    pub index: usize,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum OutputMode {
    #[default]
    Shared,
    Exclusive,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OutputInfo {
    pub device_id: String,
    pub device_name: String,
    pub mode: OutputMode,
    pub sample_rate: u32,
    pub bit_depth: u32,
    pub bit_perfect: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlayerState {
    pub status: PlaybackStatus,
    pub track_id: Option<TrackId>,
    pub position: f64,
    /// Unix ms when `position` was sampled.
    pub position_at: i64,
    pub duration: f64,
    pub volume: f32,
    pub muted: bool,
    pub shuffle: bool,
    pub repeat: RepeatMode,
    pub stop_after_current: bool,
    pub queue: Vec<TrackId>,
    pub context: Option<PlayContext>,
    pub output: Option<OutputInfo>,
    pub last_error: Option<String>,
}

impl Default for PlayerState {
    fn default() -> Self {
        Self {
            status: PlaybackStatus::Stopped,
            track_id: None,
            position: 0.0,
            position_at: now_ms(),
            duration: 0.0,
            volume: 0.8,
            muted: false,
            shuffle: false,
            repeat: RepeatMode::Off,
            stop_after_current: false,
            queue: vec![],
            context: None,
            output: None,
            last_error: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct VizFrame {
    /// 36 log bands 31 Hz – 16 kHz, 0..1.
    pub bands: Vec<f32>,
    pub peak_l: f32,
    pub peak_r: f32,
    pub rms_l: f32,
    pub rms_r: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EqState {
    pub enabled: bool,
    pub preamp: f32,
    /// 10 bands dB at 31,62,125,250,500,1k,2k,4k,8k,16k Hz.
    pub bands: Vec<f32>,
    pub preset: String,
}

impl Default for EqState {
    fn default() -> Self {
        Self { enabled: false, preamp: 0.0, bands: vec![0.0; 10], preset: "Flat".into() }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ReplayGainMode {
    Off,
    Track,
    #[default]
    Album,
    Auto,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AudioSettings {
    pub device_id: Option<String>,
    pub mode: OutputMode,
    pub replay_gain: ReplayGainMode,
    pub rg_preamp: f32,
    /// dB applied (when ReplayGain is on) to tracks that have no ReplayGain info at all
    /// (foobar2000's "preamp for tracks without RG info").
    #[serde(default)]
    pub rg_preamp_no_tags: f32,
    pub rg_prevent_clip: bool,
    pub gapless: bool,
    pub crossfade_ms: u32,
}

impl Default for AudioSettings {
    fn default() -> Self {
        Self {
            device_id: None,
            mode: OutputMode::Shared,
            replay_gain: ReplayGainMode::Album,
            rg_preamp: 0.0,
            rg_preamp_no_tags: 0.0,
            rg_prevent_clip: true,
            gapless: true,
            crossfade_ms: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OutputDevice {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    pub exclusive_rates: Vec<u32>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ScanPhase {
    #[default]
    Idle,
    Walking,
    Reading,
    Covers,
    Done,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgress {
    pub phase: ScanPhase,
    pub done: u64,
    pub total: u64,
    pub current_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackDetails {
    pub track: Track,
    pub tags: std::collections::BTreeMap<String, Vec<String>>,
    pub file_size: u64,
    pub modified_at: i64,
}

/// `library:patch` event: changed tracks only (play count, ♥, …) — no structural change.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct LibraryPatch {
    pub tracks: Vec<Track>,
}

/// Background loudness analysis (computed ReplayGain) progress — `library:analyze` event.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AnalyzeProgress {
    pub running: bool,
    /// Tracks analysed / tracks that need analysis (in-library files without ReplayGain tags).
    pub done: u64,
    pub total: u64,
    /// Album being analysed (null when idle).
    pub current_album: Option<String>,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn camel_case_contract() {
        let s = serde_json::to_string(&PlayerState::default()).unwrap();
        assert!(s.contains("\"trackId\"") && s.contains("\"positionAt\"") && s.contains("\"stopAfterCurrent\""));
        let r = serde_json::to_string(&RepeatMode::One).unwrap();
        assert_eq!(r, "\"one\"");
    }
}
