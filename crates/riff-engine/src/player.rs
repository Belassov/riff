//! Player controller — the only API the Tauri glue needs.
//!
//! `Player` is a cheap `Clone + Send + Sync` handle. Mutations are messages to the *engine thread*,
//! which owns playback state and the output device lifecycle. `edit_queue` waits for its result. Reads
//! (`state()`, `eq()`, `audio_settings()`) come from a snapshot the engine thread publishes, with the
//! position refreshed from the renderer's lock-free "heard position" atomics.
//!
//! Semantics implemented here (mirrors `src/api/types.ts` and the browser mock):
//! - Play order: user queue first, then the context (in shuffle order when shuffling). Queued
//!   tracks don't move the context index. Shuffle order is generated once per context with the
//!   current track first. Repeat one replays the track on natural end; manual next/prev ignore it.
//!   Repeat all wraps the context. Stop-after-current stops at the natural end and resets itself.
//! - `PlayerState::up_next` (`up_next_walk`, refreshed on every publish) names what follows —
//!   spliced items, the queue, the next play-order tracks — and is kept: `next` and the natural
//!   ends play exactly it (`upnext_tests.rs`). `play_up_next(i, id)` jumps to an entry.
//! - `prev`: more than 3 s into the track → restart, else previous context track.
//! - Gapless: the engine always tells the decoder what comes next (`SetNext`), so the decoder can
//!   splice it seamlessly. Track change, play counting (`TrackStarted`) and queue/context advance
//!   happen when the boundary is *heard* (renderer `Heard` event), not when it is decoded.
//! - Starting a track never blocks this thread: the decoder is opened on a helper thread
//!   (`opener.rs`). Meanwhile the state already shows the new track (`status = Playing`,
//!   `loading = true`, position standing still), what was playing has faded out, and every
//!   transport command is answered at once: a newer start supersedes the pending open (its result
//!   is dropped), pause keeps the track selected, seek moves the start position, stop cancels.
//!   An open that takes longer than 15 s is an error (`Network` for remote sources).
//! - Errors: an undecodable track is skipped and reported via `Error` + `last_error` (+ kind,
//!   track id, path). A *remote* source that fails twice in a row, or two timeouts in a row, stop
//!   the skipping: the track stays selected, paused — the queue position is not lost to a dead
//!   network. A stream that stalls mid-track pauses at the heard position and is retried.
//! - Device loss: output closed, status paused at the heard position; if it was playing, resume is
//!   retried (3× with back-off, sooner on a default-device change); any play reopens.
//! - `TrackStarted` once per play: resuming mid-track (restore, device fault, output reopen) does
//!   not count again. `last_error` clears on the next user action that starts playback.
//! - `restore(state)`: loads the session paused at its position without opening the device
//!   (exclusive mode would grab the DAC); the device opens on `play`.
//! - Paused for 3 minutes → the output device is released (exclusive mode blocks every other
//!   application, and an open stream keeps Windows from sleeping); `play` reopens at the position.
//! - Shuffle flavours (`AudioSettings::shuffle_mode`): random, smart (artists/albums spread apart,
//!   see `shuffle.rs`) and whole albums; the non-random ones use `TrackResolver::shuffle_hints`.
//! - Auto-continue (`AudioSettings::auto_continue`): when nothing follows the last context track
//!   the engine fires `PlayerEvent::ContextEnding`; the app may answer `extend_context` (appends
//!   tracks to the context → playback continues gaplessly). Never fired for stop-after-current.
//! - `refresh_current_source()`: re-runs the resolver for the playing / pre-queued tracks and
//!   applies changed ReplayGain / auto-EQ at once (ramped by the DSP chain).
//! - Panics: a panic while handling a command / event (also inside the app's event sink or
//!   resolver) is caught. The engine closes the output, keeps queue / context / settings, pauses
//!   at the heard position and reports an error; `is_alive()` stays true. Panics on the decoder
//!   and output threads arrive here as messages and are handled the same way.
//!
//! Entries: `cur` = what is heard; `spliced` = items the decoder already appended but not yet
//! heard; `upcoming` = item announced to the decoder (not yet spliced). "Next" is always computed
//! relative to the decoder's position (`spliced.back()` or `cur`).

use crate::decode::{is_scheme_path, source_error_kind, SourceErrorKind, SourceInfo};
use crate::decoder_thread::{self, DecCmd, DecErr, DecMsg, Item, TargetFormat};
use crate::dsp::headphone::{correction, scaled_filters};
use crate::dsp::{replaygain_gain, volume_gain, AutoEq, CrossfeedParams, EqParams, HpParams, ParametricEq, PeqFilter, RgInfo, TrackCorr};
use crate::opener::{self, panic_text, OpenResult};
use crate::output::{self, choose_exclusive_rate, DeviceEvent, OpenRequest, OpenedFormat, OutputBackend, OutputError, OutputStream};
use crate::pipeline::{ring_seconds, AudioEvent, Marker, OutCmd, RenderStats, Shared, CTL_CAP, MARKER_CAP};
use crate::render::{Renderer, RendererInit};
use crate::shuffle::{self, ShuffleHint};
use crate::viz::{self, VizCmd};
use crossbeam_channel::{bounded, select, unbounded, Receiver, Sender};
use parking_lot::Mutex;
use riff_core::i18n::tr;
use riff_core::{
    now_ms, AudioSettings, CrossfeedLevel, EqState, OutputDevice, OutputInfo, OutputMode, PlayContext, PlaybackStatus, PlayerErrorKind,
    PlayerState, QueueEdit, QueueEditResult, QueueGap, QueueKey, RepeatMode, ShuffleMode, TrackId, VizBatch,
};
use rtrb::{Producer, RingBuffer};
use std::collections::VecDeque;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

mod queue;
use queue::{new_queue_entries, random, QueueEntry};

/// A user-initiated open that has not finished after this long is an error.
const OPEN_TIMEOUT: Duration = Duration::from_secs(15);
/// The opener had no free slot (`opener::OpenerBusy`: sixteen opens hang on a stalled disk /
/// dead share): ask again this often, until the open's deadline.
const OPEN_RETRY: Duration = Duration::from_millis(40);
/// Paused this long → the output device is released (reopened by `play`).
const PAUSE_RELEASE: Duration = Duration::from_secs(180);
/// Volume changes emit `StateChanged` at most this often (the renderer follows every one).
const VOLUME_EVENT_GAP: Duration = Duration::from_millis(100);
/// Fade-out time given to the device at shutdown (5 ms fade + what is still queued).
const SHUTDOWN_FADE: Duration = Duration::from_millis(70);
/// After a device fault interrupted playback: a device that (re)appears within this time resumes
/// it (USB DAC re-plugged, switched off and on) — later it stays paused until the user plays.
const DEVICE_WAIT: Duration = Duration::from_secs(60);

/// What the engine needs to play a track. Implemented by the app (library lookup).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct TrackSource {
    pub path: PathBuf,
    /// CUE range in absolute file seconds (None = whole file).
    pub cue_start: Option<f64>,
    pub cue_end: Option<f64>,
    pub rg_track_gain: Option<f32>,
    pub rg_album_gain: Option<f32>,
    pub rg_track_peak: Option<f32>,
    pub rg_album_peak: Option<f32>,
    /// Seconds (from the library); 0 = unknown → taken from the decoder.
    pub duration: f64,
    /// Album identity: consecutive tracks of one album are never crossfaded.
    pub album_id: Option<i64>,
    /// Per-track (album) auto-EQ curve; switched exactly at the audible boundary like ReplayGain.
    /// Scaled by `Player::set_auto_eq_strength`, bypassed by `set_auto_eq_enabled(false)`.
    pub auto_eq: Option<AutoEq>,
}

pub trait TrackResolver: Send + Sync {
    fn resolve(&self, id: TrackId) -> Option<TrackSource>;

    /// Hints for the non-random shuffle modes: one per id, in the same order. `None` (or a
    /// wrong length) → plain random shuffle. Called on the engine thread whenever a shuffled
    /// context is (re)ordered, so it should be an in-memory lookup.
    fn shuffle_hints(&self, _ids: &[TrackId]) -> Option<Vec<ShuffleHint>> {
        None
    }
}

impl<F: Fn(TrackId) -> Option<TrackSource> + Send + Sync> TrackResolver for F {
    fn resolve(&self, id: TrackId) -> Option<TrackSource> {
        self(id)
    }
}

/// A non-fatal player error, structured for the UI.
///
/// `message` is short, Russian and never contains a path — it is what
/// `PlayerState::last_error` holds (with `last_error_kind` / `_track_id` / `_path` next to it).
/// `detail` is the English cause chain and belongs in the log only. `Display` prints everything
/// (so `log::warn!("{e}")` in the app keeps working).
#[derive(Debug, Clone, PartialEq)]
pub struct PlayerError {
    pub kind: PlayerErrorKind,
    /// The track the error is about, if it is about one.
    pub track_id: Option<TrackId>,
    /// File path / URI the error is about.
    pub path: Option<String>,
    pub message: String,
    pub detail: String,
}

impl std::fmt::Display for PlayerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} [{:?}", self.message, self.kind)?;
        if let Some(t) = self.track_id {
            write!(f, ", track {t}")?;
        }
        if let Some(p) = &self.path {
            write!(f, ", {p}")?;
        }
        write!(f, "]: {}", self.detail)
    }
}

#[derive(Debug, Clone, PartialEq)]
#[allow(clippy::large_enum_variant)] // rare events; boxing would only complicate the glue
pub enum PlayerEvent {
    /// Emitted on real changes only (track, status, seek, settings) — never as a position stream.
    StateChanged(PlayerState),
    /// Ordered ~60 Hz frames, batched at ~30 Hz while viz is enabled and audio is flowing.
    Viz(VizBatch),
    /// A track became audible (count a play).
    TrackStarted(TrackId),
    /// Non-fatal error (its message / kind / track / path are also stored in `PlayerState`).
    Error(PlayerError),
    /// `AudioSettings::auto_continue` is on and nothing follows the last track handed to the
    /// decoder: the context ran out (repeat off, queue empty, no stop-after-current). The app may
    /// answer with `Player::extend_context(token, …)`; fired once per such track.
    ContextEnding { token: u64 },
    /// Windows audio endpoint list or default device changed (debounced).
    DevicesChanged,
}

pub type EventSink = Arc<dyn Fn(PlayerEvent) + Send + Sync>;

#[derive(Clone, Default)]
pub struct PlayerOptions {
    pub backend: OutputBackend,
    pub eq: EqState,
    pub audio: AudioSettings,
}

#[allow(clippy::large_enum_variant)] // `Restore` carries a whole state, once per session
enum Cmd {
    PlayContext(PlayContext),
    Toggle,
    Play,
    Pause,
    Stop,
    Next,
    PlayUpNext { index: usize, track: TrackId },
    Prev,
    Seek(f64),
    Volume(f32),
    Muted(bool),
    Shuffle(bool),
    Repeat(RepeatMode),
    StopAfterCurrent(bool),
    SetQueue(Vec<TrackId>),
    EditQueue(QueueEdit, Option<Sender<QueueEditResult>>),
    Eq(EqState),
    Headphone(Option<ParametricEq>),
    HeadphoneStrength(f32, f32),
    AutoEqEnabled(bool),
    AutoEqStrength(f32),
    Crossfeed(CrossfeedLevel),
    ExtendContext { token: u64, ids: Vec<TrackId>, name: Option<String> },
    RefreshSources,
    Audio(AudioSettings),
    Viz(bool),
    Restore(PlayerState),
    /// Result of the open started by `Ctl::start` (from an opener thread).
    Opened { token: u64, result: OpenResult },
    /// Answered when all earlier commands were processed *and* no open is pending.
    Sync(Sender<()>),
    /// Answered as soon as it is read (liveness probe).
    Ping(Sender<()>),
    /// Tests / `riff-play`: shorten timeouts.
    Tune { open_timeout: Option<Duration>, pause_release: Option<Duration>, next_open_timeout: Option<Duration> },
    /// Tests: panic on the engine thread while handling a command.
    #[cfg(test)]
    Panic,
    Shutdown,
}

/// Snapshot shared between the engine thread and handles.
struct View {
    state: Mutex<PlayerState>,
    eq: Mutex<EqState>,
    audio: Mutex<AudioSettings>,
    shared: Arc<Shared>,
    epoch: AtomicU32,
    seq: AtomicU64,
    /// The engine thread is running (false after shutdown or if it ever died).
    alive: AtomicBool,
}

struct Guard {
    tx: Sender<Cmd>,
    dec_tx: Sender<DecCmd>,
    viz_tx: Sender<VizCmd>,
    threads: Mutex<Vec<JoinHandle<()>>>,
}

impl Drop for Guard {
    fn drop(&mut self) {
        let _ = self.tx.send(Cmd::Shutdown);
        let mut threads = self.threads.lock();
        // The engine thread first (it closes the device and tells the others) …
        if !threads.is_empty() {
            let _ = threads.remove(0).join();
        }
        // … and should it have died without doing so, the helpers are told directly.
        let _ = self.dec_tx.send(DecCmd::Shutdown);
        let _ = self.viz_tx.send(VizCmd::Shutdown);
        for t in threads.drain(..) {
            let _ = t.join();
        }
    }
}

