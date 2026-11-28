//! Player controller — the only API the Tauri glue needs.
//!
//! `Player` is a cheap `Clone + Send + Sync` handle. Every mutating call is a non-blocking message
//! to the *engine thread*, which owns all playback state and the output device lifecycle. Reads
//! (`state()`, `eq()`, `audio_settings()`) come from a snapshot the engine thread publishes, with the
//! position refreshed from the renderer's lock-free "heard position" atomics.
//!
//! Semantics implemented here (mirrors `src/api/types.ts` and the browser mock):
//! - Play order: user queue first, then the context (in shuffle order when shuffling). Queued
//!   tracks don't move the context index. Shuffle order is generated once per context with the
//!   current track first. Repeat one replays the track on natural end; manual next/prev ignore it.
//!   Repeat all wraps the context. Stop-after-current stops at the natural end and resets itself.
//! - `prev`: more than 3 s into the track → restart, else previous context track.
//! - Gapless: the engine always tells the decoder what comes next (`SetNext`), so the decoder can
//!   splice it seamlessly. Track change, play counting (`TrackStarted`) and queue/context advance
//!   happen when the boundary is *heard* (renderer `Heard` event), not when it is decoded.
//! - Errors: an undecodable track is skipped and reported via `Error` + `last_error`.
//! - Device loss: output closed, status paused at the heard position; if it was playing, resume is
//!   retried (3× with back-off, sooner on a default-device change); any play reopens.
//! - `TrackStarted` once per play: resuming mid-track (restore, device fault, output reopen) does
//!   not count again. `last_error` clears on the next user action that starts playback.
//! - `restore(state)`: loads the session paused at its position without opening the device
//!   (exclusive mode would grab the DAC); the device opens on `play`.
//!
//! Entries: `cur` = what is heard; `spliced` = items the decoder already appended but not yet
//! heard; `upcoming` = item announced to the decoder (not yet spliced). "Next" is always computed
//! relative to the decoder's position (`spliced.back()` or `cur`).

use crate::decode::{open_decoder, SourceInfo};
use crate::decoder_thread::{self, DecCmd, DecMsg, Item, TargetFormat};
use crate::dsp::headphone::{correction, scaled_filters};
use crate::dsp::{replaygain_gain, volume_gain, AutoEq, EqParams, HpParams, ParametricEq, PeqFilter, RgInfo, TrackCorr};
use crate::output::{self, choose_exclusive_rate, OpenRequest, OpenedFormat, OutputBackend, OutputStream};
use crate::pipeline::{AudioEvent, Marker, OutCmd, Shared, CTL_CAP, MARKER_CAP, RING_SECONDS};
use crate::render::{Renderer, RendererInit};
use crate::viz::{self, VizCmd};
use crossbeam_channel::{bounded, select, unbounded, Receiver, Sender};
use parking_lot::Mutex;
use riff_core::{
    now_ms, AudioSettings, EqState, OutputDevice, OutputInfo, OutputMode, PlayContext, PlaybackStatus, PlayerState,
    RepeatMode, TrackId, VizFrame,
};
use rtrb::{Producer, RingBuffer};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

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
}

impl<F: Fn(TrackId) -> Option<TrackSource> + Send + Sync> TrackResolver for F {
    fn resolve(&self, id: TrackId) -> Option<TrackSource> {
        self(id)
    }
}

#[derive(Debug, Clone, PartialEq)]
#[allow(clippy::large_enum_variant)] // rare events; boxing would only complicate the glue
pub enum PlayerEvent {
    /// Emitted on real changes only (track, status, seek, settings) — never as a position stream.
    StateChanged(PlayerState),
    /// ~60 Hz while viz is enabled and audio is flowing.
    Viz(VizFrame),
    /// A track became audible (count a play).
    TrackStarted(TrackId),
    /// Non-fatal error (also stored in `PlayerState::last_error`).
    Error(String),
}

pub type EventSink = Arc<dyn Fn(PlayerEvent) + Send + Sync>;

