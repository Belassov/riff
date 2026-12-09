//! Shared data model — Rust mirror of `src/api/types.ts`.
//! RULE: any change here must be reflected in src/api/types.ts (and vice versa).
//! All structs serialize as camelCase JSON to match the TypeScript contract.

use serde::{Deserialize, Serialize};

mod library_snapshot;
pub use library_snapshot::CompactLibrarySnapshot;
#[cfg(test)]
mod library_size_tests;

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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct OutputInfo {
    pub device_id: String,
    pub device_name: String,
    pub mode: OutputMode,
    pub sample_rate: u32,
    pub bit_depth: u32,
    pub bit_perfect: bool,
}

/// Monotonically increasing identity of one enqueue, including repeated tracks. Process-local.
pub type QueueKey = u64;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QueueGap {
    Front,
    End,
    Before(QueueKey),
    After(QueueKey),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum QueueEdit {
    Insert { at: QueueGap, ids: Vec<TrackId> },
    Remove { key: QueueKey },
    Move { key: QueueKey, at: QueueGap },
    Play { key: QueueKey },
    /// The table button adds once, or removes the track's occurrences seen when it was drawn.
    SetQueued { track: TrackId, seen: Option<QueueKey> },
    Clear,
    Shuffle,
    UndoShuffle { before: Vec<QueueKey>, after: Vec<QueueKey> },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum QueueEditResult {
    Unchanged,
    Applied,
    Cleared { ids: Vec<TrackId> },
    Shuffled { before: Vec<QueueKey>, after: Vec<QueueKey> },
}

// PERSISTED (data/audio.json → `player`). Every persisted struct in this file carries a struct-level
// `#[serde(default)]`: a file written by an older (or newer) Riff must load field by field —
// adding a field never resets the user's settings. Keep it that way for new persisted structs.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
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
    /// Parallel to `queue`. Session restore assigns fresh keys, including for old sessions.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub queue_keys: Vec<QueueKey>,
    pub context: Option<PlayContext>,
    pub output: Option<OutputInfo>,
    /// Short user-facing message (Russian, no file path) of the last non-fatal error; the detailed
    /// chain only goes to the log. Cleared by the next user action that starts playback.
    pub last_error: Option<String>,
    /// What kind of error `last_error` is (None when there is none).
    pub last_error_kind: Option<PlayerErrorKind>,
    /// The track `last_error` is about, if it is about one.
    pub last_error_track_id: Option<TrackId>,
    /// File path / URI `last_error` is about (never repeated inside the message).
    pub last_error_path: Option<String>,
    /// A slow source is still being opened: `status` is already `Playing` and `track_id` is the
    /// new track, but nothing is audible yet and `position` stands still.
    pub loading: bool,
    /// What plays after the current track, in order: the user queue first (its first
    /// `UP_NEXT_QUEUE_MAX` entries), then the next `UP_NEXT_LEN` tracks of the context in play
    /// order (the shuffle order when shuffling, wrapping with repeat all). A promise: the engine
    /// plays exactly these on `next` / at the natural track ends while nothing is changed — the
    /// shuffle order is fixed per context; any edit (queue, shuffle, flavour, repeat, context
    /// extension) republishes the state with the new promise. Repeat-one and stop-after-current
    /// are ignored (the UI notes those; manual next ignores them too). Shorter near the end of
    /// the context (auto-continue may extend it); empty when no track is selected. May hold an id
    /// twice (queued twice, a short context on repeat all). `play_up_next(index, id)` plays an
    /// entry. Derived on every state publish; never read back (`restore` recomputes it).
    pub up_next: Vec<TrackId>,
}

/// How many context tracks `PlayerState::up_next` announces (after the queue).
pub const UP_NEXT_LEN: usize = 5;
/// At most this many queue entries lead `PlayerState::up_next` (a longer queue: the context part
/// is left out — it is that far away).
pub const UP_NEXT_QUEUE_MAX: usize = 100;

/// Sleep timer (`get_sleep_timer`, `sleep_start` / `sleep_extend` / `sleep_cancel`, event
/// `sleep:state`). Runs in the backend (src-tauri `sleep.rs`): it must keep time while the window
/// is hidden and the page's timers are throttled. Not persisted.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SleepTimer {
    /// When playback pauses (unix ms; the volume fades over the 20 s before). `None` = off.
    pub ends_at: Option<i64>,
    /// The preset (minutes) the running timer was started with; `None` once extended, or when off.
    pub minutes: Option<f64>,
    /// Events only: the timer just ended by itself — `stopped` (paused the player) or
    /// `cancelled` (the volume was moved during the fade: «I'm awake»). `None` otherwise.
    pub ended: Option<SleepEnd>,
    /// True when armed to stop at the end of the currently playing album instead of after N minutes.
    pub after_album: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SleepEnd {
    Stopped,
    Cancelled,
}

/// Kind of a player error (`PlayerState::last_error_kind`): drives the toast wording in the UI.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum PlayerErrorKind {
    /// The file is gone (moved, deleted, drive offline).
    FileNotFound,
    /// The file cannot be opened: unknown format, no decoder (ffmpeg missing), no audio stream.
    Unsupported,
    /// The file opened but is damaged (error while decoding).
    Decode,
    /// The output device is used exclusively by another application.
    DeviceBusy,
    /// The output device disappeared (unplugged, disabled, stopped responding).
    DeviceLost,
    /// The device refuses the format / mode (exclusive mode not allowed, no supported PCM format).
    DeviceFormat,
    /// A non-file source (Spotify …) is unreachable, timed out or dropped the stream.
    Network,
    #[default]
    #[serde(other)]
    Other,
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
            queue_keys: vec![],
            context: None,
            output: None,
            last_error: None,
            last_error_kind: None,
            last_error_track_id: None,
            last_error_path: None,
            loading: false,
            up_next: vec![],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct VizFrame {
    /// Monotonic milliseconds at the heard-clock sample used for this frame (not the delivery time).
    #[serde(default)]
    pub heard_at_ms: u64,
    /// 36 log bands 31 Hz – 16 kHz, 0..1.
    #[serde(serialize_with = "serialize_viz_bands")]
    pub bands: Vec<f32>,
    pub peak_l: f32,
    pub peak_r: f32,
    pub rms_l: f32,
    pub rms_r: f32,
    /// Onset strength (positive log-spectral flux, all bands; ≈0 steady, 0.3–3 on hits; not
    /// auto-gained): the strongest ≈5.8 ms hop since the previous frame. The beat pulse's input.
    #[serde(default)]
    pub onset: f32,
    /// Same over the kick region (40–150 Hz).
    #[serde(default)]
    pub onset_low: f32,
}

/// Native `player:viz` payload: frames in capture order, normally two 60 Hz frames per event.
pub type VizBatch = Vec<VizFrame>;

/// The display needs less than a pixel of precision. Keep full precision in the analyzer and
/// write at most three decimal places per band when serializing the frame for the web view.
fn serialize_viz_bands<S: serde::Serializer>(bands: &[f32], serializer: S) -> Result<S::Ok, S::Error> {
    serializer.collect_seq(bands.iter().map(|b| (b * 1000.0).round() / 1000.0))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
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
#[serde(rename_all = "camelCase", default)]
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
    /// How shuffle orders a context (setting «Перемешивание»).
    #[serde(default)]
    pub shuffle_mode: ShuffleMode,
    /// «Автопродолжение похожими»: when the context runs out (repeat off, queue empty) the app
    /// appends similar tracks and keeps playing.
    #[serde(default)]
    pub auto_continue: bool,
}

/// Shuffle flavour. `Smart` spreads artists/albums apart and slightly prefers tracks not played
/// recently; `Albums` plays whole albums in random order (tracks in album order).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ShuffleMode {
    #[default]
    Random,
    Smart,
    Albums,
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
            shuffle_mode: ShuffleMode::Random,
            auto_continue: false,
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

/// Phase of the background analysis pass.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum AnalyzePhase {
    #[default]
    Idle,
    /// Decoding albums: loudness (files without RG tags) + spectrum (every file).
    Tracks,
    /// Computing the library reference and the per-album Auto-EQ curves.
    Curves,
}