/// Thread-safe player handle. All methods return immediately.
#[derive(Clone)]
pub struct Player {
    tx: Sender<Cmd>,
    view: Arc<View>,
    _guard: Arc<Guard>,
}

impl Player {
    pub fn new(resolver: Arc<dyn TrackResolver>, sink: EventSink, opts: PlayerOptions) -> Player {
        let shared = Arc::new(Shared::new());
        let view = Arc::new(View {
            state: Mutex::new(PlayerState::default()),
            eq: Mutex::new(opts.eq.clone()),
            audio: Mutex::new(opts.audio.clone()),
            shared: shared.clone(),
            epoch: AtomicU32::new(0),
            seq: AtomicU64::new(u64::MAX),
            alive: AtomicBool::new(true),
        });
        let (tx, rx) = unbounded::<Cmd>();
        let (dec_tx, dec_rx_cmd) = unbounded::<DecCmd>();
        let (dmsg_tx, dmsg_rx) = unbounded::<DecMsg>();
        let (viz_tx, viz_rx) = unbounded::<VizCmd>();
        let dec_thread = decoder_thread::spawn(dec_rx_cmd, dec_tx.clone(), dmsg_tx);
        let vsink = sink.clone();
        let viz_thread = viz::spawn(shared.clone(), viz_rx, Arc::new(move |batch| vsink(PlayerEvent::Viz(batch))));
        let view2 = view.clone();
        let (self_tx, dec_tx2, viz_tx2) = (tx.clone(), dec_tx.clone(), viz_tx.clone());
        let engine = std::thread::Builder::new()
            .name("riff-engine".into())
            .spawn(move || {
                // `is_alive()` turns false however this thread ends.
                struct Alive(Arc<View>);
                impl Drop for Alive {
                    fn drop(&mut self) {
                        self.0.alive.store(false, Ordering::Release);
                    }
                }
                let _alive = Alive(view2.clone());
                decoder_thread::raise_priority();
                let (audio_tx, audio_rx) = bounded::<AudioEvent>(256);
                let (fault_tx, fault_rx) = unbounded::<OutputError>();
                let (dev_tx, dev_rx) = bounded::<DeviceEvent>(16);
                #[cfg(windows)]
                let _watcher = match opts.backend {
                    OutputBackend::Wasapi => output::wasapi::DeviceWatcher::new(dev_tx).ok(),
                    _ => None,
                };
                #[cfg(not(windows))]
                drop(dev_tx);
                let _ = dec_tx2.send(DecCmd::Settings {
                    gapless: opts.audio.gapless,
                    crossfade_ms: opts.audio.crossfade_ms,
                });
                let now = Instant::now();
                let mut ctl = Ctl {
                    view: view2,
                    resolver,
                    sink,
                    backend: opts.backend,
                    st: PlayerState::default(),
                    queue: Vec::new(),
                    queue_dirty: false,
                    eq: opts.eq,
                    hp: None,
                    hp_strength: 1.0,
                    hp_bass: 1.0,
                    hp_cache: None,
                    auto_on: true,
                    auto_strength: 1.0,
                    crossfeed: CrossfeedLevel::Off,
                    ctx_token: 0,
                    ending_notified: None,
                    resume_on_extend: None,
                    audio: opts.audio,
                    order: Vec::new(),
                    order_pos: 0,
                    cur: None,
                    spliced: VecDeque::new(),
                    upcoming: None,
                    replaced: VecDeque::new(),
                    pending_start: None,
                    pending_open: None,
                    retry_open: None,
                    open_token: 0,
                    open_timeout: OPEN_TIMEOUT,
                    timeout_streak: 0,
                    stall_seq: None,
                    sync_waiters: Vec::new(),
                    missing_reported: std::collections::HashSet::new(),
                    out: None,
                    self_tx,
                    dec_tx: dec_tx2,
                    viz_tx: viz_tx2,
                    audio_tx,
                    fault_tx,
                    epoch: 0,
                    next_seq: 1,
                    rng: (now_ms() as u64) | 1,
                    reopen_at: None,
                    resume_at: None,
                    fault_at: None,
                    pause_release_at: None,
                    pause_release: PAUSE_RELEASE,
                    deferred_emit: None,
                    devices_emit_at: None,
                    last_emit: now,
                    ctl_drops: 0,
                    fault_retries: 0,
                    fail_streak: 0,
                    preopen_failed: VecDeque::new(),
                };
                ctl.publish();
                // A panic while handling a command / event must not kill the transport: recover
                // (output closed, paused at the heard position, error reported) and go on. Ten
                // panics within ten seconds mean it cannot recover: give up (`is_alive()` → false).
                let mut recent: VecDeque<Instant> = VecDeque::new();
                loop {
                    match catch_unwind(AssertUnwindSafe(|| ctl.run(&rx, &dmsg_rx, &audio_rx, &fault_rx, &dev_rx))) {
                        Ok(()) => break, // shutdown
                        Err(p) => {
                            let msg = panic_text(p.as_ref());
                            log::error!("engine thread panicked: {msg}; recovering");
                            if catch_unwind(AssertUnwindSafe(|| ctl.recover_from_panic(&msg))).is_err() {
                                log::error!("engine thread: recovery panicked as well");
                                ctl.out = None; // dropping the stream stops its thread and frees the device
                            }
                            let t = Instant::now();
                            recent.push_back(t);
                            while recent.front().is_some_and(|f| t.duration_since(*f) > Duration::from_secs(10)) {
                                recent.pop_front();
                            }
                            if recent.len() >= 10 {
                                log::error!("engine thread: {} panics in 10 s — giving up", recent.len());
                                break;
                            }
                        }
                    }
                }
                if catch_unwind(AssertUnwindSafe(|| ctl.shutdown())).is_err() {
                    log::error!("engine thread: shutdown panicked");
                }
            })
            .expect("spawn engine thread");
        let guard = Arc::new(Guard { tx: tx.clone(), dec_tx, viz_tx, threads: Mutex::new(vec![engine, dec_thread, viz_thread]) });
        Player { tx, view, _guard: guard }
    }

    fn send(&self, c: Cmd) {
        let _ = self.tx.send(c);
    }

    /// Current state with a fresh position (`position` sampled now, `position_at` = now).
    pub fn state(&self) -> PlayerState {
        let mut s = self.view.state.lock().clone();
        if let Some(p) = self.position_now(s.status) {
            s.position = p.min(if s.duration > 0.0 { s.duration } else { f64::MAX });
            s.position_at = now_ms();
        }
        s
    }

    /// Heard position in seconds right now.
    pub fn position(&self) -> f64 {
        let s = self.view.state.lock();
        self.position_now(s.status).unwrap_or(s.position)
    }

    fn position_now(&self, status: PlaybackStatus) -> Option<f64> {
        let (ep, seq, pos, at, audible) = self.view.shared.heard();
        if ep != self.view.epoch.load(Ordering::Acquire) || seq != self.view.seq.load(Ordering::Acquire) {
            return None;
        }
        let mut p = pos;
        if status == PlaybackStatus::Playing && audible {
            p += ((now_ms() - at).max(0) as f64 / 1000.0).min(0.5);
        }
        Some(p)
    }

    pub fn eq(&self) -> EqState {
        self.view.eq.lock().clone()
    }

    pub fn audio_settings(&self) -> AudioSettings {
        self.view.audio.lock().clone()
    }