#[derive(Clone, Default)]
pub struct PlayerOptions {
    pub backend: OutputBackend,
    pub eq: EqState,
    pub audio: AudioSettings,
}

enum Cmd {
    PlayContext(PlayContext),
    Toggle,
    Play,
    Pause,
    Stop,
    Next,
    Prev,
    Seek(f64),
    Volume(f32),
    Muted(bool),
    Shuffle(bool),
    Repeat(RepeatMode),
    StopAfterCurrent(bool),
    SetQueue(Vec<TrackId>),
    PlayNext(Vec<TrackId>),
    Enqueue(Vec<TrackId>),
    Eq(EqState),
    Headphone(Option<ParametricEq>),
    HeadphoneStrength(f32, f32),
    AutoEqEnabled(bool),
    AutoEqStrength(f32),
    Audio(AudioSettings),
    Viz(bool),
    Restore(PlayerState),
    Sync(Sender<()>),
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
}

struct Guard {
    tx: Sender<Cmd>,
    threads: Mutex<Vec<JoinHandle<()>>>,
}

impl Drop for Guard {
    fn drop(&mut self) {
        let _ = self.tx.send(Cmd::Shutdown);
        for t in self.threads.lock().drain(..) {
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
        });
        let (tx, rx) = unbounded::<Cmd>();
        let (dec_tx, dec_rx_cmd) = unbounded::<DecCmd>();
        let (dmsg_tx, dmsg_rx) = unbounded::<DecMsg>();
        let (viz_tx, viz_rx) = unbounded::<VizCmd>();
        let dec_thread = decoder_thread::spawn(dec_rx_cmd, dmsg_tx);
        let vsink = sink.clone();
        let viz_thread = viz::spawn(shared.clone(), viz_rx, Arc::new(move |f| vsink(PlayerEvent::Viz(f))));
        let view2 = view.clone();
        let engine = std::thread::Builder::new()
            .name("riff-engine".into())
            .spawn(move || {
                let (audio_tx, audio_rx) = bounded::<AudioEvent>(256);
                let (fault_tx, fault_rx) = unbounded::<String>();
                let (dev_tx, dev_rx) = bounded::<()>(16);
                #[cfg(windows)]
                let _watcher = match opts.backend {
                    OutputBackend::Wasapi => output::wasapi::DeviceWatcher::new(dev_tx).ok(),
                    _ => None,
                };
                #[cfg(not(windows))]
                drop(dev_tx);
                let _ = dec_tx.send(DecCmd::Settings {
                    gapless: opts.audio.gapless,
                    crossfade_ms: opts.audio.crossfade_ms,
                });
                let mut ctl = Ctl {
                    view: view2,
                    resolver,
                    sink,
                    backend: opts.backend,
                    st: PlayerState::default(),
                    eq: opts.eq,
                    hp: None,
                    hp_strength: 1.0,
                    hp_bass: 1.0,
                    auto_on: true,
                    auto_strength: 1.0,
                    audio: opts.audio,
                    order: Vec::new(),
                    order_pos: 0,
                    cur: None,
                    spliced: VecDeque::new(),
                    upcoming: None,
                    pending_start: None,
                    out: None,
                    dec_tx,
                    viz_tx,
                    audio_tx,
                    fault_tx,
                    epoch: 0,
                    next_seq: 1,
                    rng: (now_ms() as u64) | 1,
                    reopen_at: None,
                    resume_at: None,
                    fault_retries: 0,
                    fail_streak: 0,
                };
                ctl.publish();
                ctl.run(rx, dmsg_rx, audio_rx, fault_rx, dev_rx);
            })
            .expect("spawn engine thread");
        let guard = Arc::new(Guard { tx: tx.clone(), threads: Mutex::new(vec![engine, dec_thread, viz_thread]) });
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
        self.send(Cmd::PlayNext(ids))
    }
    pub fn enqueue(&self, ids: Vec<TrackId>) {
        self.send(Cmd::Enqueue(ids))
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
    /// Block until all previously sent commands were processed (tests / CLI).
    pub fn sync(&self) {
        let (tx, rx) = bounded(1);
        self.send(Cmd::Sync(tx));
        let _ = rx.recv_timeout(Duration::from_secs(10));
    }
}