/// Background analysis progress — `library:analyze` event: loudness (computed ReplayGain) and
/// spectra (per-album Auto-EQ), both done in one decode per file.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct AnalyzeProgress {
    pub running: bool,
    /// **The overall progress of the pass**: tracks fully analysed / all in-library tracks. A
    /// track is fully analysed when nothing is left to do for it — it has a current spectrum
    /// *and* its loudness is measured or not needed (the file has ReplayGain tags). One decode
    /// produces both and an album's results are stored together, so this grows album by album,
    /// whichever of the two its tracks were missing; it is
    /// `total` exactly when no album is pending. (Until 0.2.0 these two were the loudness-only
    /// counters, which stood still while albums that only lacked spectra were processed — those
    /// numbers are now `loudness_done` / `loudness_total`.)
    pub done: u64,
    pub total: u64,
    /// Album being analysed (null when idle).
    pub current_album: Option<String>,
    /// `tracks` = decoding albums (`done` grows), `curves` = computing the album Auto-EQ curves
    /// (a moment; `done` does not move), `idle` = not running.
    pub phase: AnalyzePhase,
    /// In-library tracks with a current spectrum / all in-library tracks (`spectra_total == total`).
    pub spectra_done: u64,
    pub spectra_total: u64,
    /// Albums that have an Auto-EQ curve (after the last curve pass).
    pub curves: u64,
    /// Loudness alone: tracks measured / tracks that need measuring (in-library files without
    /// ReplayGain tags — usually far fewer than `total`).
    pub loudness_done: u64,
    pub loudness_total: u64,
}