    pub fn play_context(&self, ctx: PlayContext) {
        self.send(Cmd::PlayContext(ctx))
    }
    pub fn toggle_play(&self) {
        self.send(Cmd::Toggle)
    }
    pub fn play(&self) {
        self.send(Cmd::Play)
    }
    pub fn pause(&self) {
        self.send(Cmd::Pause)
    }
    pub fn stop(&self) {
        self.send(Cmd::Stop)
    }
    pub fn next(&self) {
        self.send(Cmd::Next)
    }
    /// Play entry `index` of `PlayerState::up_next` now (it must still be `track`, else nothing
    /// happens — the list moved on). A context track: the play order jumps there (the tracks
    /// before it are passed over as if skipped, `prev` goes back through them; the queue stays).
    /// A queue entry: it plays and leaves the queue, the rest of the queue stays.
    pub fn play_up_next(&self, index: usize, track: TrackId) {
        self.send(Cmd::PlayUpNext { index, track })
    }
    pub fn prev(&self) {
        self.send(Cmd::Prev)
    }
    pub fn seek(&self, seconds: f64) {
        self.send(Cmd::Seek(seconds))
    }
    pub fn set_volume(&self, volume01: f32) {
        self.send(Cmd::Volume(volume01))
    }
    pub fn set_muted(&self, muted: bool) {
        self.send(Cmd::Muted(muted))
    }
    pub fn set_shuffle(&self, on: bool) {
        self.send(Cmd::Shuffle(on))
    }
    pub fn set_repeat(&self, mode: RepeatMode) {
        self.send(Cmd::Repeat(mode))
    }
    pub fn set_stop_after_current(&self, on: bool) {
        self.send(Cmd::StopAfterCurrent(on))
    }
    pub fn set_queue(&self, ids: Vec<TrackId>) {
        self.send(Cmd::SetQueue(ids))
    }
    pub fn play_next(&self, ids: Vec<TrackId>) {
        self.send(Cmd::EditQueue(QueueEdit::Insert { at: QueueGap::Front, ids }, None))
    }
    pub fn enqueue(&self, ids: Vec<TrackId>) {
        self.send(Cmd::EditQueue(QueueEdit::Insert { at: QueueGap::End, ids }, None))
    }
    /// The reply describes exactly what this command changed, even if another edit follows it.
    pub fn edit_queue(&self, edit: QueueEdit) -> Result<QueueEditResult, crossbeam_channel::RecvError> {
        let (tx, rx) = bounded(1);
        self.send(Cmd::EditQueue(edit, Some(tx)));
        rx.recv()
    }
    pub fn set_eq(&self, eq: EqState) {
        self.send(Cmd::Eq(eq))
    }
    /// Headphone correction profile (`None` = off). Applied per channel after ReplayGain, before
    /// the auto-EQ and the user EQ; coefficient changes are crossfaded (A/B toggles are click-free).
    pub fn set_headphone_eq(&self, eq: Option<ParametricEq>) {
        self.send(Cmd::Headphone(eq))
    }
    /// `strength` 0..1 scales every headphone filter gain; `bass_strength` 0..1 additionally scales
    /// filters below 200 Hz (keep some of the headphone's own bass). Defaults 1.0 / 1.0.
    pub fn set_headphone_strength(&self, strength: f32, bass_strength: f32) {
        self.send(Cmd::HeadphoneStrength(strength, bass_strength))
    }
    /// Per-track auto-EQ (`TrackSource::auto_eq`) on/off. Default on.
    pub fn set_auto_eq_enabled(&self, on: bool) {
        self.send(Cmd::AutoEqEnabled(on))
    }
    /// Per-track auto-EQ strength 0..1 (scales the band gains). Default 1.0.
    pub fn set_auto_eq_strength(&self, strength: f32) {
        self.send(Cmd::AutoEqStrength(strength))
    }
    /// Headphone crossfeed (stereo devices only; click-free, level-neutral). Default off.
    pub fn set_crossfeed(&self, level: CrossfeedLevel) {
        self.send(Cmd::Crossfeed(level))
    }
    /// Answer to `PlayerEvent::ContextEnding { token }`: append `ids` (those not in the context
    /// yet) to the playing context and continue with them; `name` replaces the context's
    /// `source_name`. Ignored when the context changed meanwhile (stale token). If playback already
    /// ran off the end of the context it restarts with the first appended track.
    pub fn extend_context(&self, token: u64, ids: Vec<TrackId>, name: Option<String>) {
        self.send(Cmd::ExtendContext { token, ids, name })
    }
    /// The resolver's answer changed for tracks that are playing or already queued in the decoder
    /// (ReplayGain measured, auto-EQ override edited …): resolve them again and apply the new
    /// gain / auto-EQ now (ramped ~10 ms) instead of from the next track on.
    pub fn refresh_current_source(&self) {
        self.send(Cmd::RefreshSources)
    }
    /// Re-opens the output if device or mode changed.
    pub fn set_audio_settings(&self, s: AudioSettings) {
        self.send(Cmd::Audio(s))
    }
    pub fn set_viz_enabled(&self, on: bool) {
        self.send(Cmd::Viz(on))
    }
    /// Session restore: context/queue/modes/volume + current track loaded paused at `position`.
    pub fn restore(&self, state: PlayerState) {
        self.send(Cmd::Restore(state))
    }
    /// Enumerate output devices (blocking COM call, ~10–100 ms; call from a worker thread).
    pub fn list_output_devices(&self) -> Vec<OutputDevice> {
        output::list_output_devices()
    }
    /// Underruns since the player was created: `(events, device frames of silence)`. An event is
    /// the ring running dry in the middle of a stream — the producer (decoder thread) fell behind.
    /// The end of a stream, pause and seek do not count.
    pub fn underruns(&self) -> (u64, u64) {
        (self.view.shared.underruns.load(Ordering::Relaxed), self.view.shared.underrun_frames.load(Ordering::Relaxed))
    }
    /// True while the engine thread is running. It survives panics in command / event handling
    /// (it recovers: paused at the heard position, `PlayerEvent::Error`), so this only turns false
    /// after `shutdown()` / drop, or if the thread could not recover (ten panics within ten
    /// seconds). A dead engine ignores every command: build a new `Player` and `restore` the last
    /// state (plus EQ / audio settings / headphone settings, which the app owns anyway).
    pub fn is_alive(&self) -> bool {
        self.view.alive.load(Ordering::Acquire)
    }
    /// Liveness probe: does the engine thread answer within `timeout`? Unlike `sync()` it does
    /// not wait for a source that is still being opened. False when the thread is dead or stuck
    /// (the resolver or the event sink blocking it for longer than `timeout`).
    pub fn is_responsive(&self, timeout: Duration) -> bool {
        if !self.is_alive() {
            return false;
        }
        let (tx, rx) = bounded(1);
        self.send(Cmd::Ping(tx));
        rx.recv_timeout(timeout).is_ok()
    }
    /// Block until all previously sent commands were processed and the track they started (if
    /// any) has been opened or has failed (tests / CLI). Gives up after 30 s.
    pub fn sync(&self) {
        let (tx, rx) = bounded(1);
        self.send(Cmd::Sync(tx));
        let _ = rx.recv_timeout(Duration::from_secs(30));
    }
    /// Stop the engine for good: fade out what is playing (no cut waveform → no pop in exclusive
    /// mode), release the device, end the threads. Blocks ≤ ~0.1 s (2 s at worst). Dropping the
    /// last handle does the same; call this at app exit, where handles may never be dropped.
    pub fn shutdown(&self) {
        self.send(Cmd::Shutdown);
        let t0 = Instant::now();
        while self.is_alive() && t0.elapsed() < Duration::from_secs(2) {
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    /// Device-callback timing of the output stream (diagnostics): how long a period takes on the
    /// audio thread, the longest gap between device wake-ups, buffer / period sizes.
    pub fn render_stats(&self) -> RenderStats {
        self.view.shared.cb.snapshot()
    }

    /// Diagnostics (tests, `riff-play`): shorten the timeouts — user-initiated open, release of
    /// the device after a pause (default 3 min), open of the next track.
    #[doc(hidden)]
    pub fn debug_tune(&self, open_timeout: Option<Duration>, pause_release: Option<Duration>, next_open_timeout: Option<Duration>) {
        self.send(Cmd::Tune { open_timeout, pause_release, next_open_timeout })
    }

    /// Diagnostics (`riff-play`): make the running WASAPI stream fail on its next period exactly
    /// like an unplugged device (`AUDCLNT_E_DEVICE_INVALIDATED`): fault → paused at the heard
    /// position → automatic reopen. Nothing happens with the null output or while no stream is open
    /// (the request then hits the next stream that opens).
    #[doc(hidden)]
    pub fn debug_inject_device_fault(&self) {
        self.view.shared.inject_fault.store(true, Ordering::Release);
    }

    #[cfg(test)]
    fn tune(&self, open_timeout: Option<Duration>, pause_release: Option<Duration>, next_open_timeout: Option<Duration>) {
        self.debug_tune(open_timeout, pause_release, next_open_timeout)
    }

    #[cfg(test)]
    fn inject_panic(&self) {
        self.send(Cmd::Panic)
    }
}

// =============================================================================================
// Engine thread

#[derive(Debug, Clone, Copy, PartialEq)]
enum Origin {
    /// Position in the play order (`order`).
    Context(usize),
    Queue(QueueKey),
    /// Repeat-one replay: no queue/context advance.
    Same,
    /// Not part of the context (restored track that is no longer in it).
    Single,
}

#[derive(Clone)]
struct Entry {
    seq: u64,
    track_id: TrackId,
    origin: Origin,
    src: TrackSource,
    info: Option<SourceInfo>,
    started: bool,
}

struct OutSlot {
    stream: Box<dyn OutputStream>,
    ctl: Producer<OutCmd>,
    fmt: OpenedFormat,
}

/// The current track's decoder is being opened on a helper thread (`Ctl::start`).
struct PendingOpen {
    token: u64,
    /// Where to start (a seek while loading moves it).
    pos: f64,
    attempts: u32,
    /// An automatic resume (after a device fault / stalled stream): if it fails, stay on this
    /// track instead of skipping on.
    stay: bool,
    deadline: Instant,
}

/// Which step of playing a source failed (wording + kind of the error).
#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Open,
    Timeout,
    Stream,
    Stall,
}

struct Ctl {
    view: Arc<View>,
    resolver: Arc<dyn TrackResolver>,
    sink: EventSink,
    backend: OutputBackend,
    st: PlayerState,
    queue: Vec<QueueEntry>,
    /// Rebuild the two wire arrays only after an edit or consumption, including for large queues.
    queue_dirty: bool,
    eq: EqState,
    /// Headphone correction profile + strength / bass strength.
    hp: Option<ParametricEq>,
    hp_strength: f32,
    hp_bass: f32,
    /// `HpParams` for the current profile at a device rate (building one samples its response).
    hp_cache: Option<(f64, HpParams)>,
    auto_on: bool,
    auto_strength: f32,
    crossfeed: CrossfeedLevel,
    /// Identity of the playing context (bumped by play_context / restore) for `extend_context`.
    ctx_token: u64,
    /// `ContextEnding` was already fired for this decoder-side last item (its seq).
    ending_notified: Option<u64>,
    /// Playback ran off the end of the context while auto-continue was on: an `extend_context`
    /// arriving shortly after resumes with the first appended track.
    resume_on_extend: Option<Instant>,
    audio: AudioSettings,
    order: Vec<usize>,
    order_pos: usize,
    cur: Option<Entry>,
    spliced: VecDeque<Entry>,
    upcoming: Option<Entry>,
    /// Items that were announced to the decoder and then replaced by a newer announcement, with
    /// the epoch they belonged to. The decoder may have spliced one a moment before the
    /// replacement reached it; its `Spliced` message is then still on the way (see `dec_msg`).
    replaced: VecDeque<(u32, Entry)>,
    /// Current track is selected but not loaded (restore / device lost): start here on play.
    pending_start: Option<f64>,
    /// Current track is being opened (`PlayerState::loading`).
    pending_open: Option<PendingOpen>,
    /// The pending open (this token) found the opener saturated: request it again at this time.
    retry_open: Option<(Instant, u64)>,
    open_token: u64,
    open_timeout: Duration,
    /// User-initiated opens that timed out in a row (two → stop skipping).
    timeout_streak: u32,
    /// This item's stream stalled (network): when its buffered audio has played out (`Ended`),
    /// pause there instead of moving on.
    stall_seq: Option<u64>,
    /// `sync()` callers waiting for the pending open.
    sync_waiters: Vec<Sender<()>>,
    /// Context / queue tracks the resolver did not know (reported once per context).
    missing_reported: std::collections::HashSet<TrackId>,
    out: Option<OutSlot>,
    /// This thread's own command channel (opener results come back through it).
    self_tx: Sender<Cmd>,
    dec_tx: Sender<DecCmd>,
    viz_tx: Sender<VizCmd>,
    audio_tx: Sender<AudioEvent>,
    fault_tx: Sender<OutputError>,
    epoch: u32,
    next_seq: u64,
    rng: u64,
    reopen_at: Option<Instant>,
    /// Playback was interrupted by a device fault / stalled stream: try to resume at this time
    /// (bounded retries).
    resume_at: Option<Instant>,
    /// When a device fault interrupted playback (cleared by the next user transport command and
    /// when audio is heard again) — see `waiting_for_device`.
    fault_at: Option<Instant>,
    /// Paused with the device open: release it at this time.
    pause_release_at: Option<Instant>,
    pause_release: Duration,
    /// A throttled `StateChanged` (volume drag) is due at this time.
    deferred_emit: Option<Instant>,
    /// Debounced PlayerEvent::DevicesChanged after WASAPI endpoint callbacks.
    devices_emit_at: Option<Instant>,
    last_emit: Instant,
    /// Renderer commands dropped because its queue was full (logged, rate-limited).
    ctl_drops: u32,
    fault_retries: u32,
    fail_streak: u32,
    /// Announced next tracks that could not be opened, as (seq of the item they were to follow,
    /// track): `next` from that item steps over them instead of opening — and reporting — the
    /// same missing file a second time. A short ring, newest last.
    preopen_failed: VecDeque<(u64, TrackId)>,
}

impl Ctl {
    /// The event loop. Returns on shutdown; a panic propagates to the caller, which recovers and
    /// calls it again.
    fn run(
        &mut self,
        rx: &Receiver<Cmd>,
        dmsg: &Receiver<DecMsg>,
        audio: &Receiver<AudioEvent>,
        faults: &Receiver<OutputError>,
        dev: &Receiver<DeviceEvent>,
    ) {
        loop {
            self.flush_sync();
            let next_timer = [
                self.reopen_at,
                self.resume_at,
                self.pause_release_at,
                self.deferred_emit,
                self.devices_emit_at,
                self.pending_open.as_ref().map(|p| p.deadline),
                self.retry_open.map(|r| r.0),
            ]
            .into_iter()
            .flatten()
            .min();
            let timeout = next_timer.map_or(Duration::from_secs(3600), |t| t.saturating_duration_since(Instant::now()));
            select! {
                recv(rx) -> m => match m {
                    Ok(Cmd::Shutdown) | Err(_) => return,
                    Ok(c) => self.command(c),
                },
                recv(audio) -> m => if let Ok(e) = m {
                    // The decoder reports a splice before the spliced item can become audible,
                    // but the two channels are not ordered against each other: with both ready
                    // (this thread was busy, e.g. reopening the device) `select!` may hand over
                    // `Heard` first — for an item this thread has not been told about yet, so
                    // the track change would be lost. Decoder messages first.
                    while let Ok(m) = dmsg.try_recv() {
                        self.dec_msg(m);
                    }
                    self.audio_event(e)
                },
                recv(dmsg) -> m => if let Ok(m) = m { self.dec_msg(m) },
                recv(faults) -> m => if let Ok(f) = m { self.fault(f) },
                recv(dev) -> m => match m {
                    Ok(DeviceEvent::DefaultChanged) => {
                        self.devices_emit_at = Some(Instant::now() + Duration::from_millis(250));
                        if self.follows_default() {
                            self.reopen_at = Some(Instant::now() + Duration::from_millis(400));
                        } else if self.audio.device_id.is_none() && (self.resume_at.is_some() || self.waiting_for_device()) {
                            // Lost the device, Windows picked a new default: resume there soon.
                            self.resume_at = Some(Instant::now() + Duration::from_millis(400));
                        }
                    }
                    Ok(DeviceEvent::Activated) => {
                        self.devices_emit_at = Some(Instant::now() + Duration::from_millis(250));
                        // An endpoint came (back) to life — the DAC was re-plugged / switched on
                        // again shortly after it took playback down: pick up where it stopped.
                        if self.waiting_for_device() {
                            self.resume_at = Some(Instant::now() + Duration::from_millis(400));
                        }
                    }
                    Ok(DeviceEvent::ListChanged) => {
                        self.devices_emit_at = Some(Instant::now() + Duration::from_millis(250));
                    }
                    Err(_) => {}
                },
                default(timeout) => self.timers(),
            }
        }
    }

    /// `sync()` returns once nothing is pending any more.
    fn flush_sync(&mut self) {
        if self.pending_open.is_none() {
            for w in self.sync_waiters.drain(..) {
                let _ = w.send(());
            }
        }
    }

    fn timers(&mut self) {
        let now = Instant::now();
        if self.deferred_emit.is_some_and(|t| t <= now) {
            self.emit_state();
        }
        if self.devices_emit_at.is_some_and(|t| t <= now) {
            self.devices_emit_at = None;
            self.emit(PlayerEvent::DevicesChanged);
        }
        if self.retry_open.is_some_and(|(t, _)| t <= now) {
            let (_, token) = self.retry_open.take().expect("checked above");
            if self.pending_open.as_ref().is_some_and(|p| p.token == token && p.deadline > now) {
                self.request_open(token);
            }
        }
        if self.pending_open.as_ref().is_some_and(|p| p.deadline <= now) {
            // The late result is dropped when it arrives (its token is no longer pending).
            let po = self.pending_open.take().expect("checked above");
            if let Some(cur) = self.cur.clone() {
                self.timeout_streak += 1;
                let cause = anyhow::Error::new(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    format!("the source did not open within {} s", self.open_timeout.as_secs_f32()),
                ));
                let err = self.source_error(cur.track_id, &cur.src.path, &cause, Phase::Timeout);
                self.report(err);
                self.open_failed(&cur, po, true);
            }
        }
        if self.reopen_at.is_some_and(|t| t <= now) {
            self.reopen_at = None;
            if self.follows_default() {
                self.reopen_output();
            }
        }
        if self.resume_at.is_some_and(|t| t <= now) {
            self.resume_at = None;
            let resumable = self.st.status == PlaybackStatus::Paused && self.pending_start.is_some() && self.out.is_none();
            if let (true, Some(c)) = (resumable, self.cur.clone()) {
                log::info!("player: resuming after a device fault / stalled stream (attempt {})", self.fault_retries);
                self.clear_error(); // a failed attempt reports a fresh one
                let pos = self.pending_start.unwrap_or(0.0);
                self.start_with(c.track_id, c.origin, pos, true, false, 0, true);
            }
        }
        if self.pause_release_at.is_some_and(|t| t <= now) {
            self.pause_release_at = None;
            if self.st.status == PlaybackStatus::Paused && self.out.is_some() && self.pending_open.is_none() {
                // Exclusive mode keeps every other application silent, and any open stream keeps
                // Windows from sleeping: let go of the device; `play` reopens at this position.
                let pos = self.pending_start.unwrap_or_else(|| self.heard_position());
                log::info!("player: paused for {:?} — releasing the output device", self.pause_release);
                self.close_output();
                self.epoch += 1;
                let _ = self.dec_tx.send(DecCmd::Stop { epoch: self.epoch });
                self.spliced.clear();
                self.upcoming = None;
                if let Some(c) = self.cur.as_mut() {
                    c.info = None;
                }
                self.pending_start = Some(pos);
                self.st.position = pos;
                self.emit_state();
            }
        }
    }