// =============================================================================================
// Engine thread

#[derive(Debug, Clone, Copy, PartialEq)]
enum Origin {
    /// Position in the play order (`order`).
    Context(usize),
    Queue,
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

struct Ctl {
    view: Arc<View>,
    resolver: Arc<dyn TrackResolver>,
    sink: EventSink,
    backend: OutputBackend,
    st: PlayerState,
    eq: EqState,
    /// Headphone correction profile + strength / bass strength.
    hp: Option<ParametricEq>,
    hp_strength: f32,
    hp_bass: f32,
    auto_on: bool,
    auto_strength: f32,
    audio: AudioSettings,
    order: Vec<usize>,
    order_pos: usize,
    cur: Option<Entry>,
    spliced: VecDeque<Entry>,
    upcoming: Option<Entry>,
    /// Current track is selected but not loaded (restore / device lost): start here on play.
    pending_start: Option<f64>,
    out: Option<OutSlot>,
    dec_tx: Sender<DecCmd>,
    viz_tx: Sender<VizCmd>,
    audio_tx: Sender<AudioEvent>,
    fault_tx: Sender<String>,
    epoch: u32,
    next_seq: u64,
    rng: u64,
    reopen_at: Option<Instant>,
    /// Playback was interrupted by a device fault: try to resume at this time (bounded retries).
    resume_at: Option<Instant>,
    fault_retries: u32,
    fail_streak: u32,
}

impl Ctl {
    fn run(
        &mut self,
        rx: Receiver<Cmd>,
        dmsg: Receiver<DecMsg>,
        audio: Receiver<AudioEvent>,
        faults: Receiver<String>,
        dev: Receiver<()>,
    ) {
        loop {
            let next_timer = match (self.reopen_at, self.resume_at) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (a, b) => a.or(b),
            };
            let timeout = next_timer.map_or(Duration::from_secs(3600), |t| t.saturating_duration_since(Instant::now()));
            select! {
                recv(rx) -> m => match m {
                    Ok(Cmd::Shutdown) | Err(_) => break,
                    Ok(c) => self.command(c),
                },
                recv(audio) -> m => if let Ok(e) = m { self.audio_event(e) },
                recv(dmsg) -> m => if let Ok(m) = m { self.dec_msg(m) },
                recv(faults) -> m => if let Ok(f) = m { self.fault(f) },
                recv(dev) -> m => if m.is_ok() {
                    if self.follows_default() {
                        self.reopen_at = Some(Instant::now() + Duration::from_millis(400));
                    } else if self.resume_at.is_some() && self.audio.device_id.is_none() {
                        // Lost the device, Windows picked a new default: resume there soon.
                        self.resume_at = Some(Instant::now() + Duration::from_millis(400));
                    }
                },
                default(timeout) => self.timers(),
            }
        }
        self.close_output();
        let _ = self.dec_tx.send(DecCmd::Shutdown);
        let _ = self.viz_tx.send(VizCmd::Shutdown);
    }