/// Auto-EQ mode: off, preset by playlist (`Playlist::eq_preset`, UI side), or per-album tonal
/// balance correction (backend: `TrackSource.auto_eq`).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum AutoEqMode {
    #[default]
    Off,
    Playlist,
    Album,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AutoEqSettings {
    pub mode: AutoEqMode,
    /// 0..1 — scales the album correction curves (default 0.6).
    pub strength: f32,
}

impl Default for AutoEqSettings {
    fn default() -> Self {
        Self { mode: AutoEqMode::Off, strength: 0.6 }
    }
}

/// A 10-band correction curve (same frequencies as `EqState::bands`), applied on top of the user EQ.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct AutoEqCurve {
    pub bands_db: Vec<f32>,
    pub preamp_db: f32,
}

/// User override of the automatic curve for one album (or track).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum AutoEqOverride {
    /// No Auto-EQ for this album.
    Off,
    /// Own curve (applied as is — not scaled by the strength setting).
    #[serde(rename_all = "camelCase")]
    Curve { bands_db: Vec<f32>, preamp_db: f32 },
}

/// `get_album_auto_eq`: the album's automatic curve, its explanation and the user override.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AlbumAutoEq {
    pub album_id: AlbumId,
    /// Computed correction at 100 % strength (None = not analysed yet / too little audio).
    pub auto: Option<AutoEqCurve>,
    #[serde(rename = "override")]
    pub user: Option<AutoEqOverride>,
    /// What plays with Auto-EQ «по альбомам» at the current strength (None = nothing).
    pub effective: Option<AutoEqCurve>,
    /// Album LTAS minus the reference per EQ band (dB, smoothed, level-anchored); empty = n/a.
    pub deviation_db: Vec<f32>,
    /// Human-readable findings («тонкий низ (−2.1 dB)», «яркий верх (+1.8 dB)» …).
    pub reasons: Vec<String>,
    /// Reference used («рок / метал · 120 альбомов» or «вся библиотека · 343 альбома»).
    pub reference: String,
    /// Frequency above which the album has no content (lossy low-pass), Hz.
    pub band_limit_hz: Option<f32>,
    pub tracks_analyzed: u32,
    pub tracks_total: u32,
}