    // ---- helpers -------------------------------------------------------------------------

    /// The app's sink runs foreign code on this thread: a panic inside it is the app's bug, not
    /// a reason to stop playback — log it and go on.
    fn emit(&self, e: PlayerEvent) {
        if let Err(p) = catch_unwind(AssertUnwindSafe(|| (self.sink)(e))) {
            log::error!("player: the event sink panicked: {}", panic_text(p.as_ref()));
        }
    }

    /// Resolver call (foreign code as well): a panic counts as "not found".
    fn resolve(&self, id: TrackId) -> Option<TrackSource> {
        safe_resolve(self.resolver.as_ref(), id)
    }

    fn report(&mut self, e: PlayerError) {
        log::warn!("player: {e}");
        self.st.last_error = Some(e.message.clone());
        self.st.last_error_kind = Some(e.kind);
        self.st.last_error_track_id = e.track_id;
        self.st.last_error_path = e.path.clone();
        self.emit(PlayerEvent::Error(e));
    }

    fn clear_error(&mut self) {
        self.st.last_error = None;
        self.st.last_error_kind = None;
        self.st.last_error_track_id = None;
        self.st.last_error_path = None;
    }

    /// A source failed to open / play: kind + short message (UI language); the cause chain is `detail`.
    fn source_error(&self, track: TrackId, path: &Path, cause: &anyhow::Error, phase: Phase) -> PlayerError {
        use PlayerErrorKind as K;
        let remote = is_scheme_path(path);
        let (kind, message) = match phase {
            Phase::Open => match source_error_kind(cause) {
                Some(SourceErrorKind::NotFound) => (K::FileNotFound, tr("player.openNotFound", "Couldn't open: file not found")),
                Some(SourceErrorKind::NoDecoder) => (K::Unsupported, tr("player.openNeedsFfmpeg", "Couldn't open: this format needs ffmpeg")),
                Some(SourceErrorKind::Unsupported) => (K::Unsupported, tr("player.openUnsupported", "Couldn't open: unsupported format")),
                Some(SourceErrorKind::Network) if remote => (K::Network, tr("player.openNoConnection", "Couldn't open: no connection to the source")),
                Some(SourceErrorKind::Network) => (K::Other, tr("player.openFileNotResponding", "Couldn't open: the file is not responding")),
                None if remote => (K::Other, tr("player.openSourceFailed", "Couldn't open the source")),
                None => (K::Other, tr("player.openFileFailed", "Couldn't open the file")),
            },
            Phase::Timeout if remote => (K::Network, tr("player.openSourceNotResponding", "Couldn't open: the source is not responding")),
            Phase::Timeout => (K::Other, tr("player.openFileNotResponding", "Couldn't open: the file is not responding")),
            Phase::Stream => (K::Decode, tr("player.decodeError", "Decoding error: the file is damaged")),
            Phase::Stall => (K::Network, tr("player.streamStalled", "The stream broke off: no connection to the source")),
        };
        PlayerError { kind, track_id: Some(track), path: Some(path.display().to_string()), message, detail: format!("{cause:#}") }
    }

    fn device_error(&self, e: OutputError, opening: bool) -> PlayerError {
        use PlayerErrorKind as K;
        let message = e.hint.unwrap_or_else(|| match e.kind {
            K::DeviceBusy => tr("player.deviceBusy", "The output device is used by another application"),
            K::DeviceLost => tr("player.deviceLost", "The output device is disconnected"),
            K::DeviceFormat => tr("player.deviceFormat", "The output device doesn't support the required format"),
            _ if opening => tr("player.deviceOpenFailed", "Couldn't open the output device"),
            _ => tr("player.deviceError", "Output device error"),
        });
        PlayerError { kind: e.kind, track_id: None, path: None, message, detail: e.detail }
    }

    fn heard_position(&self) -> f64 {
        let Some(cur) = &self.cur else { return self.st.position };
        if self.pending_start.is_some() {
            return self.st.position;
        }
        let (ep, seq, pos, at, audible) = self.view.shared.heard();
        if ep == self.epoch && seq == cur.seq {
            let mut p = pos;
            if self.st.status == PlaybackStatus::Playing && audible {
                p += ((now_ms() - at).max(0) as f64 / 1000.0).min(0.5);
            }
            p
        } else {
            self.st.position
        }
    }

    fn eq_effective(&self) -> bool {
        self.eq.enabled && (self.eq.preamp != 0.0 || self.eq.bands.iter().any(|b| *b != 0.0))
    }

    /// Effective headphone filters (strength-scaled); empty when off.
    fn hp_filters(&self) -> Vec<PeqFilter> {
        self.hp.as_ref().map_or_else(Vec::new, |eq| scaled_filters(eq, self.hp_strength, self.hp_bass))
    }

    fn out_rate(&self) -> f64 {
        self.out.as_ref().map_or(48000.0, |o| o.fmt.rate as f64)
    }

    /// Headphone bank at `fs` (cached until the profile / strength changes).
    fn hp_params(&mut self, fs: f64) -> HpParams {
        match self.hp_cache {
            Some((rate, p)) if rate == fs => p,
            _ => {
                let p = HpParams::from_filters(&self.hp_filters(), fs);
                self.hp_cache = Some((fs, p));
                p
            }
        }
    }