    fn timers(&mut self) {
        let now = Instant::now();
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
                log::info!("player: resuming after device fault (attempt {})", self.fault_retries);
                self.st.last_error = None; // a failed attempt reports a fresh one
                let pos = self.pending_start.unwrap_or(0.0);
                self.start(c.track_id, c.origin, pos, true, false, 0);
            }
        }
    }

    // ---- helpers -------------------------------------------------------------------------

    fn emit(&self, e: PlayerEvent) {
        (self.sink)(e)
    }

    fn error(&mut self, msg: String) {
        log::warn!("player: {msg}");
        self.st.last_error = Some(msg.clone());
        self.emit(PlayerEvent::Error(msg));
    }

    fn rand(&mut self) -> u64 {
        let mut x = self.rng;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.rng = x;
        x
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

    fn hp_params(&self, fs: f64) -> HpParams {
        HpParams::from_filters(&self.hp_filters(), fs)
    }

    fn auto_of<'a>(&self, src: &'a TrackSource) -> Option<(&'a AutoEq, f32)> {
        src.auto_eq.as_ref().filter(|_| self.auto_on && self.auto_strength > 0.0).map(|a| (a, self.auto_strength))
    }

    /// Auto-EQ bank + combined headroom for `src` at the current device rate.
    fn corr(&self, src: &TrackSource) -> TrackCorr {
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
            self.st.shuffle,
        )
    }

    fn item(&self, e: &Entry) -> Item {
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
        self.st.position = self.heard_position();
        self.st.position_at = now_ms();
        self.st.output = self.output_info();
        if let Some(ctx) = self.st.context.as_mut() {
            if let Some(&i) = self.order.get(self.order_pos) {
                ctx.index = i;
            }
        }
        *self.view.state.lock() = self.st.clone();
        self.view.epoch.store(self.epoch, Ordering::Release);
        self.view.seq.store(self.cur.as_ref().map_or(u64::MAX, |c| c.seq), Ordering::Release);
    }

    fn emit_state(&mut self) {
        self.publish();
        self.emit(PlayerEvent::StateChanged(self.st.clone()));
    }

    fn out_cmd(&mut self, c: OutCmd) {
        if let Some(o) = self.out.as_mut() {
            let _ = o.ctl.push(c);
        }
    }

    fn follows_default(&self) -> bool {
        self.audio.device_id.is_none() && self.audio.mode == OutputMode::Shared && self.out.is_some()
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
            let mut rest: Vec<usize> = (0..n).filter(|&i| i != cur).collect();
            for i in (1..rest.len()).rev() {
                let j = (self.rand() % (i as u64 + 1)) as usize;
                rest.swap(i, j);
            }
            self.order = std::iter::once(cur).chain(rest).collect();
            self.order_pos = 0;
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

    /// The next item after a base (origin, track). `natural` = end of track (repeat-one and
    /// stop-after-current apply); manual next ignores them. `queue_skip` = queue items already
    /// spliced but not yet popped.
    fn compute_next(&self, base: Origin, base_track: Option<TrackId>, queue_skip: usize, natural: bool) -> Option<(TrackId, Origin)> {
        if natural && self.st.stop_after_current {
            return None;
        }
        if natural && self.st.repeat == RepeatMode::One {
            return base_track.map(|t| (t, Origin::Same));
        }
        if let Some(&t) = self.st.queue.get(queue_skip) {
            return Some((t, Origin::Queue));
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

    fn apply_origin(&mut self, origin: Origin, track: TrackId) {
        match origin {
            Origin::Queue => {
                if let Some(i) = self.st.queue.iter().position(|&t| t == track) {
                    self.st.queue.remove(i);
                }
            }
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
        if self.pending_start.is_some() {
            return;
        }
        let qskip = self.spliced.iter().filter(|e| e.origin == Origin::Queue).count();
        let next = self.compute_next(base.1, Some(base.2), qskip, true);
        let entry = next.and_then(|(tid, origin)| {
            let src = self.resolver.resolve(tid)?;
            let seq = match &self.upcoming {
                Some(u) if u.track_id == tid && u.origin == origin => u.seq,
                _ => {
                    self.next_seq += 1;
                    self.next_seq
                }
            };
            Some(Entry { seq, track_id: tid, origin, src, info: None, started: false })
        });
        let item = entry.as_ref().map(|e| self.item(e));
        self.upcoming = entry;
        let _ = self.dec_tx.send(DecCmd::SetNext { after_seq: base.0, item });
    }

    // ---- output lifecycle ------------------------------------------------------------------

    fn close_output(&mut self) {
        if let Some(o) = self.out.take() {
            o.stream.close();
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
        let shared = self.view.shared.clone();
        let events = self.audio_tx.clone();
        let mut make = |fmt: &OpenedFormat| -> Renderer {
            let cap = ((fmt.rate as f64 * RING_SECONDS) as usize * fmt.channels).max(8192);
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
        self.out = Some(OutSlot { stream, ctl: ctl_p, fmt });
        Ok(())
    }

    /// Close and reopen the output at the current position (device/mode change, default device
    /// changed). Paused → stays paused without a device.
    fn reopen_output(&mut self) {
        let pos = self.heard_position();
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

    /// Start `track` at `pos`. `play=false` → select it paused without opening the device.
    /// `advance` = apply its origin (queue pop / context index).
    fn start(&mut self, track: TrackId, origin: Origin, pos: f64, play: bool, advance: bool, attempts: u32) {
        let Some(src) = self.resolver.resolve(track) else {
            self.error(format!("Трек {track} не найден в библиотеке"));
            return self.skip_failed(track, origin, play, attempts);
        };
        let pos = if src.duration > 0.0 { pos.clamp(0.0, (src.duration - 0.05).max(0.0)) } else { pos.max(0.0) };
        // Resuming the current track mid-way (restored session, device lost, output reopened):
        // it was already counted as played — don't fire `TrackStarted` again.
        let resumed = pos > 0.0 && self.cur.as_ref().is_some_and(|c| c.track_id == track && c.started);
        self.spliced.clear();
        self.upcoming = None;
        if advance {
            self.apply_origin(origin, track);
        }
        if !play {
            self.close_output();
            self.epoch += 1;
            let _ = self.dec_tx.send(DecCmd::Stop { epoch: self.epoch });
            self.next_seq += 1;
            self.st.duration = src.duration;
            self.cur = Some(Entry { seq: self.next_seq, track_id: track, origin, src, info: None, started: resumed });
            self.pending_start = Some(pos);
            self.st.track_id = Some(track);
            self.st.position = pos;
            self.st.status = PlaybackStatus::Paused;
            self.emit_state();
            return;
        }
        let dec = match open_decoder(&src.path, src.cue_start.unwrap_or(0.0), src.cue_end) {
            Ok(d) => d,
            Err(e) => {
                self.error(format!("Не удалось открыть {}: {e:#}", src.path.display()));
                return self.skip_failed(track, origin, play, attempts);
            }
        };
        let info = dec.info().clone();
        if let Err(e) = self.ensure_output(&info) {
            self.error(format!("Вывод звука недоступен: {e:#}"));
            self.next_seq += 1;
            self.cur = Some(Entry { seq: self.next_seq, track_id: track, origin, src, info: None, started: resumed });
            self.pending_start = Some(pos);
            self.st.track_id = Some(track);
            self.st.position = pos;
            self.st.status = PlaybackStatus::Paused;
            self.emit_state();
            return;
        }
        self.epoch += 1;
        self.next_seq += 1;
        let duration = if src.duration > 0.0 { src.duration } else { info.duration.unwrap_or(0.0) };
        let entry = Entry { seq: self.next_seq, track_id: track, origin, src, info: Some(info), started: resumed };
        let item = self.item(&entry);
        let epoch = self.epoch;
        self.out_cmd(OutCmd::Flush(epoch));
        self.out_cmd(OutCmd::Play);
        let _ = self.dec_tx.send(DecCmd::Play { epoch, item, start_sec: pos, decoder: Some(dec) });
        self.cur = Some(entry);
        self.pending_start = None;
        self.fail_streak = 0;
        self.st.track_id = Some(track);
        self.st.duration = duration;
        self.st.position = pos;
        self.st.status = PlaybackStatus::Playing;
        self.announce_next();
        self.emit_state();
    }

    /// After `track` failed to start: move past it and try the following one.
    fn skip_failed(&mut self, track: TrackId, origin: Origin, play: bool, attempts: u32) {
        let limit = self.order.len() as u32 + self.st.queue.len() as u32 + 1;
        if attempts >= limit.min(50) {
            self.stop_playback();
            return;
        }
        // Treat the failed one as played so the cursor moves on.
        self.apply_origin(origin, track);
        let base = if origin == Origin::Same { Origin::Single } else { origin };
        match self.compute_next(base, Some(track), 0, false) {
            Some((t, o)) if t != track || o != origin => self.start(t, o, 0.0, play, true, attempts + 1),
            _ => self.stop_playback(),
        }
    }

    fn stop_playback(&mut self) {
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
                    self.apply_origin(e.origin, e.track_id);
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
                if let Some(up) = self.upcoming.take() {
                    // Not spliced (exclusive rate change / gapless off): start it fresh.
                    self.start(up.track_id, up.origin, 0.0, true, true, 0);
                } else {
                    self.st.stop_after_current = false;
                    self.stop_playback();
                }
            }
        }
    }

    fn dec_msg(&mut self, m: DecMsg) {
        match m {
            DecMsg::Spliced { seq, info } => {
                if let Some(mut u) = self.upcoming.take() {
                    if u.seq == seq {
                        u.info = Some(info);
                        self.spliced.push_back(u);
                        self.announce_next();
                    } else {
                        self.upcoming = Some(u);
                    }
                }
            }
            DecMsg::Error { seq, msg, fatal } => {
                self.error(format!("Ошибка декодирования: {msg}"));
                if self.upcoming.as_ref().is_some_and(|u| u.seq == seq) {
                    // The announced next track can't be opened: announce the one after it.
                    let u = self.upcoming.take().unwrap();
                    self.fail_streak += 1;
                    if u.origin == Origin::Queue {
                        if let Some(i) = self.st.queue.iter().position(|&t| t == u.track_id) {
                            self.st.queue.remove(i);
                        }
                    }
                    let base_seq = self.spliced.back().or(self.cur.as_ref()).map(|b| b.seq);
                    let Some(base_seq) = base_seq else { return };
                    let qskip = self.spliced.iter().filter(|e| e.origin == Origin::Queue).count();
                    let next = if self.fail_streak > 20 || u.origin == Origin::Same {
                        None
                    } else {
                        self.compute_next(u.origin, Some(u.track_id), qskip, true)
                    };
                    let entry = next.and_then(|(tid, origin)| {
                        let src = self.resolver.resolve(tid)?;
                        self.next_seq += 1;
                        Some(Entry { seq: self.next_seq, track_id: tid, origin, src, info: None, started: false })
                    });
                    let item = entry.as_ref().map(|e| self.item(e));
                    self.upcoming = entry;
                    let _ = self.dec_tx.send(DecCmd::SetNext { after_seq: base_seq, item });
                    self.emit_state();
                } else if fatal && self.cur.as_ref().is_some_and(|c| c.seq == seq) && self.spliced.is_empty() {
                    // The current track could not be (re)opened by the decoder (e.g. file vanished
                    // before a seek): nothing is playing — move on. Mid-stream errors (not fatal)
                    // need nothing: the decoder already continued as if the track had ended.
                    let c = self.cur.clone().unwrap();
                    match self.compute_next(c.origin, Some(c.track_id), 0, false) {
                        Some((t, o)) if t != c.track_id => self.start(t, o, 0.0, true, true, 1),
                        _ => self.stop_playback(),
                    }
                } else {
                    self.emit_state();
                }
            }
        }
    }

    fn fault(&mut self, msg: String) {
        let pos = self.heard_position();
        let was_playing = self.st.status == PlaybackStatus::Playing;
        self.close_output();
        self.error(format!("Ошибка устройства вывода: {msg}"));
        // Device invalidated (unplugged, format changed in Windows settings, exclusive grab by
        // another app…): retry a few times with back-off; a default-device change retries sooner.
        if was_playing && self.cur.is_some() && self.fault_retries < 3 {
            self.fault_retries += 1;
            self.resume_at = Some(Instant::now() + Duration::from_millis(600 * self.fault_retries as u64));
        }
        if self.cur.is_some() && self.st.status != PlaybackStatus::Stopped {
            self.pending_start = Some(pos);
            self.st.position = pos;
            self.st.status = PlaybackStatus::Paused;
        }
        self.emit_state();
    }

    // ---- commands ------------------------------------------------------------------------------

    fn command(&mut self, c: Cmd) {
        // A user action that (re)starts playback starts with a clean error slate.
        if matches!(c, Cmd::PlayContext(_) | Cmd::Play | Cmd::Next | Cmd::Prev)
            || matches!(&c, Cmd::Toggle if self.st.status != PlaybackStatus::Playing)
        {
            self.st.last_error = None;
        }
        if matches!(c, Cmd::PlayContext(_) | Cmd::Play | Cmd::Pause | Cmd::Stop | Cmd::Toggle | Cmd::Next | Cmd::Prev | Cmd::Restore(_)) {
            self.resume_at = None;
        }
        match c {
            Cmd::Shutdown => {}
            Cmd::Sync(tx) => {
                let _ = tx.send(());
            }
            Cmd::PlayContext(ctx) => {
                if ctx.track_ids.is_empty() {
                    return;
                }
                let mut ctx = ctx;
                ctx.index = ctx.index.min(ctx.track_ids.len() - 1);
                let track = ctx.track_ids[ctx.index];
                self.st.context = Some(ctx);
                self.st.last_error = None;
                self.cur = None;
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
                    } else if let Some(&t) = self.st.queue.first() {
                        self.start(t, Origin::Queue, 0.0, true, true, 0);
                    }
                }
            },
            Cmd::Pause => {
                if self.st.status == PlaybackStatus::Playing {
                    let pos = self.heard_position();
                    self.out_cmd(OutCmd::Pause);
                    self.st.status = PlaybackStatus::Paused;
                    self.st.position = pos;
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
                match self.compute_next(c.origin, Some(c.track_id), 0, false) {
                    Some((t, o)) => self.start(t, o, 0.0, true, true, 0),
                    None => self.stop_playback(),
                }
            }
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
                self.st.volume = v.clamp(0.0, 1.0);
                let g = volume_gain(self.st.volume, self.st.muted);
                self.out_cmd(OutCmd::Volume(g));
                self.emit_state();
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
                self.st.queue = q;
                self.announce_next();
                self.emit_state();
            }
            Cmd::PlayNext(ids) => {
                let mut q = ids;
                q.append(&mut self.st.queue);
                self.st.queue = q;
                self.announce_next();
                self.emit_state();
            }
            Cmd::Enqueue(ids) => {
                self.st.queue.extend(ids);
                self.announce_next();
                self.emit_state();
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
                self.refresh_corr();
            }
            Cmd::HeadphoneStrength(s, b) => {
                self.hp_strength = if s.is_finite() { s.clamp(0.0, 1.0) } else { 1.0 };
                self.hp_bass = if b.is_finite() { b.clamp(0.0, 1.0) } else { 1.0 };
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
            Cmd::Audio(s) => {
                let old = std::mem::replace(&mut self.audio, s.clone());
                *self.view.audio.lock() = s.clone();
                let _ = self.dec_tx.send(DecCmd::Settings { gapless: s.gapless, crossfade_ms: s.crossfade_ms });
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
                self.st.volume = s.volume.clamp(0.0, 1.0);
                self.st.muted = s.muted;
                self.st.shuffle = s.shuffle;
                self.st.repeat = s.repeat;
                self.st.stop_after_current = s.stop_after_current;
                self.st.queue = s.queue.clone();
                self.st.context = s.context.clone();
                self.cur = None;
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
        if let Some(c) = self.cur.as_ref() {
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
        let s = if dur > 0.0 { s.clamp(0.0, (dur - 0.05).max(0.0)) } else { s.max(0.0) };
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

#[cfg(test)]
#[path = "player_tests.rs"]
mod tests;