// ---------------------------------------------------------------------------------------------
// Headphone correction (parametric EQ profiles, AutoEQ / Equalizer APO format)

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum PeqKind {
    #[default]
    Peaking,
    LowShelf,
    HighShelf,
}

/// One RBJ biquad of a parametric EQ.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PeqFilter {
    pub kind: PeqKind,
    pub freq_hz: f32,
    pub q: f32,
    pub gain_db: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ParametricEq {
    /// Preamp from the profile (informational: the engine computes exact headroom itself).
    pub preamp_db: f32,
    pub filters: Vec<PeqFilter>,
}

/// Measured frequency response of a headphone (AutoEQ CSV, log-spaced, dB).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FreqCurve {
    pub freqs: Vec<f32>,
    pub raw: Vec<f32>,
    pub target: Vec<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct HeadphoneProfile {
    /// `bundled:<key>`, `autoeq:<results path>` or `file:<path>`.
    pub id: String,
    pub name: String,
    /// Measurement source ("oratory1990", "crinacle", …) or "файл".
    pub source: String,
    pub eq: ParametricEq,
    pub curve: Option<FreqCurve>,
}

/// Persisted headphone-correction settings (data/audio.json → `headphones`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct HeadphoneSettings {
    pub enabled: bool,
    pub profile: Option<HeadphoneProfile>,
    /// 0..1 scales every filter gain.
    pub strength: f32,
    /// 0..1 extra scaling of filters below 200 Hz (UI «Сохранить бас» = 1 − bass_strength).
    pub bass_strength: f32,
    /// Headphone crossfeed (independent of the correction on/off and of A/B). Default off.
    pub crossfeed: CrossfeedLevel,
}

impl Default for HeadphoneSettings {
    fn default() -> Self {
        Self { enabled: false, profile: None, strength: 1.0, bass_strength: 1.0, crossfeed: CrossfeedLevel::Off }
    }
}

/// Headphone crossfeed strength: a low-passed, slightly delayed share of each channel is fed to
/// the other ear (speaker-like imaging). Light ≈ Jan Meier (650 Hz, −9.5 dB), Medium ≈ Chu Moy
/// (700 Hz, −6 dB), Strong ≈ bs2b default (700 Hz, −4.5 dB).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum CrossfeedLevel {
    #[default]
    Off,
    Light,
    Medium,
    Strong,
}

/// One entry of the AutoEQ results index (online search).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct HeadphoneSearchResult {
    /// Results path inside the AutoEQ repo (URL-encoded as in its INDEX.md).
    pub id: String,
    pub name: String,
    pub source: String,
    pub rig: Option<String>,
    /// "over-ear" | "in-ear" | "earbud" | "".
    pub form: String,
    /// Already downloaded (cached in data/headphones/).
    pub cached: bool,
}

// ---------------------------------------------------------------------------------------------
// Windows integration («Система» settings tab; persisted by the backend in data/system.json)
// ---------------------------------------------------------------------------------------------

/// Global hotkey actions (`SystemSettings::global_keys` keys), in display order.
pub const GLOBAL_ACTIONS: [&str; 7] = ["playPause", "next", "prev", "volUp", "volDown", "toggleWindow", "love"];

/// Windows integration settings. Every feature has one switch; everything that could surprise
/// (tray, global keys, notifications, Discord, autostart) is off by default.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SystemSettings {
    /// Master switch for the global (system-wide) hotkeys.
    pub global_hotkeys: bool,
    /// Action id (`GLOBAL_ACTIONS`) → combo in the UI format (`Ctrl+Alt+Space`); "" = not bound.
    pub global_keys: std::collections::BTreeMap<String, String>,
    /// Track progress on the taskbar button (paused = yellow).
    pub taskbar_progress: bool,
    pub close_to_tray: bool,
    pub minimize_to_tray: bool,
    /// Windows toast on track change while Riff is not focused (silent).
    pub track_notifications: bool,
    /// Discord Rich Presence (experimental; needs `discord_app_id`).
    pub discord: bool,
    /// Application ID of the user's own Discord application.
    pub discord_app_id: String,
    /// Start with Windows (HKCU Run entry, `--minimized`).
    pub autostart: bool,
    /// The one-time «Riff свёрнут в трей» hint has been shown.
    pub tray_hint_shown: bool,
}