    fn auto_of<'a>(&self, src: &'a TrackSource) -> Option<(&'a AutoEq, f32)> {
        src.auto_eq
            .as_ref()
            .filter(|a| self.auto_on && (a.fixed || self.auto_strength > 0.0))
            .map(|a| (a, if a.fixed { 1.0 } else { self.auto_strength }))
    }

    /// Auto-EQ bank + combined headroom for `src` at the current device rate.
    fn corr(&mut self, src: &TrackSource) -> TrackCorr {
        let fs = self.out_rate();
        let hp = self.hp_params(fs);
        let auto = self.auto_of(src);
        if hp.is_flat() && auto.is_none() {
            return TrackCorr::OFF;
        }
        correction(&hp, auto, fs)
    }

    /// Any correction stage audible for `src` (→ not bit-perfect).
    fn corr_effective(&self, src: &TrackSource) -> bool {
        let hp_on = self.hp_filters().iter().any(|f| f.gain_db.abs() >= 1e-6);
        hp_on || self.auto_of(src).is_some_and(|(a, _)| a.bands_db.iter().any(|b| b.abs() >= 1e-6) || a.preamp_db < 0.0)
    }

    fn rg_gain(&self, src: &TrackSource) -> f32 {
        let rg = RgInfo {
            track_gain: src.rg_track_gain,
            album_gain: src.rg_album_gain,
            track_peak: src.rg_track_peak,
            album_peak: src.rg_album_peak,
        };
        replaygain_gain(
            self.audio.replay_gain,
            self.audio.rg_preamp,
            self.audio.rg_preamp_no_tags,
            self.audio.rg_prevent_clip,
            &rg,
            // album shuffle plays albums in order → "auto" keeps the album gain
            self.st.shuffle && self.audio.shuffle_mode != ShuffleMode::Albums,
        )
    }

    fn item(&mut self, e: &Entry) -> Item {
        Item {
            seq: e.seq,
            path: e.src.path.clone(),
            start: e.src.cue_start.unwrap_or(0.0),
            end: e.src.cue_end,
            rg: self.rg_gain(&e.src),
            corr: self.corr(&e.src),
            album: e.src.album_id,
        }
    }

    fn output_info(&self) -> Option<OutputInfo> {
        let o = self.out.as_ref()?;
        let bit_perfect = match self.cur.as_ref().and_then(|c| c.info.as_ref().map(|i| (c, i))) {
            Some((c, info)) => {
                o.fmt.mode == OutputMode::Exclusive
                    && info.exact
                    && info.sample_rate == o.fmt.rate
                    && info.channels <= o.fmt.channels
                    // The pipeline is f32 (exact for ≤ 24-bit integers) and the device container
                    // must hold every source bit.
                    && info.bits.is_none_or(|b| b <= o.fmt.sample.valid_bits().min(24))
                    && !self.eq_effective()
                    && !self.corr_effective(&c.src)
                    && !(self.crossfeed != CrossfeedLevel::Off && o.fmt.channels == 2)
                    && self.rg_gain(&c.src) == 1.0
                    && volume_gain(self.st.volume, self.st.muted) == 1.0
            }
            None => false,
        };
        Some(OutputInfo {
            device_id: o.fmt.device_id.clone(),
            device_name: o.fmt.device_name.clone(),
            mode: o.fmt.mode,
            sample_rate: o.fmt.rate,
            bit_depth: o.fmt.sample.valid_bits(),
            bit_perfect,
        })
    }

    /// Publish the snapshot (no event).
    fn publish(&mut self) {
        if self.queue_dirty {
            self.st.queue.clear();
            self.st.queue.extend(self.queue.iter().map(|e| e.track));
            self.st.queue_keys.clear();
            self.st.queue_keys.extend(self.queue.iter().map(|e| e.key));
            self.queue_dirty = false;
        }
        self.st.position = self.heard_position();
        self.st.position_at = now_ms();
        self.st.output = self.output_info();
        self.st.loading = self.pending_open.is_some();
        if let Some(ctx) = self.st.context.as_mut() {
            if let Some(&i) = self.order.get(self.order_pos) {
                ctx.index = i;
            }
        }
        self.st.up_next = self.up_next();
        *self.view.state.lock() = self.st.clone();
        self.view.epoch.store(self.epoch, Ordering::Release);
        self.view.seq.store(self.cur.as_ref().map_or(u64::MAX, |c| c.seq), Ordering::Release);
    }

    fn emit_state(&mut self) {
        self.deferred_emit = None;
        self.last_emit = Instant::now();
        self.publish();
        self.emit(PlayerEvent::StateChanged(self.st.clone()));
    }

    /// Wheel and slider writes update the snapshot immediately. Keep the same deadline through
    /// the burst so the UI gets the latest value even when no more writes arrive.
    fn emit_state_throttled(&mut self) {
        let due = self.last_emit + VOLUME_EVENT_GAP;
        if Instant::now() >= due {
            self.emit_state();
        } else {
            self.publish();
            self.deferred_emit = Some(due);
        }
    }

    fn out_cmd(&mut self, c: OutCmd) {
        if let Some(o) = self.out.as_mut() {
            if o.ctl.push(c).is_err() {
                // The renderer drains this queue every period (≈ 10 ms); full means it is not
                // running. Nothing to retry here, but never silently: a lost `Flush` would leave
                // the old audio playing.
                self.ctl_drops += 1;
                if self.ctl_drops.is_power_of_two() {
                    log::warn!("player: renderer command queue full — {} command(s) dropped so far (last: {})", self.ctl_drops, out_cmd_name(&c));
                }
            }
        }
    }

    fn follows_default(&self) -> bool {
        self.audio.device_id.is_none() && self.audio.mode == OutputMode::Shared && self.out.is_some()
    }

    /// Playback was taken down by a device fault a moment ago and is still parked there: a
    /// device (re)appearing now may resume it. Bounded in time — music must not start by itself
    /// when the DAC is plugged back in an hour later.
    fn waiting_for_device(&self) -> bool {
        self.fault_at.is_some_and(|t| t.elapsed() < DEVICE_WAIT)
            && self.st.status == PlaybackStatus::Paused
            && self.pending_start.is_some()
            && self.out.is_none()
            && self.pending_open.is_none()
    }

    // ---- order / next computation ----------------------------------------------------------

    fn rebuild_order(&mut self) {
        let old = std::mem::take(&mut self.order);
        self.build_order();
        // Items already handed to the decoder keep pointing at the same context track.
        let remap = |o: &mut Origin, order: &[usize]| {
            if let Origin::Context(p) = *o {
                if let Some(np) = old.get(p).and_then(|ci| order.iter().position(|x| x == ci)) {
                    *o = Origin::Context(np);
                }
            }
        };
        for e in self.spliced.iter_mut().chain(self.upcoming.as_mut()) {
            remap(&mut e.origin, &self.order);
        }
    }

    fn build_order(&mut self) {
        let Some(ctx) = self.st.context.as_ref() else {
            self.order.clear();
            self.order_pos = 0;
            return;
        };
        let n = ctx.track_ids.len();
        let cur = ctx.index.min(n.saturating_sub(1));
        if self.st.shuffle && n > 0 {
            let mode = self.audio.shuffle_mode;
            let hints = match mode {
                ShuffleMode::Random => None,
                // foreign code: a panic in it means "no hints" (plain random shuffle)
                _ => catch_unwind(AssertUnwindSafe(|| self.resolver.shuffle_hints(&ctx.track_ids))).ok().flatten().filter(|h| h.len() == n),
            };
            let mut state = self.rng;
            let mut rand = || random(&mut state);
            let (order, pos) = match (mode, hints) {
                (ShuffleMode::Smart, Some(h)) => (shuffle::smart_order(&h, Some(cur), &mut rand), 0),
                (ShuffleMode::Albums, Some(h)) => shuffle::album_order(&h, Some(cur), &mut rand),
                _ => {
                    let mut rest: Vec<usize> = (0..n).filter(|&i| i != cur).collect();
                    for i in (1..rest.len()).rev() {
                        let j = (rand() % (i as u64 + 1)) as usize;
                        rest.swap(i, j);
                    }
                    (std::iter::once(cur).chain(rest).collect(), 0)
                }
            };
            self.rng = state;
            self.order = order;
            self.order_pos = pos;
        } else {
            self.order = (0..n).collect();
            self.order_pos = cur;
        }
        let pos = self.order_pos;
        if let Some(c) = self.cur.as_mut() {
            if matches!(c.origin, Origin::Context(_)) {
                c.origin = Origin::Context(pos);
            }
        }
    }

    fn ctx_track(&self, pos: usize) -> Option<TrackId> {
        let ctx = self.st.context.as_ref()?;
        ctx.track_ids.get(*self.order.get(pos)?).copied()
    }

    /// `PlayerState::up_next` with the origin of each entry: the tracks that follow the current
    /// one, walked exactly like `compute_next` walks them — the items the decoder already spliced
    /// (they play first, they are in its buffer), then the rest of the queue (at most
    /// `UP_NEXT_QUEUE_MAX` entries), then `UP_NEXT_LEN` tracks of the play order from the context
    /// position (wrapping with repeat all). Repeat-one / stop-after-current are left out (manual
    /// next ignores them; the UI shows a note). The order is fixed per context, so this is a
    /// promise: `next` and the natural track end play these, in this order.
    fn up_next_walk(&self) -> Vec<(TrackId, Origin)> {
        use riff_core::{UP_NEXT_LEN, UP_NEXT_QUEUE_MAX};
        let Some(cur) = self.cur.as_ref() else { return Vec::new() };
        let mut out = Vec::with_capacity(UP_NEXT_LEN + self.queue.len().min(UP_NEXT_QUEUE_MAX));
        let mut ctx_pos = match cur.origin {
            Origin::Context(p) => p,
            _ => self.order_pos,
        };
        let (mut queued, mut from_ctx) = (0, 0);
        for e in &self.spliced {
            match e.origin {
                Origin::Same => continue,
                Origin::Queue(_) => queued += 1,
                Origin::Context(p) => {
                    ctx_pos = p;
                    from_ctx += 1;
                }
                Origin::Single => {}
            }
            out.push((e.track_id, e.origin));
        }
        let n = self.order.len();
        let mut pending = self.unspliced_queue();
        while from_ctx < UP_NEXT_LEN {
            if let Some(e) = pending.next() {
                if queued >= UP_NEXT_QUEUE_MAX {
                    break; // a huge queue: what follows it is far away
                }
                queued += 1;
                out.push((e.track, Origin::Queue(e.key)));
                continue;
            }
            if n == 0 {
                break;
            }
            let np = if ctx_pos + 1 < n {
                ctx_pos + 1
            } else if self.st.repeat == RepeatMode::All {
                0
            } else {
                break;
            };
            let Some(t) = self.ctx_track(np) else { break };
            out.push((t, Origin::Context(np)));
            ctx_pos = np;
            from_ctx += 1;
        }
        out
    }

    fn up_next(&self) -> Vec<TrackId> {
        self.up_next_walk().into_iter().map(|(t, _)| t).collect()
    }

    /// The next item after a base (origin, track). `natural` = end of track (repeat-one and
    /// stop-after-current apply); manual next ignores them and discards buffered audio.
    fn compute_next(&self, base: Origin, base_track: Option<TrackId>, natural: bool) -> Option<(TrackId, Origin)> {
        if natural && self.st.stop_after_current {
            return None;
        }
        if natural && self.st.repeat == RepeatMode::One {
            return base_track.map(|t| (t, Origin::Same));
        }
        if let Some(e) = if natural { self.unspliced_queue().next() } else { self.queue.first() } {
            return Some((e.track, Origin::Queue(e.key)));
        }
        let n = self.order.len();
        if n == 0 {
            return None;
        }
        let p = match base {
            Origin::Context(p) => p,
            _ => self.order_pos,
        };
        let np = if p + 1 >= n {
            if self.st.repeat == RepeatMode::All {
                0
            } else {
                return None;
            }
        } else {
            p + 1
        };
        // A queued/single track interjected while the context sits at `p`: continue with p+1,
        // except when nothing from the context has played yet.
        self.ctx_track(np).map(|t| (t, Origin::Context(np)))
    }

    /// Auto-continue applies: running off the end of the context would stop playback for no
    /// other reason than "no more tracks".
    fn can_auto_continue(&self) -> bool {
        self.audio.auto_continue
            && !self.st.stop_after_current
            && self.st.repeat == RepeatMode::Off
            && self.st.context.as_ref().is_some_and(|c| !c.track_ids.is_empty())
    }

    fn apply_origin(&mut self, origin: Origin) {
        match origin {
            Origin::Queue(key) => { self.remove_queue_key(key); }
            Origin::Context(p) => self.order_pos = p,
            Origin::Same | Origin::Single => {}
        }
    }

    /// Announce the next item to the decoder, relative to the decoder's current item.
    fn announce_next(&mut self) {
        let base = match self.spliced.back().or(self.cur.as_ref()) {
            Some(b) => (b.seq, b.origin, b.track_id),
            None => return,
        };
        // Nothing is with the decoder yet (selected paused / still being opened): `start` /
        // `opened` announce once it is.
        if self.pending_start.is_some() || self.pending_open.is_some() {
            return;
        }
        if self.compute_next(base.1, Some(base.2), true).is_none()
            && self.can_auto_continue()
            && self.ending_notified != Some(base.0)
        {
            // The context ran out: let the app append more (answered via `extend_context`).
            self.ending_notified = Some(base.0);
            // The app reads `Player::state()` to answer: make sure it sees this context, not the
            // one before (we may be in the middle of starting a new context).
            self.publish();
            self.emit(PlayerEvent::ContextEnding { token: self.ctx_token });
        }
        let entry = self.pick_next(base.1, base.2);
        let item = entry.as_ref().map(|e| self.item(e));
        self.set_upcoming(entry);
        let _ = self.dec_tx.send(DecCmd::SetNext { after_seq: base.0, item });
    }

    /// Replace the announced next item. The one it replaces is remembered for a while: the
    /// decoder works ahead of this thread and may already have spliced it.
    fn set_upcoming(&mut self, entry: Option<Entry>) {
        if let Some(old) = self.upcoming.take() {
            if entry.as_ref().is_none_or(|e| e.seq != old.seq) {
                if self.replaced.len() >= 8 {
                    self.replaced.pop_front();
                }
                self.replaced.push_back((self.epoch, old));
            }
        }
        self.upcoming = entry;
    }

    /// The entry that follows (`origin`, `track`) at a natural track end. A track the library no
    /// longer knows (removed meanwhile; or the resolver failed) is skipped — reported once —
    /// instead of silently ending playback there.
    fn pick_next(&mut self, origin: Origin, track: TrackId) -> Option<Entry> {
        let (mut origin, mut track) = (origin, track);
        for _ in 0..50 {
            let (tid, o) = self.compute_next(origin, Some(track), true)?;
            if let Some(src) = self.resolve(tid) {
                let seq = match &self.upcoming {
                    Some(u) if u.track_id == tid && u.origin == o => u.seq,
                    _ => {
                        self.next_seq += 1;
                        self.next_seq
                    }
                };
                return Some(Entry { seq, track_id: tid, origin: o, src, info: None, started: false });
            }
            if self.missing_reported.insert(tid) {
                self.report(PlayerError {
                    kind: PlayerErrorKind::Other,
                    track_id: Some(tid),
                    path: None,
                    message: tr("player.trackMissing", "The track is not in the library"),
                    detail: format!("track {tid} is not in the library (skipped as the next track)"),
                });
            }
            match o {
                // a queue entry that cannot be played is dropped from the queue
                Origin::Queue(key) => { self.remove_queue_key(key); }
                Origin::Same => return None, // repeat-one of a track that is gone
                _ => (origin, track) = (o, tid),
            }
        }
        None
    }

    // ---- output lifecycle ------------------------------------------------------------------

    /// Close the device. Audio that is audible right now is faded out first (5 ms, in the
    /// renderer) and given time to leave the device buffer: a stream cut in the middle of the
    /// waveform pops — in exclusive mode straight into the DAC (stop, a manual skip to a track
    /// with another sample rate, a device / mode change). Costs nothing when nothing is audible
    /// (paused, the natural end of a track, a fade that already finished).
    fn close_output(&mut self) {
        if self.out.is_some() && self.view.shared.heard().4 {
            self.out_cmd(OutCmd::Pause);
            std::thread::sleep(SHUTDOWN_FADE);
        }
        self.drop_output();
    }

    /// Close the device at once (it failed, or its state is unknown after a panic).
    fn drop_output(&mut self) {
        self.pause_release_at = None;
        if let Some(o) = self.out.take() {
            o.stream.close();
            // The output thread is gone (joined): nothing is audible any more. (Otherwise the
            // flag keeps the dead stream's last value until the next stream renders.)
            self.view.shared.publish_heard(None, false);
            let _ = self.dec_tx.send(DecCmd::Detach);
            let _ = self.viz_tx.send(VizCmd::Detach);
        }
    }

    fn output_fits(&self, info: &SourceInfo) -> bool {
        let Some(o) = self.out.as_ref() else { return false };
        if o.fmt.mode != self.audio.mode {
            return false;
        }
        if let Some(id) = &self.audio.device_id {
            if *id != o.fmt.device_id && o.fmt.device_id != "null" {
                return false;
            }
        }
        match self.audio.mode {
            OutputMode::Shared => true,
            OutputMode::Exclusive => {
                if o.fmt.supported_rates.is_empty() {
                    info.sample_rate == o.fmt.rate // null backend: follow the source
                } else {
                    choose_exclusive_rate(info.sample_rate, &o.fmt.supported_rates) == o.fmt.rate
                }
            }
        }
    }

    fn ensure_output(&mut self, info: &SourceInfo) -> anyhow::Result<()> {
        if self.output_fits(info) {
            return Ok(());
        }
        self.close_output();
        let req = OpenRequest {
            device_id: self.audio.device_id.clone(),
            mode: self.audio.mode,
            src_rate: info.sample_rate,
            src_channels: info.channels,
        };
        let (ctl_p, ctl_c) = RingBuffer::<OutCmd>::new(CTL_CAP);
        let mut ctl_c = Some(ctl_c);
        let mut stash: Option<(Producer<f32>, Producer<Marker>, rtrb::Consumer<f32>)> = None;
        let volume = volume_gain(self.st.volume, self.st.muted);
        let eq = self.eq.clone();
        let hp_filters = self.hp_filters();
        let crossfeed = self.crossfeed;
        let shared = self.view.shared.clone();
        let events = self.audio_tx.clone();
        let mut make = |fmt: &OpenedFormat| -> Renderer {
            let cap = ((fmt.rate as f64 * ring_seconds(fmt.rate)) as usize * fmt.channels).max(8192);
            let (rp, rc) = RingBuffer::<f32>::new(cap);
            let (mp, mc) = RingBuffer::<Marker>::new(MARKER_CAP);
            let (vp, vc) = RingBuffer::<f32>::new(32768);
            stash = Some((rp, mp, vc));
            Renderer::new(RendererInit {
                ring: rc,
                markers: mc,
                ctl: ctl_c.take().expect("renderer built once"),
                events: events.clone(),
                shared: shared.clone(),
                viz: Some(vp),
                rate: fmt.rate,
                channels: fmt.channels,
                rg: 1.0,
                volume,
                eq: EqParams::from_state(&eq, fmt.rate),
                hp: HpParams::from_filters(&hp_filters, fmt.rate as f64),
                crossfeed: CrossfeedParams::from_level(crossfeed, fmt.rate as f64),
            })
        };
        let stream = output::open(&self.backend, &req, &mut make, self.fault_tx.clone())?;
        let fmt = stream.format().clone();
        let (rp, mp, vc) = stash.take().ok_or_else(|| anyhow::anyhow!("renderer not built"))?;
        let _ = self.dec_tx.send(DecCmd::Attach {
            ring: rp,
            markers: mp,
            fmt: TargetFormat {
                rate: fmt.rate,
                channels: fmt.channels,
                exclusive: fmt.mode == OutputMode::Exclusive,
                supported_rates: fmt.supported_rates.clone(),
            },
        });
        let _ = self.viz_tx.send(VizCmd::Attach { ring: vc, rate: fmt.rate });
        log::info!("output open: {} {:?} {} Hz {:?}", fmt.device_name, fmt.mode, fmt.rate, fmt.sample);
        self.ctl_drops = 0;
        self.out = Some(OutSlot { stream, ctl: ctl_p, fmt });
        Ok(())
    }

    /// Close and reopen the output at the current position (device/mode change, default device
    /// changed). Paused → stays paused without a device.
    fn reopen_output(&mut self) {
        let pos = self.pending_open.as_ref().map_or_else(|| self.heard_position(), |p| p.pos);
        let status = self.st.status;
        self.close_output();
        let Some(c) = self.cur.clone() else { return };
        match status {
            PlaybackStatus::Playing => self.start(c.track_id, c.origin, pos, true, false, 0),
            PlaybackStatus::Paused => {
                self.pending_start = Some(pos);
                self.st.position = pos;
                self.emit_state();
            }
            PlaybackStatus::Stopped => self.emit_state(),
        }
    }

    // ---- starting tracks -------------------------------------------------------------------

    /// Forget the open in flight (its result is dropped when it arrives).
    fn cancel_open(&mut self) -> Option<PendingOpen> {
        self.pending_open.take()
    }

    /// Start `track` at `pos`. `play=false` → select it paused without opening the device.
    /// `advance` = apply its origin (queue pop / context index).
    fn start(&mut self, track: TrackId, origin: Origin, pos: f64, play: bool, advance: bool, attempts: u32) {
        self.start_with(track, origin, pos, play, advance, attempts, false)
    }

    /// `stay` = an automatic resume: if the open fails, stay on this track (no skipping).
    #[allow(clippy::too_many_arguments)]
    fn start_with(&mut self, track: TrackId, origin: Origin, pos: f64, play: bool, advance: bool, attempts: u32, stay: bool) {
        self.cancel_open();
        self.stall_seq = None;
        self.pause_release_at = None;
        let Some(src) = self.resolve(track) else {
            self.report(PlayerError {
                kind: PlayerErrorKind::Other,
                track_id: Some(track),
                path: None,
                message: tr("player.trackMissing", "The track is not in the library"),
                detail: format!("track {track} is not in the library"),
            });
            return self.skip_failed(track, origin, play, attempts);
        };
        let pos = if src.duration > 0.0 { pos.clamp(0.0, (src.duration - 0.05).max(0.0)) } else { pos.max(0.0) };
        // Resuming the current track mid-way (restored session, device lost, output reopened):
        // it was already counted as played — don't fire `TrackStarted` again.
        let resumed = pos > 0.0 && self.cur.as_ref().is_some_and(|c| c.track_id == track && c.started);
        self.spliced.clear();
        self.upcoming = None;
        if advance {
            self.apply_origin(origin);
        }
        self.epoch += 1;
        self.next_seq += 1;
        self.st.duration = src.duration; // refined from the decoder once it is open
        self.st.track_id = Some(track);
        self.st.position = pos;
        if !play {
            self.close_output();
            let _ = self.dec_tx.send(DecCmd::Stop { epoch: self.epoch });
            self.cur = Some(Entry { seq: self.next_seq, track_id: track, origin, src, info: None, started: resumed });
            self.pending_start = Some(pos);
            self.st.status = PlaybackStatus::Paused;
            self.emit_state();
            return;
        }
        // Open the decoder on a helper thread (a cold disk / network source / ffmpeg spawn can
        // take seconds). Until `Cmd::Opened` arrives the state shows the new track as loading;
        // what was playing fades out now (5 ms) and the decoder lets go of it.
        let epoch = self.epoch;
        self.out_cmd(OutCmd::Flush(epoch));
        let _ = self.dec_tx.send(DecCmd::Stop { epoch });
        self.open_token += 1;
        let token = self.open_token;
        self.cur = Some(Entry { seq: self.next_seq, track_id: track, origin, src, info: None, started: resumed });
        self.pending_start = None;
        self.pending_open = Some(PendingOpen { token, pos, attempts, stay, deadline: Instant::now() + self.open_timeout });
        self.retry_open = None;
        self.st.status = PlaybackStatus::Playing;
        self.request_open(token);
        self.emit_state();
    }

    /// Ask the opener for the current track's decoder; the answer is `Cmd::Opened { token, .. }`.
    fn request_open(&self, token: u64) {
        let Some(c) = self.cur.as_ref() else { return };
        let (path, start, end) = (c.src.path.clone(), c.src.cue_start.unwrap_or(0.0), c.src.cue_end);
        let tx = self.self_tx.clone();
        opener::open_async(path, start, end, move |result| {
            let _ = tx.send(Cmd::Opened { token, result });
        });
    }

    /// The decoder requested by `start` is here (or failed).
    fn opened(&mut self, token: u64, result: OpenResult) {
        if self.pending_open.as_ref().is_none_or(|p| p.token != token) {
            return; // superseded by a newer command: the decoder (if any) is dropped here
        }
        if result.as_ref().err().is_some_and(|e| e.downcast_ref::<opener::OpenerBusy>().is_some()) {
            // Sixteen opens are hanging (a stalled disk, a dead share — typically the opens of
            // tracks the user has skipped past since): this one was not even tried. It is still
            // the track the user wants: keep it loading and ask again shortly, until the open's
            // deadline (then it counts as a time-out like any source that does not answer).
            // Pausing here instead turned a burst of `next` during a few seconds of disk stall
            // into "the player paused by itself".
            self.retry_open = Some((Instant::now() + OPEN_RETRY, token));
            return;
        }
        let po = self.pending_open.take().expect("checked above");
        let Some(cur) = self.cur.clone() else { return };
        let dec = match result {
            Ok(d) => d,
            Err(e) => {
                let err = self.source_error(cur.track_id, &cur.src.path, &e, Phase::Open);
                self.report(err);
                return self.open_failed(&cur, po, false);
            }
        };
        self.timeout_streak = 0;
        let info = dec.info().clone();
        if let Err(e) = self.ensure_output(&info) {
            let err = self.device_error(OutputError::of(&e), true);
            self.report(err);
            self.park(po.pos, false);
            if po.stay && self.fault_retries < 3 {
                // An automatic resume after a device fault, and the device is not back yet (a USB
                // DAC re-enumerating, another application still holding it exclusively): keep
                // trying with back-off instead of giving up after the first attempt.
                self.fault_retries += 1;
                self.resume_at = Some(Instant::now() + Duration::from_millis(600 * self.fault_retries as u64));
            }
            return;
        }
        self.epoch += 1;
        let epoch = self.epoch;
        if cur.src.duration <= 0.0 {
            self.st.duration = info.duration.unwrap_or(0.0);
        }
        let mut entry = cur;
        entry.info = Some(info);
        let item = self.item(&entry);
        self.out_cmd(OutCmd::Flush(epoch));
        self.out_cmd(OutCmd::Play);
        let _ = self.dec_tx.send(DecCmd::Play { epoch, item, start_sec: po.pos, decoder: Some(dec) });
        self.cur = Some(entry);
        self.pending_start = None;
        self.fail_streak = 0;
        self.st.position = po.pos;
        self.st.status = PlaybackStatus::Playing;
        self.announce_next();
        self.emit_state();
    }

    /// The current track is selected but not playing: paused at `pos`, `play` starts it.
    fn park(&mut self, pos: f64, close: bool) {
        if close {
            self.close_output();
        }
        self.pending_start = Some(pos);
        self.st.position = pos;
        self.st.status = PlaybackStatus::Paused;
        self.emit_state();
    }

    /// The open of the current track failed (already reported): skip on — or stay put when
    /// skipping would only run through the queue (automatic resume, dead network).
    fn open_failed(&mut self, cur: &Entry, po: PendingOpen, timed_out: bool) {
        if po.stay {
            self.park(po.pos, true);
            if self.fault_retries < 3 {
                self.fault_retries += 1;
                self.resume_at = Some(Instant::now() + Duration::from_secs(2 * self.fault_retries as u64));
            }
            return;
        }
        let remote = is_scheme_path(&cur.src.path);
        if (timed_out && self.timeout_streak >= 2) || (remote && po.attempts >= 1) {
            // Two timeouts in a row, or a remote source failing twice: the next one would fail
            // the same way. Keep the place in the queue: this track stays selected, paused.
            log::warn!("player: not skipping any further (source unreachable) — paused on track {}", cur.track_id);
            return self.park(po.pos, true);
        }
        self.skip_failed(cur.track_id, cur.origin, true, po.attempts);
    }

    /// After `track` failed to start: move past it and try the following one.
    fn skip_failed(&mut self, track: TrackId, origin: Origin, play: bool, attempts: u32) {
        let limit = self.order.len() as u32 + self.queue.len() as u32 + 1;
        if attempts >= limit.min(50) {
            self.stop_playback();
            return;
        }
        // Treat the failed one as played so the cursor moves on.
        self.apply_origin(origin);
        let base = if origin == Origin::Same { Origin::Single } else { origin };
        match self.compute_next(base, Some(track), false) {
            Some((t, o)) if t != track || o != origin => self.start(t, o, 0.0, play, true, attempts + 1),
            _ => self.stop_playback(),
        }
    }

    fn stop_playback(&mut self) {
        self.cancel_open();
        self.stall_seq = None;
        self.close_output();
        self.epoch += 1;
        let _ = self.dec_tx.send(DecCmd::Stop { epoch: self.epoch });
        self.spliced.clear();
        self.upcoming = None;
        self.pending_start = None;
        self.st.status = PlaybackStatus::Stopped;
        self.st.position = 0.0;
        if let Some(c) = self.cur.as_mut() {
            c.info = None;
            c.started = false; // playing it again after a stop is a new play
        }
        self.emit_state();
    }

    // ---- events from threads -----------------------------------------------------------------

    fn audio_event(&mut self, e: AudioEvent) {
        match e {
            AudioEvent::Heard { seq, epoch } => {
                if epoch != self.epoch {
                    return;
                }
                self.fault_retries = 0;
                self.fault_at = None;
                if self.cur.as_ref().is_some_and(|c| c.seq == seq) {
                    let c = self.cur.as_mut().unwrap();
                    if !c.started {
                        c.started = true;
                        let t = c.track_id;
                        self.emit(PlayerEvent::TrackStarted(t));
                    }
                    return;
                }
                if let Some(mut e) = self.spliced.pop_front_if(|s| s.seq == seq) {
                    if self.st.stop_after_current {
                        // Set after the next track was already spliced: honor it now.
                        self.st.stop_after_current = false;
                        self.stop_playback();
                        return;
                    }
                    e.started = true;
                    self.apply_origin(e.origin);
                    self.st.track_id = Some(e.track_id);
                    self.st.duration = if e.src.duration > 0.0 {
                        e.src.duration
                    } else {
                        e.info.as_ref().and_then(|i| i.duration).unwrap_or(0.0)
                    };
                    self.st.position = 0.0;
                    let t = e.track_id;
                    self.cur = Some(e);
                    // Its Start marker carried the RG / correction computed at splice time; settings
                    // may have changed since (preamp slider, headphone strength) → re-send them.
                    self.refresh_rg();
                    self.emit(PlayerEvent::TrackStarted(t));
                    self.emit_state();
                }
            }
            AudioEvent::Ended { seq, epoch } => {
                if epoch != self.epoch || !self.cur.as_ref().is_some_and(|c| c.seq == seq) {
                    return;
                }
                if self.stall_seq == Some(seq) {
                    // The stream stalled (network) and what was buffered has played out: pause
                    // right here instead of moving on, and try again shortly.
                    self.stall_seq = None;
                    let pos = self.heard_position();
                    self.epoch += 1;
                    let _ = self.dec_tx.send(DecCmd::Stop { epoch: self.epoch });
                    self.spliced.clear();
                    self.upcoming = None;
                    if self.fault_retries < 3 {
                        self.fault_retries += 1;
                        self.resume_at = Some(Instant::now() + Duration::from_secs(3 * self.fault_retries as u64));
                    }
                    return self.park(pos, true);
                }
                if let Some(up) = self.upcoming.take() {
                    // Not spliced (exclusive rate change / gapless off): start it fresh. Paused in
                    // the last few milliseconds of the track (its tail was already in the device
                    // buffer, so `Ended` still arrives): the next track is selected, still paused —
                    // a pause must never turn into playback by itself.
                    let play = self.st.status == PlaybackStatus::Playing;
                    self.start(up.track_id, up.origin, 0.0, play, true, 0);
                } else {
                    let ran_out = self.can_auto_continue() && self.queue.is_empty();
                    self.st.stop_after_current = false;
                    self.stop_playback();
                    if ran_out {
                        // An `extend_context` still on its way picks playback up again.
                        self.resume_on_extend = Some(Instant::now());
                    }
                }
            }
        }
    }

    fn dec_msg(&mut self, m: DecMsg) {
        match m {
            DecMsg::Spliced { seq, info } => {
                let announced = self.upcoming.as_ref().is_some_and(|u| u.seq == seq);
                let entry = match self.upcoming.take() {
                    Some(u) if u.seq == seq => Some(u),
                    other => {
                        self.upcoming = other;
                        // Not the item announced last: one that was announced and then replaced
                        // (repeat / shuffle / queue / stop-after-current / a settings change
                        // re-announce) while the decoder was already splicing it. The decoder
                        // plays it — so it is what comes next, and what follows *it* has to be
                        // announced; the replacement never reached the decoder as such (it named
                        // the previous item as its base). Dropping this message left the decoder
                        // waiting forever at the end of that track: playback stalled, "playing".
                        let epoch = self.epoch;
                        let at = self.replaced.iter().position(|(e, r)| *e == epoch && r.seq == seq);
                        at.and_then(|i| self.replaced.remove(i)).map(|(_, e)| e)
                    }
                };
                if let Some(mut u) = entry {
                    u.info = Some(info);
                    self.spliced.push_back(u);
                    let queued = self.queue.len();
                    self.announce_next();
                    if !announced || self.queue.len() != queued {
                        // What comes next is not what the state promised (`up_next`: a replaced
                        // announcement got spliced, an unplayable queue entry was dropped): say so.
                        self.emit_state();
                    }
                }
            }
            DecMsg::Error { seq, err, kind: DecErr::Open } => {
                if self.upcoming.as_ref().is_some_and(|u| u.seq == seq) {
                    // The announced next track can't be opened: announce the one after it.
                    let u = self.upcoming.take().unwrap();
                    let e = self.source_error(u.track_id, &u.src.path, &err, Phase::Open);
                    self.report(e);
                    self.fail_streak += 1;
                    if let Origin::Queue(key) = u.origin {
                        self.remove_queue_key(key);
                    }
                    let base_seq = self.spliced.back().or(self.cur.as_ref()).map(|b| b.seq);
                    let Some(base_seq) = base_seq else { return };
                    if self.preopen_failed.len() >= 32 {
                        self.preopen_failed.pop_front();
                    }
                    self.preopen_failed.push_back((base_seq, u.track_id));
                    // A remote source failing twice in a row: the network is gone — let the
                    // current track finish instead of burning through the queue.
                    let dead_remote = is_scheme_path(&u.src.path) && self.fail_streak >= 2;
                    // (opener saturated by hanging opens: the following track would fare the same)
                    let busy = err.downcast_ref::<opener::OpenerBusy>().is_some();
                    let entry = if self.fail_streak > 20 || dead_remote || busy || u.origin == Origin::Same {
                        None
                    } else {
                        self.pick_next(u.origin, u.track_id)
                    };
                    let item = entry.as_ref().map(|e| self.item(e));
                    self.upcoming = entry;
                    let _ = self.dec_tx.send(DecCmd::SetNext { after_seq: base_seq, item });
                    self.emit_state();
                } else if self.cur.as_ref().is_some_and(|c| c.seq == seq) && self.spliced.is_empty() {
                    // The current track could not be (re)opened by the decoder (e.g. the file
                    // vanished before a seek): nothing is playing — move on (a remote source:
                    // stay on it, paused).
                    let c = self.cur.clone().unwrap();
                    let e = self.source_error(c.track_id, &c.src.path, &err, Phase::Open);
                    self.report(e);
                    if is_scheme_path(&c.src.path) {
                        let pos = self.st.position;
                        return self.park(pos, true);
                    }
                    match self.compute_next(c.origin, Some(c.track_id), false) {
                        Some((t, o)) if t != c.track_id => self.start(t, o, 0.0, true, true, 1),
                        _ => self.stop_playback(),
                    }
                } else {
                    log::debug!("player: open error for an item that is no longer wanted (seq {seq}): {err:#}");
                }
            }
            DecMsg::Error { seq, err, kind } => {
                // Mid-stream. `Stream`: the decoder already went on as if the track had ended.
                // `Stalled`: it ended the stream there; we pause when that point is heard.
                let entry = self.cur.iter().chain(self.spliced.iter()).find(|e| e.seq == seq).cloned();
                let Some(e) = entry else {
                    log::debug!("player: stream error for an item that is no longer wanted (seq {seq}): {err:#}");
                    return;
                };
                let stalled = kind == DecErr::Stalled;
                let pe = self.source_error(e.track_id, &e.src.path, &err, if stalled { Phase::Stall } else { Phase::Stream });
                self.report(pe);
                if stalled {
                    self.stall_seq = Some(seq);
                    self.upcoming = None; // the decoder dropped it with the stream
                }
                self.emit_state();
            }
            DecMsg::Panicked { msg } => {
                // The decoder thread restarted with a clean state: nothing is being decoded.
                // Usually one file's fault → pause where we are; `play` / `next` go on.
                let pos = self.pending_open.as_ref().map_or_else(|| self.heard_position(), |p| p.pos);
                let active = self.cur.is_some() && self.st.status != PlaybackStatus::Stopped;
                let (track_id, path) = self.cur.as_ref().map_or((None, None), |c| (Some(c.track_id), Some(c.src.path.display().to_string())));
                self.cancel_open();
                self.stall_seq = None;
                self.resume_at = None;
                self.close_output();
                self.spliced.clear();
                self.upcoming = None;
                self.report(PlayerError {
                    kind: PlayerErrorKind::Other,
                    track_id,
                    path,
                    message: tr("player.decoderCrashed", "Internal decoder error — playback paused"),
                    detail: format!("decoder thread panicked: {msg}"),
                });
                if active {
                    self.park(pos, false);
                } else {
                    self.emit_state();
                }
            }
        }
    }

    fn fault(&mut self, f: OutputError) {
        let pos = self.pending_open.as_ref().map_or_else(|| self.heard_position(), |p| p.pos);
        let was_playing = self.st.status == PlaybackStatus::Playing;
        self.cancel_open();
        self.drop_output(); // the stream is dead: nothing to fade
        let err = self.device_error(f, false);
        self.report(err);
        // Device invalidated (unplugged, format changed in Windows settings, exclusive grab by
        // another app…): retry a few times with back-off; a default-device change retries sooner.
        if was_playing && self.cur.is_some() {
            // (first fault of an interruption: a device that comes back within `DEVICE_WAIT`
            // resumes playback even after the timed retries below have run out)
            self.fault_at.get_or_insert_with(Instant::now);
            if self.fault_retries < 3 {
                self.fault_retries += 1;
                self.resume_at = Some(Instant::now() + Duration::from_millis(600 * self.fault_retries as u64));
            }
        }
        if self.cur.is_some() && self.st.status != PlaybackStatus::Stopped {
            self.pending_start = Some(pos);
            self.st.position = pos;
            self.st.status = PlaybackStatus::Paused;
        }
        self.emit_state();
    }

    /// A handler panicked (the caller caught it). Whatever it was doing is half done: close the
    /// output, drop everything in flight, keep what the user cares about (queue, context,
    /// settings, the current track) and pause at the last heard position.
    fn recover_from_panic(&mut self, msg: &str) {
        let pos = match &self.pending_open {
            Some(p) => p.pos,
            None => self.heard_position(),
        };
        self.pending_open = None;
        self.retry_open = None;
        self.stall_seq = None;
        self.reopen_at = None;
        self.resume_at = None;
        self.pause_release_at = None;
        self.deferred_emit = None;
        self.resume_on_extend = None;
        self.drop_output();
        self.epoch = self.epoch.wrapping_add(1);
        let _ = self.dec_tx.send(DecCmd::Stop { epoch: self.epoch });
        self.spliced.clear();
        self.upcoming = None;
        if self.order_pos >= self.order.len() {
            self.order_pos = self.order.len().saturating_sub(1);
        }
        let (track_id, path) = self.cur.as_ref().map_or((None, None), |c| (Some(c.track_id), Some(c.src.path.display().to_string())));
        if let Some(c) = self.cur.as_mut() {
            c.info = None;
        }
        if self.cur.is_some() && self.st.status != PlaybackStatus::Stopped {
            self.pending_start = Some(pos);
            self.st.position = pos;
            self.st.status = PlaybackStatus::Paused;
        } else {
            self.pending_start = None;
            self.st.status = PlaybackStatus::Stopped;
            self.st.position = 0.0;
        }
        self.report(PlayerError {
            kind: PlayerErrorKind::Other,
            track_id,
            path,
            message: tr("player.engineCrashed", "Internal player error — playback paused"),
            detail: format!("engine thread panicked: {msg}"),
        });
        self.emit_state();
    }

    /// End of the engine: fade out, release the device, stop the helper threads.
    fn shutdown(&mut self) {
        if self.st.status == PlaybackStatus::Playing && self.out.is_some() && self.pending_open.is_none() {
            // Cutting the stream mid-waveform can pop (exclusive mode): the renderer fades over
            // 5 ms; give the faded audio time to leave the device buffer before closing.
            self.out_cmd(OutCmd::Pause);
            std::thread::sleep(SHUTDOWN_FADE);
        }
        self.drop_output();
        let _ = self.dec_tx.send(DecCmd::Shutdown);
        let _ = self.viz_tx.send(VizCmd::Shutdown);
        for w in self.sync_waiters.drain(..) {
            let _ = w.send(());
        }
    }

    // ---- commands ------------------------------------------------------------------------------

    fn command(&mut self, c: Cmd) {
        // A user action that (re)starts playback starts with a clean error slate.
        if matches!(c, Cmd::PlayContext(_) | Cmd::Play | Cmd::Next | Cmd::PlayUpNext { .. } | Cmd::Prev)
            || matches!(&c, Cmd::Toggle if self.st.status != PlaybackStatus::Playing)
        {
            self.clear_error();
            self.timeout_streak = 0;
        }
        if matches!(c, Cmd::PlayContext(_) | Cmd::Play | Cmd::Pause | Cmd::Stop | Cmd::Toggle | Cmd::Next | Cmd::PlayUpNext { .. } | Cmd::Prev | Cmd::Restore(_)) {
            self.resume_at = None;
            self.fault_at = None; // the user took over: no automatic resume any more
        }
        if matches!(c, Cmd::PlayContext(_) | Cmd::Play | Cmd::Pause | Cmd::Stop | Cmd::Toggle | Cmd::Next | Cmd::PlayUpNext { .. } | Cmd::Prev | Cmd::Seek(_) | Cmd::Restore(_)) {
            self.resume_on_extend = None; // the user took over
        }
        match c {
            Cmd::Shutdown => {}
            Cmd::Sync(tx) => self.sync_waiters.push(tx), // answered by `flush_sync`
            Cmd::Ping(tx) => {
                let _ = tx.send(());
            }
            Cmd::Tune { open_timeout, pause_release, next_open_timeout } => {
                if let Some(t) = open_timeout {
                    self.open_timeout = t;
                }
                if let Some(t) = pause_release {
                    self.pause_release = t;
                }
                if let Some(t) = next_open_timeout {
                    let _ = self.dec_tx.send(DecCmd::Tune { open_timeout: t });
                }
            }
            #[cfg(test)]
            Cmd::Panic => panic!("simulated panic on the engine thread"),
            Cmd::Opened { token, result } => self.opened(token, result),
            Cmd::PlayContext(ctx) => {
                if ctx.track_ids.is_empty() {
                    return;
                }
                let mut ctx = ctx;
                ctx.index = ctx.index.min(ctx.track_ids.len() - 1);
                let track = ctx.track_ids[ctx.index];
                self.st.context = Some(ctx);
                self.clear_error();
                self.missing_reported.clear();
                self.cancel_open();
                self.cur = None;
                self.ctx_token += 1;
                self.ending_notified = None;
                self.rebuild_order();
                let pos = self.order_pos;
                self.start(track, Origin::Context(pos), 0.0, true, true, 0);
            }
            Cmd::Toggle => {
                if self.st.status == PlaybackStatus::Playing {
                    self.command(Cmd::Pause)
                } else {
                    self.command(Cmd::Play)
                }
            }
            Cmd::Play => match self.st.status {
                PlaybackStatus::Playing => {}
                PlaybackStatus::Paused if self.out.is_some() && self.pending_start.is_none() => {
                    self.pause_release_at = None;
                    self.out_cmd(OutCmd::Play);
                    self.st.status = PlaybackStatus::Playing;
                    self.emit_state();
                }
                _ => {
                    if let Some(c) = self.cur.clone() {
                        let pos = self.pending_start.unwrap_or(0.0);
                        self.start(c.track_id, c.origin, pos, true, false, 0);
                    } else if let Some(t) = self.ctx_track(self.order_pos) {
                        let p = self.order_pos;
                        self.start(t, Origin::Context(p), 0.0, true, true, 0);
                    } else if let Some(e) = self.queue.first() {
                        self.start(e.track, Origin::Queue(e.key), 0.0, true, true, 0);
                    }
                }
            },
            Cmd::Pause => {
                if let Some(po) = self.cancel_open() {
                    // Still loading: keep the track selected, paused where it would have started
                    // (`play` opens it again).
                    if self.out.is_some() {
                        self.pause_release_at = Some(Instant::now() + self.pause_release);
                    }
                    self.park(po.pos, false);
                } else if self.st.status == PlaybackStatus::Playing {
                    let pos = self.heard_position();
                    self.out_cmd(OutCmd::Pause);
                    self.st.status = PlaybackStatus::Paused;
                    self.st.position = pos;
                    if self.out.is_some() {
                        self.pause_release_at = Some(Instant::now() + self.pause_release);
                    }
                    self.emit_state();
                }
            }
            Cmd::Stop => {
                if self.st.status != PlaybackStatus::Stopped || self.out.is_some() {
                    self.stop_playback();
                }
            }
            Cmd::Next => {
                let Some(c) = self.cur.clone() else { return self.command(Cmd::Play) };
                let mut next = self.compute_next(c.origin, Some(c.track_id), false);
                // The announced next track already failed to open (reported then): step over it.
                for _ in 0..self.preopen_failed.len() {
                    match next {
                        Some((t, o)) if self.preopen_failed.contains(&(c.seq, t)) => {
                            next = self.compute_next(o, Some(t), false).filter(|&(n, _)| n != t);
                        }
                        _ => break,
                    }
                }
                match next {
                    Some((t, o)) => self.start(t, o, 0.0, true, true, 0),
                    None => {
                        // Skipped past the last track. With auto-continue the app either is
                        // still fetching more (it was asked when the last track loaded) — or was
                        // never asked: the last track was skipped while it was still being
                        // opened (`announce_next` waits for the open). Ask now; either way the
                        // answer picks playback up again (`resume_on_extend`). Without this a
                        // quick skip past the end of a playlist — any skip, with a source that
                        // takes a second to open — ended playback instead of going on.
                        let ran_out = self.can_auto_continue();
                        if ran_out && self.ending_notified.is_none() {
                            self.ending_notified = Some(c.seq);
                            self.publish(); // (the app reads `Player::state()` to answer)
                            self.emit(PlayerEvent::ContextEnding { token: self.ctx_token });
                        }
                        self.stop_playback();
                        if ran_out {
                            self.resume_on_extend = Some(Instant::now());
                        }
                    }
                }
            }
            Cmd::PlayUpNext { index, track } => match self.up_next_walk().get(index) {
                // (a queue entry leaves the queue, a context entry moves the play order there)
                Some(&(t, o)) if t == track => self.start(t, o, 0.0, true, true, 0),
                _ => log::debug!("player: play_up_next({index}, {track}) — the list has moved on, ignored"),
            },
            Cmd::Prev => {
                let Some(c) = self.cur.clone() else { return };
                if self.heard_position() > 3.0 {
                    return self.command(Cmd::Seek(0.0));
                }
                let target = match c.origin {
                    Origin::Context(p) if p > 0 => Some(p - 1),
                    Origin::Context(_) if self.st.repeat == RepeatMode::All && !self.order.is_empty() => {
                        Some(self.order.len() - 1)
                    }
                    Origin::Context(_) => None,
                    _ => (!self.order.is_empty()).then_some(self.order_pos),
                };
                match target.and_then(|p| self.ctx_track(p).map(|t| (t, p))) {
                    Some((t, p)) => self.start(t, Origin::Context(p), 0.0, true, true, 0),
                    None => self.command(Cmd::Seek(0.0)),
                }
            }
            Cmd::Seek(s) => self.seek(s),
            Cmd::Volume(v) => {
                self.st.volume = if v.is_finite() { v.clamp(0.0, 1.0) } else { self.st.volume };
                let g = volume_gain(self.st.volume, self.st.muted);
                self.out_cmd(OutCmd::Volume(g));
                self.emit_state_throttled();
            }
            Cmd::Muted(m) => {
                self.st.muted = m;
                let g = volume_gain(self.st.volume, self.st.muted);
                self.out_cmd(OutCmd::Volume(g));
                self.emit_state();
            }
            Cmd::Shuffle(on) => {
                if self.st.shuffle != on {
                    self.st.shuffle = on;
                    self.rebuild_order();
                    self.refresh_rg();
                    self.announce_next();
                }
                self.emit_state();
            }
            Cmd::Repeat(r) => {
                self.st.repeat = r;
                self.announce_next();
                self.emit_state();
            }
            Cmd::StopAfterCurrent(on) => {
                self.st.stop_after_current = on;
                self.announce_next();
                self.emit_state();
            }
            Cmd::SetQueue(q) => {
                self.queue = new_queue_entries(q).collect();
                self.queue_dirty = true;
                self.announce_next();
                self.emit_state();
            }
            Cmd::EditQueue(edit, reply) => {
                let result = self.edit_queue(edit);
                if let Some(reply) = reply {
                    let _ = reply.send(result);
                }
            }
            Cmd::Eq(eq) => {
                self.eq = eq.clone();
                *self.view.eq.lock() = eq;
                if let Some(rate) = self.out.as_ref().map(|o| o.fmt.rate) {
                    let p = EqParams::from_state(&self.eq, rate);
                    self.out_cmd(OutCmd::Eq(p));
                }
                self.emit_state();
            }
            Cmd::Headphone(eq) => {
                self.hp = eq.filter(|e| !e.filters.is_empty());
                self.hp_cache = None;
                self.refresh_corr();
            }
            Cmd::HeadphoneStrength(s, b) => {
                self.hp_strength = if s.is_finite() { s.clamp(0.0, 1.0) } else { 1.0 };
                self.hp_bass = if b.is_finite() { b.clamp(0.0, 1.0) } else { 1.0 };
                self.hp_cache = None;
                self.refresh_corr();
            }
            Cmd::AutoEqEnabled(on) => {
                self.auto_on = on;
                self.refresh_corr();
            }
            Cmd::AutoEqStrength(s) => {
                self.auto_strength = if s.is_finite() { s.clamp(0.0, 1.0) } else { 1.0 };
                self.refresh_corr();
            }
            Cmd::Crossfeed(level) => {
                if self.crossfeed != level {
                    self.crossfeed = level;
                    let p = CrossfeedParams::from_level(level, self.out_rate());
                    self.out_cmd(OutCmd::Crossfeed(p));
                }
                self.emit_state(); // bit-perfect flag
            }
            Cmd::ExtendContext { token, ids, name } => {
                if token != self.ctx_token {
                    return; // another context is playing by now
                }
                let Some(ctx) = self.st.context.as_mut() else { return };
                let mut seen: std::collections::HashSet<TrackId> = ctx.track_ids.iter().copied().collect();
                let add: Vec<TrackId> = ids.into_iter().filter(|t| seen.insert(*t)).collect();
                if add.is_empty() {
                    return;
                }
                let n0 = ctx.track_ids.len();
                ctx.track_ids.extend(&add);
                if let Some(name) = name {
                    ctx.source_name = name;
                }
                // Appended in the given order, also when shuffling (it is a similarity ranking).
                let first_pos = self.order.len();
                self.order.extend(n0..n0 + add.len());
                self.ending_notified = None;
                let resume = self.resume_on_extend.take().is_some_and(|t| t.elapsed() < Duration::from_secs(20));
                if resume && self.st.status == PlaybackStatus::Stopped {
                    self.start(add[0], Origin::Context(first_pos), 0.0, true, true, 0);
                } else {
                    self.announce_next();
                    self.emit_state();
                }
            }
            Cmd::RefreshSources => {
                let mut changed = false;
                let ids: Vec<TrackId> = self.cur.iter().chain(self.spliced.iter()).map(|e| e.track_id).collect();
                let fresh: Vec<Option<TrackSource>> = ids.iter().map(|id| self.resolve(*id)).collect();
                for (e, new) in self.cur.iter_mut().chain(self.spliced.iter_mut()).zip(fresh) {
                    let Some(new) = new else { continue };
                    let s = &mut e.src;
                    let gains = |t: &TrackSource| (t.rg_track_gain, t.rg_album_gain, t.rg_track_peak, t.rg_album_peak);
                    if gains(s) != gains(&new) || s.auto_eq != new.auto_eq {
                        s.rg_track_gain = new.rg_track_gain;
                        s.rg_album_gain = new.rg_album_gain;
                        s.rg_track_peak = new.rg_track_peak;
                        s.rg_album_peak = new.rg_album_peak;
                        s.auto_eq = new.auto_eq;
                        changed = true;
                    }
                }
                // Playing track: new gain + correction now (ramped). Spliced-but-unheard tracks pick
                // theirs up when heard; the announced next one is resolved again right here.
                if changed {
                    self.refresh_rg();
                }
                self.announce_next();
                if changed {
                    self.emit_state();
                }
            }
            Cmd::Audio(s) => {
                let old = std::mem::replace(&mut self.audio, s.clone());
                *self.view.audio.lock() = s.clone();
                let _ = self.dec_tx.send(DecCmd::Settings { gapless: s.gapless, crossfade_ms: s.crossfade_ms });
                if old.shuffle_mode != s.shuffle_mode && self.st.shuffle {
                    // New shuffle flavour: re-order what is left (the current track stays first).
                    self.rebuild_order();
                    self.refresh_rg();
                    self.announce_next();
                } else if old.auto_continue != s.auto_continue {
                    self.announce_next(); // may fire `ContextEnding` for the track playing now
                }
                if old.device_id != s.device_id || old.mode != s.mode {
                    if self.out.is_some() {
                        self.reopen_output();
                        return;
                    }
                } else if old.replay_gain != s.replay_gain
                    || old.rg_preamp != s.rg_preamp
                    || old.rg_preamp_no_tags != s.rg_preamp_no_tags
                    || old.rg_prevent_clip != s.rg_prevent_clip
                {
                    // Applies to the playing track right away (ramped in the renderer) and to the
                    // announced next one; spliced-but-unheard tracks are refreshed when heard.
                    self.refresh_rg();
                    self.announce_next();
                }
                self.emit_state();
            }
            Cmd::Viz(on) => {
                self.view.shared.viz_enabled.store(on, Ordering::Release);
                let _ = self.viz_tx.send(VizCmd::Enable(on));
            }
            Cmd::Restore(s) => {
                self.st.volume = if s.volume.is_finite() { s.volume.clamp(0.0, 1.0) } else { self.st.volume };
                self.st.muted = s.muted;
                self.st.shuffle = s.shuffle;
                self.st.repeat = s.repeat;
                self.st.stop_after_current = s.stop_after_current;
                self.queue = new_queue_entries(s.queue).collect();
                self.queue_dirty = true;
                self.st.context = s.context.clone();
                self.missing_reported.clear();
                self.cancel_open();
                self.cur = None;
                self.ctx_token += 1;
                self.ending_notified = None;
                self.rebuild_order();
                let g = volume_gain(self.st.volume, self.st.muted);
                self.out_cmd(OutCmd::Volume(g));
                match s.track_id {
                    Some(t) => {
                        let in_ctx = s
                            .context
                            .as_ref()
                            .is_some_and(|c| c.track_ids.get(c.index) == Some(&t));
                        let origin = if in_ctx { Origin::Context(self.order_pos) } else { Origin::Single };
                        let pos = if s.position.is_finite() { s.position.max(0.0) } else { 0.0 };
                        self.start(t, origin, pos, false, false, 0);
                        // Restored mid-track: the previous session already counted this play.
                        if let Some(c) = self.cur.as_mut().filter(|c| c.track_id == t) {
                            c.started = self.st.position > 0.0;
                        }
                    }
                    None => self.emit_state(),
                }
            }
        }
    }

    fn refresh_rg(&mut self) {
        if let Some(c) = self.cur.clone() {
            let g = self.rg_gain(&c.src);
            let corr = self.corr(&c.src);
            self.out_cmd(OutCmd::Rg(g));
            self.out_cmd(OutCmd::Corr(corr));
        }
    }

    /// Headphone / auto-EQ settings changed: new headphone bank + the playing track's correction
    /// (both in one renderer drain → consistent headroom), re-announce the next track.
    fn refresh_corr(&mut self) {
        if self.out.is_some() {
            let hp = self.hp_params(self.out_rate());
            self.out_cmd(OutCmd::Hp(hp));
        }
        self.refresh_rg();
        self.announce_next();
        self.emit_state();
    }

    fn seek(&mut self, s: f64) {
        let Some(c) = self.cur.clone() else { return };
        let dur = self.st.duration;
        let s = if !s.is_finite() {
            0.0
        } else if dur > 0.0 {
            s.clamp(0.0, (dur - 0.05).max(0.0))
        } else {
            s.max(0.0)
        };
        if let Some(po) = self.pending_open.as_mut() {
            // Still being opened: it will start there.
            po.pos = s;
            self.st.position = s;
            self.emit_state();
            return;
        }
        if self.pending_start.is_some() || self.out.is_none() || self.st.status == PlaybackStatus::Stopped {
            if self.st.status == PlaybackStatus::Stopped {
                // Seeking a stopped track: load it paused there.
                self.start(c.track_id, c.origin, s, false, false, 0);
                return;
            }
            self.pending_start = Some(s);
            self.st.position = s;
            self.emit_state();
            return;
        }
        self.stall_seq = None;
        self.epoch += 1;
        let epoch = self.epoch;
        self.out_cmd(OutCmd::Flush(epoch));
        let item = self.item(&c);
        let _ = self.dec_tx.send(DecCmd::Play { epoch, item, start_sec: s, decoder: None });
        self.spliced.clear();
        self.upcoming = None;
        self.st.position = s;
        self.announce_next();
        self.emit_state();
    }
}

/// The app's resolver is foreign code running on the engine thread: a panic in it counts as
/// "track not found" (the track is skipped) instead of taking the engine down.
fn safe_resolve(r: &dyn TrackResolver, id: TrackId) -> Option<TrackSource> {
    match catch_unwind(AssertUnwindSafe(|| r.resolve(id))) {
        Ok(s) => s,
        Err(p) => {
            log::error!("player: the track resolver panicked for track {id}: {}", panic_text(p.as_ref()));
            None
        }
    }
}

fn out_cmd_name(c: &OutCmd) -> &'static str {
    match c {
        OutCmd::Play => "Play",
        OutCmd::Pause => "Pause",
        OutCmd::Flush(_) => "Flush",
        OutCmd::Volume(_) => "Volume",
        OutCmd::Rg(_) => "Rg",
        OutCmd::Eq(_) => "Eq",
        OutCmd::Hp(_) => "Hp",
        OutCmd::Corr(_) => "Corr",
        OutCmd::Crossfeed(_) => "Crossfeed",
    }
}

#[cfg(test)]
#[path = "player_tests.rs"]
mod tests;