impl SystemSettings {
    pub fn default_global_keys() -> std::collections::BTreeMap<String, String> {
        [
            // not Ctrl+Alt+Space: assistants' quick-launch (Claude, ChatGPT desktop) already own it
            ("playPause", "Ctrl+Alt+P"),
            ("next", "Ctrl+Alt+ArrowRight"),
            ("prev", "Ctrl+Alt+ArrowLeft"),
            ("volUp", "Ctrl+Alt+ArrowUp"),
            ("volDown", "Ctrl+Alt+ArrowDown"),
            ("toggleWindow", "Ctrl+Alt+R"),
            ("love", ""),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
    }
}

impl Default for SystemSettings {
    fn default() -> Self {
        Self {
            global_hotkeys: false,
            global_keys: Self::default_global_keys(),
            taskbar_progress: true,
            close_to_tray: false,
            minimize_to_tray: false,
            track_notifications: false,
            discord: false,
            discord_app_id: String::new(),
            autostart: false,
            tray_hint_shown: false,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum DiscordStatus {
    /// Feature switched off.
    #[default]
    Off,
    /// On, but no Application ID entered.
    NoAppId,
    /// On; Discord is not running (retried lazily on the next track / state change).
    Waiting,
    Connected,
    /// Discord refused the handshake (wrong Application ID …) — see `discord_error`.
    Error,
}

/// Live state of the Windows integration (`get_system_status`, event `system:status`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SystemStatus {
    /// False in an E2E test instance: hotkeys, tray, autostart, notifications, Discord are not applied.
    pub active: bool,
    /// Action id → why its combo is not working (taken by another program, unsupported key …).
    pub hotkey_errors: std::collections::BTreeMap<String, String>,
    pub discord: DiscordStatus,
    /// Discord user name once connected.
    pub discord_user: Option<String>,
    pub discord_error: Option<String>,
    pub autostart_error: Option<String>,
    pub notification_error: Option<String>,
}

/// `files:drag` event: files from Explorer are hovering over the window (`active`) or left / were dropped.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct FileDrag {
    pub active: bool,
    /// Number of dragged items (files and folders).
    pub count: u32,
}

// ---- listening history & stats (riff-library `history.rs`; UI: src/features/stats) ----

/// Time window of the stats page.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, Default)]
#[serde(rename_all = "lowercase")]
pub enum StatsRange {
    /// Last 7 days.
    Week,
    /// Last 30 days.
    #[default]
    Month,
    /// Last 365 days.
    Year,
    All,
}

/// One row of a top list (artist / album / track) or of «новое за период».
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct StatsEntry {
    pub title: String,
    /// Artist for albums/tracks; «N альбомов»-style text is up to the UI for artists (empty here).
    pub subtitle: String,
    pub cover_key: Option<String>,
    pub plays: u32,
    pub seconds: f64,
    /// Tracks: the track. Artists/albums: `None`.
    pub track_id: Option<TrackId>,
    /// Albums: the album. Artists: their most played album (cover + fallback navigation).
    pub album_id: Option<AlbumId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct StatsCodec {
    pub codec: String,
    pub seconds: f64,
}

/// Listening statistics for one range (`history_stats`). All `seconds` are really listened time.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct HistoryStats {
    pub range: StatsRange,
    /// Start of the window, unix ms (`None` = all time).
    pub from: Option<i64>,
    pub plays: u32,
    pub seconds: f64,
    /// Distinct tracks / artists / albums listened in the window.
    pub tracks: u32,
    pub artists: u32,
    pub albums: u32,
    pub top_artists: Vec<StatsEntry>,
    pub top_albums: Vec<StatsEntry>,
    pub top_tracks: Vec<StatsEntry>,
    /// 7 × 24 listened seconds, index = weekday (Mon = 0) × 24 + local hour.
    pub heat: Vec<f64>,
    /// Listened seconds by quality: hi-res (DSD or > 16 bit and > 88 kHz), other lossless, lossy.
    pub hires_seconds: f64,
    pub lossless_seconds: f64,
    pub lossy_seconds: f64,
    /// Listened seconds per codec, biggest first.
    pub codecs: Vec<StatsCodec>,
    /// «Новое за период»: heard for the first time ever inside the window (0 for `All`).
    pub new_tracks: u32,
    pub new_albums: u32,
    pub new_artists: u32,
    /// Up to 8 of the new albums, most played first.
    pub new_album_list: Vec<StatsEntry>,
    /// Consecutive local days with at least one play, ending today or yesterday; and the record.
    pub streak: u32,
    pub best_streak: u32,
    /// All-time numbers (not limited by the range): to tell "no history yet" from "nothing in range".
    pub total_plays: u32,
    pub first_play_at: Option<i64>,
}

// ---- library tools: duplicate finder ----

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateTrack {
    pub id: TrackId,
    /// Bytes on disk (0 for CUE virtual tracks sharing an image).
    pub file_size: u64,
}

/// Tracks that look like the same recording (same normalized artist + title, duration within 2 s).
/// `tracks` are ordered best quality first (lossless > lossy, then resolution, then bitrate).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateGroup {
    pub tracks: Vec<DuplicateTrack>,
}

/// `library:scanIssues` event: the last scan could not read everything. Nothing was removed for
/// the unreadable parts; the next scan retries.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScanIssues {
    /// Folders that could not be listed + files that could not be stat'ed.
    pub walk_errors: u32,
    /// Files whose tags could not be read for I/O reasons.
    pub read_errors: u32,
}

// ---- recovery (src-tauri `lifecycle.rs` / `recover.rs`; UI: src/features/startup) ----

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum StartupErrorKind {
    /// `library.sqlite` cannot be opened (corrupt, locked, written by a newer Riff).
    #[default]
    Database,
    /// The data folder cannot be created / written.
    DataDir,
}

/// Why the backend did not start (`get_startup_error`, event `startup:error`). The app still runs:
/// the UI shows a blocking screen with retry / open folder / start with a fresh database.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct StartupError {
    pub kind: StartupErrorKind,
    /// Machine-readable cause: `corrupt` / `newerSchema` / `locked` / `io` / `other`
    /// (riff-library `LibraryOpenError::kind`).
    pub reason: String,
    /// One sentence for the user (Russian).
    pub message: String,
    /// The underlying error text.
    pub detail: String,
    pub db_path: String,
    pub data_dir: String,
    /// «Начать с новой базой» is offered: there is a database file that can be moved aside.
    pub can_reset: bool,
    /// File name of the newest pre-migration backup next to the database
    /// (`library.sqlite.pre-v<N>-<YYYYMMDD-HHMMSS UTC>.bak`) — offered as «Восстановить из
    /// резервной копии». `None` = there is none, or it would not help (file locked / no access).
    pub backup: Option<String>,
}

/// Audio engine health (`get_engine_status`, event `engine:status`). `alive: false` = an engine
/// thread died; transport commands do nothing until `restart_engine`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    pub alive: bool,
    /// Why it stopped (thread + panic message), for the log / a tooltip.
    pub reason: Option<String>,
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
        assert!(s.contains("\"trackId\"") && s.contains("\"positionAt\"") && s.contains("\"stopAfterCurrent\"") && s.contains("\"upNext\":[]"));
        let ps = PlayerState { up_next: vec![3, -7, 9], ..Default::default() };
        let back: PlayerState = serde_json::from_str(&serde_json::to_string(&ps).unwrap()).unwrap();
        assert_eq!(back.up_next, vec![3, -7, 9]);
        let r = serde_json::to_string(&RepeatMode::One).unwrap();
        assert_eq!(r, "\"one\"");
    }

    /// audio.json as Riff 0.1.0 wrote it (before shuffleMode / autoContinue / rgPreampNoTags /
    /// crossfeed existed) plus fields a future version might add: everything known must load,
    /// everything missing takes its default, unknown fields are ignored.
    #[test]
    fn persisted_structs_load_old_and_future_shapes() {
        let audio: AudioSettings = serde_json::from_str(
            r#"{"deviceId":"{0.0.0.00000000}.{abc}","mode":"exclusive","replayGain":"track","rgPreamp":-2.5,"rgPreventClip":false,"gapless":false,"crossfadeMs":1500,"someFutureField":{"a":1}}"#,
        )
        .unwrap();
        assert_eq!(audio.device_id.as_deref(), Some("{0.0.0.00000000}.{abc}"));
        assert_eq!((audio.mode, audio.replay_gain, audio.rg_preamp), (OutputMode::Exclusive, ReplayGainMode::Track, -2.5));
        assert!(!audio.rg_prevent_clip && !audio.gapless);
        assert_eq!(audio.crossfade_ms, 1500);
        assert_eq!((audio.shuffle_mode, audio.auto_continue, audio.rg_preamp_no_tags), (ShuffleMode::Random, false, 0.0));
        assert_eq!(serde_json::from_str::<AudioSettings>("{}").unwrap(), AudioSettings::default());

        let eq: EqState = serde_json::from_str(r#"{"enabled":true,"preset":"Rock"}"#).unwrap();
        assert!(eq.enabled);
        assert_eq!((eq.preset.as_str(), eq.bands.len(), eq.preamp), ("Rock", 10, 0.0));

        let ps: PlayerState = serde_json::from_str(
            r#"{"status":"paused","trackId":42,"position":61.5,"volume":0.42,"queue":[7,8],"context":{"sourceId":"p1","trackIds":[1,42,3],"index":1},"output":{"deviceName":"DAC"},"futureField":true}"#,
        )
        .unwrap();
        assert_eq!((ps.status, ps.track_id, ps.position, ps.volume), (PlaybackStatus::Paused, Some(42), 61.5, 0.42));
        assert_eq!(ps.queue, vec![7, 8]);
        let ctx = ps.context.unwrap();
        assert_eq!((ctx.source_id.as_str(), ctx.source_name.as_str(), ctx.index), ("p1", "", 1));
        assert_eq!(ps.output.unwrap().device_name, "DAC");
        assert_eq!((ps.repeat, ps.shuffle, ps.muted, ps.stop_after_current), (RepeatMode::Off, false, false, false));
        assert!(ps.up_next.is_empty(), "audio.json from before 0.2.x has no upNext");

        let hp: HeadphoneSettings = serde_json::from_str(r#"{"enabled":true,"profile":{"id":"x","eq":{"filters":[{"freqHz":1000,"gainDb":2}]}}}"#).unwrap();
        assert!(hp.enabled);
        assert_eq!((hp.strength, hp.bass_strength, hp.crossfeed), (1.0, 1.0, CrossfeedLevel::Off));
        let f = hp.profile.unwrap().eq.filters[0];
        assert_eq!((f.kind, f.freq_hz, f.q, f.gain_db), (PeqKind::Peaking, 1000.0, 0.0, 2.0));

        let sys: SystemSettings = serde_json::from_str(r#"{"closeToTray":true}"#).unwrap();
        assert!(sys.close_to_tray && sys.taskbar_progress);
        assert_eq!(serde_json::from_str::<AutoEqSettings>(r#"{"mode":"album"}"#).unwrap(), AutoEqSettings { mode: AutoEqMode::Album, strength: 0.6 });
    }
}
