//! The decoder (producer) thread: turns tracks into device-format samples in the ring buffer.
//!
//! Owns the current decoder, the pre-opened next decoder and the `StreamProcessor`
//! (channel map + resampler). Commands come from the controller (`DecCmd`); results go back as
//! `DecMsg`. The thread never touches the device.
//!
//! Gapless: when the current decoder hits its range end and the controller has announced the next
//! item (`SetNext`), the next decoder's samples are appended to the same ring right after the last
//! frame of the current one, with a `Start` marker at the exact boundary. Cases:
//! - *CUE continuation* (same file, next range starts where this one ends): the same decoder just
//!   continues (`set_end`) — sample-exact, no reopen.
//! - same source format: the `StreamProcessor` (and resampler state) is kept — seamless.
//! - different rate in shared mode: old resampler tail is flushed, a new one starts — continuous.
//! - exclusive mode needing a different device rate, or `gapless == false`: `Eos` is pushed; the
//!   controller restarts the next track fresh (device reopened at the new rate — small gap).
//!
//! Crossfade (`crossfade_ms > 0`, next not from the same album): the last N ms of the current track
//! are mixed equal-power with the start of the next one.
//!
//! If the controller hasn't said what comes next yet (`next_known == false`) the thread waits at
//! the end of the current track instead of ending the stream.
//!
//! **This thread never opens a decoder.** An open can block for seconds (cold disk, network
//! source, ffmpeg spawn) and the ring holds 1–2 s: the track that is still playing would drop
//! out. The next track is requested from `opener.rs` ~15 s before the end (plus the crossfade
//! length) and arrives as `DecCmd::Opened`; meanwhile the current track keeps being decoded. If
//! the track ends first the thread simply waits (silence, not a blocked thread — `Stop`, a seek
//! or a new `Play` are handled at once); an open that takes longer than `OPEN_TIMEOUT` is
//! reported as failed and the controller announces the track after it. The same goes for a seek
//! that needs a decoder this thread no longer has (`Play` without one).
//!
//! Every sample read from a decoder is sanitized (`dsp::sanitize`: NaN / Inf → 0) before it goes
//! anywhere near the resampler or the ring.
//!
//! A panic in here (a decoder bug on a malformed file) is caught: the thread restarts with a
//! clean state and tells the controller (`DecMsg::Panicked`), which pauses at the heard position.

use crate::decode::{source_error_kind, Decoder, SourceErrorKind, SourceInfo};
use crate::dsp::{sanitize, TrackCorr};
use crate::opener::{self, panic_text, OpenResult};
use crate::output::choose_exclusive_rate;
use crate::pipeline::{Marker, MarkerKind};
use crate::resample::StreamProcessor;
use crossbeam_channel::{Receiver, RecvTimeoutError, Sender};
use rtrb::Producer;
use std::collections::VecDeque;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::time::{Duration, Instant};

/// The next track is opened this long before the current one ends (plus the crossfade length).
const PREOPEN_SECS: u64 = 15;
/// An open that has not finished after this long counts as failed.
const OPEN_TIMEOUT: Duration = Duration::from_secs(20);
/// Waiting for the next decoder (crossfade start) is only allowed while the ring holds at least
/// this much audio.
const HOLD_MIN_SECS: f64 = 0.35;

/// A playable unit as the decoder thread sees it.
#[derive(Debug, Clone)]
pub(crate) struct Item {
    pub seq: u64,
    pub path: PathBuf,
    /// Absolute range start in the file (CUE), 0 for whole files.
    pub start: f64,
    pub end: Option<f64>,
    /// Linear ReplayGain factor.
    pub rg: f32,
    /// Per-track correction (auto-EQ + headroom) for the `Start` marker.
    pub corr: TrackCorr,
    /// Album identity for "gapless-adjacent" decisions (no crossfade inside an album).
    pub album: Option<i64>,
}

#[derive(Debug, Clone)]
pub(crate) struct TargetFormat {
    pub rate: u32,
    pub channels: usize,
    pub exclusive: bool,
    pub supported_rates: Vec<u32>,
}

#[allow(clippy::large_enum_variant)] // a handful of commands per track
pub(crate) enum DecCmd {
    Attach { ring: Producer<f32>, markers: Producer<Marker>, fmt: TargetFormat },
    Detach,
    /// Start `item` at `start_sec` (relative to the item start) in a new epoch. `decoder` is an
    /// already opened decoder (unpositioned) or None → reuse the current one (seek); if this
    /// thread no longer has it, it is opened off-thread first.
    Play { epoch: u32, item: Item, start_sec: f64, decoder: Option<Box<dyn Decoder>> },
    SetNext { after_seq: u64, item: Option<Item> },
    Stop { epoch: u32 },
    Settings { gapless: bool, crossfade_ms: u32 },
    /// Result of an open this thread requested from `opener.rs`.
    Opened { token: u64, result: OpenResult },
    /// Tests / `riff-play`: shorten the open timeout.
    Tune { open_timeout: Duration },
    Shutdown,
}

/// What kind of failure a `DecMsg::Error` is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DecErr {
    /// Opening failed (or timed out): the decoder holds nothing for this item.
    Open,
    /// Mid-stream decode error: decoding moved on as if the track had ended there.
    Stream,
    /// Mid-stream network-class error (timeout, connection lost): the stream was ended there
    /// (`Eos`) and nothing follows — the controller pauses instead of running through the queue.
    Stalled,
}

#[derive(Debug)]
pub(crate) enum DecMsg {
    /// `seq` was appended gaplessly (or via crossfade) after the current item.
    Spliced { seq: u64, info: SourceInfo },
    /// Opening / decoding `seq` failed (`err` keeps the typed cause for classification).
    Error { seq: u64, err: anyhow::Error, kind: DecErr },
    /// The thread panicked and restarted with a clean state: nothing is being decoded.
    Panicked { msg: String },
}

struct Active {
    item: Item,
    dec: Box<dyn Decoder>,
    eof: bool,
}

struct NextSlot {
    item: Item,
    dec: Option<Box<dyn Decoder>>,
    continuation: bool,
    /// An open is in flight: (token, requested at).
    opening: Option<(u64, Instant)>,
    /// When this item's decoder was first asked for (the open time-out counts from here: a
    /// request the saturated opener turned away is repeated, see `OPEN_RETRY`).
    asked: Option<Instant>,
}

/// A `Play` waiting for its decoder to be opened off-thread.
struct PendingPlay {
    /// Token of the open in flight (0 = none: waiting for `retry_at`).
    token: u64,
    item: Item,
    start_sec: f64,
    since: Instant,
    /// The opener was saturated: ask again at this time.
    retry_at: Option<Instant>,
}

struct Out {
    ring: Producer<f32>,
    markers: Producer<Marker>,
    fmt: TargetFormat,
    pushed: u64,
    pend_markers: VecDeque<Marker>,
}

struct Xfade {
    b: Active,
    proc_b: StreamProcessor,
    total: u64,
    done: u64,
    xa: Vec<f32>,
    xb: Vec<f32>,
}

struct St {
    msgs: Sender<DecMsg>,
    /// This thread's own command channel (opener results come back through it → they wake it).
    self_tx: Sender<DecCmd>,
    out: Option<Out>,
    cur: Option<Active>,
    proc: Option<StreamProcessor>,
    next: Option<NextSlot>,
    next_known: bool,
    pending_play: Option<PendingPlay>,
    xfade: Option<Xfade>,
    pending: Vec<f32>,
    pend_off: usize,
    epoch: u32,
    gapless: bool,
    xfade_ms: u32,
    read_buf: Vec<f32>,
    open_token: u64,
    open_timeout: Duration,
    /// Non-finite samples replaced so far, and the item the warning was last logged for.
    bad_samples: u64,
    bad_logged_seq: Option<u64>,
    /// Waiting (ring still well filled) for the next decoder so a crossfade can start on time.
    hold: bool,
    /// `read_buf` holds a chunk that crosses the crossfade start and was held back; this is the
    /// current decoder's `remaining_frames()` from before that read.
    held_rem: Option<u64>,
    /// A new epoch began (`Play`) while the ring may still be full of the previous epoch's audio
    /// (it is, in steady playback): hold the new samples back until the renderer has thrown the
    /// old ones away — see `primed`. Set at the time of the `Play`.
    prime: Option<Instant>,
    /// When the next track's open was last requested (see `NEXT_OPEN_GAP`).
    last_next_open: Option<Instant>,
}

/// Opens of the *next* track are requested at most this often. Every re-announcement with a
/// different item (repeat / queue / shuffle toggled back and forth) would otherwise start another
/// opener thread at once; a burst of them hit the opener's in-flight cap, which failed the open of
/// a perfectly good track.
const NEXT_OPEN_GAP: Duration = Duration::from_millis(15);

/// The opener had no free slot (`opener::OpenerBusy`: its threads all hang on a stalled disk /
/// dead share — usually opens nobody waits for any more): the request is repeated this often
/// until the open time-out. Not the track's fault, so no error is reported for it.
const OPEN_RETRY: Duration = Duration::from_millis(40);

fn is_busy(r: &OpenResult) -> bool {
    r.as_ref().err().is_some_and(|e| e.downcast_ref::<opener::OpenerBusy>().is_some())
}

/// While priming, the ring is polled this often (it frees up within one device period) …
const PRIME_POLL: Duration = Duration::from_millis(1);
/// … but not for longer than this (a renderer that is not running must not cost a busy thread).
const PRIME_FAST_FOR: Duration = Duration::from_millis(300);

pub(crate) fn spawn(rx: Receiver<DecCmd>, self_tx: Sender<DecCmd>, msgs: Sender<DecMsg>) -> std::thread::JoinHandle<()> {
    std::thread::Builder::new()
        .name("riff-decoder".into())
        .spawn(move || {
            raise_priority();
            let (mut gapless, mut xfade_ms) = (true, 0);
            loop {
                let mut st = St::new(msgs.clone(), self_tx.clone(), gapless, xfade_ms);
                match catch_unwind(AssertUnwindSafe(|| st.run(&rx))) {
                    Ok(()) => return, // shutdown
                    Err(p) => {
                        // A decoder / resampler bug on some file. The state may be half-updated:
                        // throw all of it away (also the ring producers — the controller closes
                        // the output and attaches a fresh one) and start over.
                        let msg = panic_text(p.as_ref());
                        log::error!("decoder thread panicked: {msg}; restarting with a clean state");
                        (gapless, xfade_ms) = (st.gapless, st.xfade_ms);
                        if catch_unwind(AssertUnwindSafe(move || drop(st))).is_err() {
                            log::error!("decoder thread: dropping the old state panicked too");
                        }
                        let _ = msgs.send(DecMsg::Panicked { msg });
                    }
                }
            }
        })
        .expect("spawn decoder thread")
}

/// The producer must keep a 1 s ring filled while the library scans / analyzes loudness on every
/// core: run slightly above normal priority (the output thread itself is MMCSS "Pro Audio").
/// The engine thread uses it too: a transport command (pause, seek, next) must not wait a
/// scheduler quantum or two behind a library scan — it does very little work per message.
pub(crate) fn raise_priority() {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_ABOVE_NORMAL};
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
    }
}

fn is_continuation(a: &Item, b: &Item) -> bool {
    a.path == b.path && a.end.is_some_and(|e| (b.start - e).abs() < 1e-3)
}

/// Read the next chunk and sanitize what was appended (NaN / Inf → 0). `bad` counts replacements.
fn read_clean(dec: &mut dyn Decoder, buf: &mut Vec<f32>, bad: &mut u64) -> anyhow::Result<bool> {
    let from = buf.len();
    let more = dec.read(buf)?;
    if buf.len() > from {
        *bad += sanitize(&mut buf[from..]) as u64;
    }
    Ok(more)
}

fn open_timed_out(limit: Duration) -> anyhow::Error {
    anyhow::Error::new(std::io::Error::new(std::io::ErrorKind::TimedOut, format!("the source did not open within {} s", limit.as_secs_f32())))
}

impl St {
    fn new(msgs: Sender<DecMsg>, self_tx: Sender<DecCmd>, gapless: bool, xfade_ms: u32) -> St {
        St {
            msgs,
            self_tx,
            out: None,
            cur: None,
            proc: None,
            next: None,
            next_known: false,
            pending_play: None,
            xfade: None,
            pending: Vec::with_capacity(1 << 16),
            pend_off: 0,
            epoch: 0,
            gapless,
            xfade_ms,
            read_buf: Vec::with_capacity(1 << 15),
            open_token: 0,
            open_timeout: OPEN_TIMEOUT,
            bad_samples: 0,
            bad_logged_seq: None,
            hold: false,
            held_rem: None,
            prime: None,
            last_next_open: None,
        }
    }

    /// May samples go into the ring? Not while a new epoch has just begun and the ring is still
    /// (more than half) full of the previous epoch's audio.
    ///
    /// In steady playback the ring is full when a seek / a new track arrives. Its stale content is
    /// discarded by the renderer once it has faded out (≤ one device period later). Pushing the
    /// first new samples into whatever sliver of space is free meanwhile meant: the renderer
    /// plays that sliver (10–90 ms), runs dry — this thread was asleep waiting for room — and
    /// resumes one or two periods later: a dropout with two hard edges right after every seek
    /// (found on the K11 verification run as "1 underrun, 1920 frames" per seek). So the first
    /// samples wait until the old ones are gone and then go in in one piece, with this thread
    /// awake and far ahead of real time.
    fn primed(&self) -> bool {
        if self.prime.is_none() {
            return true;
        }
        self.out.as_ref().is_none_or(|o| o.ring.slots() * 2 >= o.ring.buffer().capacity())
    }

    /// Seconds of device audio waiting in the ring (plus what is pending for it).
    fn buffered_secs(&self) -> f64 {
        let Some(o) = self.out.as_ref() else { return 0.0 };
        let samples = o.ring.buffer().capacity() - o.ring.slots() + self.pending_len();
        samples as f64 / (o.fmt.channels.max(1) as f64 * o.fmt.rate.max(1) as f64)
    }

    /// The next decoder is being opened and the ring holds enough audio to wait for it without
    /// risking a dropout in the current track.
    fn may_wait_for_next_open(&self) -> bool {
        self.next.as_ref().is_some_and(|n| n.opening.is_some()) && self.buffered_secs() >= HOLD_MIN_SECS
    }

    fn run(&mut self, rx: &Receiver<DecCmd>) {
        loop {
            let first = if self.has_work() {
                rx.try_recv().map_err(|e| match e {
                    crossbeam_channel::TryRecvError::Empty => RecvTimeoutError::Timeout,
                    crossbeam_channel::TryRecvError::Disconnected => RecvTimeoutError::Disconnected,
                })
            } else if self.idle() {
                // Nothing to produce until the controller says so: sleep (no idle wake-ups).
                rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
            } else if self.prime.is_some_and(|t| t.elapsed() < PRIME_FAST_FOR) {
                // A new epoch waits for the renderer to discard the old audio (≤ one device
                // period): look again soon — this wait is part of the seek latency.
                rx.recv_timeout(PRIME_POLL)
            } else {
                // Ring full, waiting for `SetNext` or for an open: the ring holds ≥ 1 s; 10 ms
                // polls cost nothing (an `Opened` result wakes the thread at once anyway).
                rx.recv_timeout(Duration::from_millis(10))
            };
            match first {
                Ok(c) => {
                    if !self.handle(c) {
                        return;
                    }
                    while let Ok(c) = rx.try_recv() {
                        if !self.handle(c) {
                            return;
                        }
                    }
                }
                Err(RecvTimeoutError::Disconnected) => return,
                Err(RecvTimeoutError::Timeout) => {}
            }
            self.check_open_timeouts();
            if !self.pump() {
                continue;
            }
            self.step();
            self.pump();
        }
    }

    /// No stream to feed and nothing in flight: only a command can create work.
    fn idle(&self) -> bool {
        if self.pending_play.is_some() {
            return false; // its timeout must be checked
        }
        match self.out.as_ref() {
            None => true,
            Some(o) => self.cur.is_none() && self.xfade.is_none() && self.pending_len() == 0 && o.pend_markers.is_empty(),
        }
    }

    fn pending_len(&self) -> usize {
        self.pending.len() - self.pend_off
    }

    /// At the end of the current track, and the next one's decoder is not here yet.
    fn waiting_for_next_open(&self) -> bool {
        self.gapless && self.next.as_ref().is_some_and(|n| !n.continuation && n.dec.is_none())
    }

    fn has_work(&self) -> bool {
        let Some(out) = self.out.as_ref() else { return false };
        if !self.primed() {
            return false; // the previous epoch's audio is still in the ring (see `primed`)
        }
        let space = out.ring.slots();
        if self.pending_len() > 0 {
            return space >= self.pending_len().min(4096);
        }
        let Some(c) = self.cur.as_ref() else { return false };
        if self.hold {
            return false; // waiting for the next decoder (10 ms polls; `Opened` wakes at once)
        }
        let room = space >= 16384.min(out.ring.buffer().capacity() / 2);
        if !c.eof || self.xfade.is_some() {
            room
        } else {
            // At EOF: something to do only once the controller said what follows — and, if that
            // needs a decoder, once it has arrived (otherwise this would spin).
            self.next_known && !self.waiting_for_next_open() && room
        }
    }

    /// Logical sample index of the next sample we will produce.
    fn logical(&self) -> u64 {
        self.out.as_ref().map_or(0, |o| o.pushed) + self.pending_len() as u64
    }

    fn push_marker(&mut self, kind: MarkerKind) {
        self.push_marker_ahead(kind, 0)
    }

    /// A marker `ahead` samples after what has been produced so far.
    fn push_marker_ahead(&mut self, kind: MarkerKind, ahead: u64) {
        let at = self.logical() + ahead;
        let epoch = self.epoch;
        if let Some(o) = self.out.as_mut() {
            o.pend_markers.push_back(Marker { at, epoch, kind });
        }
    }

    /// Samples the resampler still owes for the input it was given (0 without resampling). The
    /// next track spliced into the same processor becomes audible that much later than "now":
    /// without this its `Start` marker — the track change, the ReplayGain / auto-EQ switch — sat
    /// up to a resampler block (≈ 50 ms for 44.1 → 192 kHz) before the audible boundary.
    fn splice_backlog(&self) -> u64 {
        self.proc.as_ref().map_or(0, |p| p.backlog_frames() * p.dst_ch as u64)
    }

    /// Move pending markers/samples into the rings. Returns false if blocked by a full ring.
    fn pump(&mut self) -> bool {
        let primed = self.primed();
        let Some(o) = self.out.as_mut() else {
            self.pending.clear();
            self.pend_off = 0;
            self.prime = None;
            return true;
        };
        // Markers always go first: the renderer needs the new epoch's `Start` to know where the
        // stale audio ends.
        while let Some(m) = o.pend_markers.front() {
            if o.markers.push(*m).is_err() {
                break;
            }
            o.pend_markers.pop_front();
        }
        if !primed {
            return false; // samples wait until the renderer has discarded the previous epoch
        }
        self.prime = None;
        let mut avail = self.pending.len() - self.pend_off;
        if let Some(m) = o.pend_markers.front() {
            // Never let samples run past an undelivered marker.
            avail = avail.min(m.at.saturating_sub(o.pushed) as usize);
        }
        let n = avail.min(o.ring.slots());
        if n > 0 {
            if let Ok(mut c) = o.ring.write_chunk(n) {
                let (a, b) = c.as_mut_slices();
                let src = &self.pending[self.pend_off..self.pend_off + n];
                a.copy_from_slice(&src[..a.len()]);
                b.copy_from_slice(&src[a.len()..]);
                c.commit_all();
            }
            self.pend_off += n;
            o.pushed += n as u64;
        }
        if self.pend_off == self.pending.len() {
            self.pending.clear();
            self.pend_off = 0;
            true
        } else {
            if self.pend_off > (1 << 18) {
                self.pending.drain(..self.pend_off);
                self.pend_off = 0;
            }
            false
        }
    }

    fn send_err(&self, seq: u64, err: anyhow::Error, kind: DecErr) {
        log::warn!("decoder: {kind:?} error (seq {seq}): {err:#}");
        let _ = self.msgs.send(DecMsg::Error { seq, err, kind });
    }

    fn new_token(&mut self) -> u64 {
        self.open_token += 1;
        self.open_token
    }

    /// Ask the opener for `item`'s decoder; the result arrives as `DecCmd::Opened { token, .. }`.
    fn request_open(&self, token: u64, item: &Item) {
        let tx = self.self_tx.clone();
        opener::open_async(item.path.clone(), item.start, item.end, move |result| {
            let _ = tx.send(DecCmd::Opened { token, result });
        });
    }

    /// Start opening the announced next track (once).
    fn request_next_open(&mut self) {
        if self.next.as_ref().is_none_or(|n| n.continuation || n.dec.is_some() || n.opening.is_some()) {
            return;
        }
        if self.last_next_open.is_some_and(|t| t.elapsed() < NEXT_OPEN_GAP) {
            return; // asked a moment ago (for an item that was replaced since): the callers retry
        }
        self.last_next_open = Some(Instant::now());
        let token = self.new_token();
        let n = self.next.as_mut().expect("checked above");
        let now = Instant::now();
        n.opening = Some((token, now));
        n.asked.get_or_insert(now);
        let item = n.item.clone();
        self.request_open(token, &item);
    }

    /// The next track's decoder if it is here; otherwise make sure it is being opened.
    fn take_next_decoder(&mut self) -> Option<Box<dyn Decoder>> {
        if let Some(d) = self.next.as_mut()?.dec.take() {
            return Some(d);
        }
        self.request_next_open();
        None
    }

    /// Opens that take too long count as failed (the late result is dropped when it arrives);
    /// a `Play` the saturated opener turned away is requested again.
    fn check_open_timeouts(&mut self) {
        let limit = self.open_timeout;
        if self.pending_play.as_ref().is_some_and(|p| p.since.elapsed() > limit) {
            let p = self.pending_play.take().expect("checked above");
            self.send_err(p.item.seq, open_timed_out(limit), DecErr::Open);
        }
        if self.pending_play.as_ref().is_some_and(|p| p.retry_at.is_some_and(|t| t <= Instant::now())) {
            let token = self.new_token();
            let p = self.pending_play.as_mut().expect("checked above");
            p.retry_at = None;
            p.token = token;
            let item = p.item.clone();
            self.request_open(token, &item);
        }
        // (counted from the first request: `opening` is empty between two attempts)
        if self.next.as_ref().is_some_and(|n| n.dec.is_none() && n.asked.is_some_and(|since| since.elapsed() > limit)) {
            let seq = self.next.take().expect("checked above").item.seq;
            self.next_known = false; // wait for the controller to pick a replacement
            self.send_err(seq, open_timed_out(limit), DecErr::Open);
        }
    }

    fn handle(&mut self, c: DecCmd) -> bool {
        match c {
            DecCmd::Shutdown => return false,
            DecCmd::Attach { ring, markers, fmt } => {
                self.reset_stream();
                self.proc = None;
                self.out = Some(Out { ring, markers, fmt, pushed: 0, pend_markers: VecDeque::new() });
            }
            DecCmd::Detach => {
                self.reset_stream();
                self.cur = None;
                self.next = None;
                self.next_known = false;
                self.pending_play = None;
                self.out = None;
            }
            DecCmd::Stop { epoch } => {
                self.epoch = epoch;
                self.reset_stream();
                self.cur = None;
                self.next = None;
                self.next_known = false;
                self.pending_play = None;
            }
            DecCmd::Settings { gapless, crossfade_ms } => {
                self.gapless = gapless;
                self.xfade_ms = crossfade_ms;
            }
            DecCmd::Tune { open_timeout } => self.open_timeout = open_timeout,
            DecCmd::SetNext { after_seq, item } => {
                // During a crossfade the decoder's "current" for planning purposes is the incoming
                // track; while a `Play` waits for its decoder it is that item.
                let base = match (self.xfade.as_ref(), self.cur.as_ref(), self.pending_play.as_ref()) {
                    (Some(x), _, _) => Some(&x.b.item),
                    (None, Some(c), _) => Some(&c.item),
                    (None, None, Some(p)) => Some(&p.item),
                    (None, None, None) => None,
                };
                let Some(base) = base.cloned() else { return true };
                if base.seq != after_seq {
                    return true; // stale
                }
                self.next_known = true;
                match item {
                    None => self.next = None,
                    Some(it) => {
                        let same = self.next.as_ref().is_some_and(|n| {
                            n.item.seq == it.seq && n.item.path == it.path && n.item.start == it.start
                        });
                        if same {
                            if let Some(n) = self.next.as_mut() {
                                n.item = it; // refresh RG etc., keep the pre-opened decoder
                            }
                        } else {
                            let continuation = is_continuation(&base, &it);
                            // (a decoder still being opened for the replaced item is dropped
                            // when it arrives: its token is gone)
                            self.next = Some(NextSlot { item: it, dec: None, continuation, opening: None, asked: None });
                        }
                    }
                }
            }
            DecCmd::Play { epoch, item, start_sec, decoder } => {
                self.epoch = epoch;
                self.reset_stream();
                self.pending_play = None;
                if let Some(o) = self.out.as_mut() {
                    o.pend_markers.clear();
                }
                let reuse = decoder.is_none() && self.cur.as_ref().is_some_and(|c| c.item.seq == item.seq);
                // New current item: a `next` announced for the old one no longer applies.
                if self.cur.as_ref().map(|c| c.item.seq) != Some(item.seq) {
                    self.next = None;
                    self.next_known = false;
                }
                match decoder {
                    Some(d) => self.begin_play(item, start_sec, d, false),
                    None if reuse => {
                        let d = self.cur.take().map(|c| c.dec).expect("reuse");
                        self.begin_play(item, start_sec, d, true);
                    }
                    None => {
                        // The decoder of this item is gone (it was spliced past already): open it
                        // off-thread — this thread stays responsive to the next command.
                        self.cur = None;
                        let token = self.new_token();
                        self.request_open(token, &item);
                        self.pending_play = Some(PendingPlay { token, item, start_sec, since: Instant::now(), retry_at: None });
                    }
                }
            }
            DecCmd::Opened { token, result } => {
                if self.pending_play.as_ref().is_some_and(|p| p.token == token) {
                    if is_busy(&result) {
                        // not tried at all: again shortly (`check_open_timeouts`), until the time-out
                        let p = self.pending_play.as_mut().expect("checked above");
                        p.token = 0;
                        p.retry_at = Some(Instant::now() + OPEN_RETRY);
                        return true;
                    }
                    let p = self.pending_play.take().expect("checked above");
                    match result {
                        Ok(dec) => self.begin_play(p.item, p.start_sec, dec, false),
                        Err(e) => self.send_err(p.item.seq, e, DecErr::Open),
                    }
                } else if self.next.as_ref().and_then(|n| n.opening).is_some_and(|(t, _)| t == token) {
                    let n = self.next.as_mut().expect("checked above");
                    n.opening = None;
                    if is_busy(&result) {
                        // not tried at all: `step` / `handle_eof` ask again (at most every
                        // `OPEN_RETRY`, see `request_next_open`) until the time-out
                        self.last_next_open = Some(Instant::now() + OPEN_RETRY - NEXT_OPEN_GAP);
                        return true;
                    }
                    match result {
                        Ok(dec) => n.dec = Some(dec),
                        Err(e) => {
                            let seq = n.item.seq;
                            self.next = None;
                            self.next_known = false; // wait for the controller to pick a replacement
                            self.send_err(seq, e, DecErr::Open);
                        }
                    }
                }
                // else: superseded (new `Play` / `SetNext` / `Stop`): the decoder is dropped here.
            }
        }
        true
    }

    /// Position `dec` and make it the current stream (a new `Start` marker).
    fn begin_play(&mut self, item: Item, start_sec: f64, mut dec: Box<dyn Decoder>, reuse: bool) {
        let rel = item.start + start_sec.max(0.0) - dec.range_start();
        if rel > 0.0 || reuse {
            if let Err(e) = dec.seek(rel.max(0.0)) {
                self.cur = None;
                self.send_err(item.seq, e.context("seek"), DecErr::Open);
                return;
            }
        }
        if reuse {
            // A reused decoder may have been extended by a CUE continuation; restore the range.
            dec.set_end(item.end);
        }
        if !self.ensure_proc(dec.info()) {
            // Never keep decoding the previous track into the new epoch.
            self.cur = None;
            self.send_err(item.seq, anyhow::anyhow!("resampler setup failed"), DecErr::Open);
            return;
        }
        self.push_marker(MarkerKind::Start { seq: item.seq, start_sec: start_sec.max(0.0), rg: item.rg, corr: item.corr });
        self.cur = Some(Active { item, dec, eof: false });
        self.prime = Some(Instant::now());
    }

    fn reset_stream(&mut self) {
        self.pending.clear();
        self.pend_off = 0;
        self.xfade = None;
        self.hold = false;
        self.held_rem = None;
        self.prime = None;
        if let Some(p) = self.proc.as_mut() {
            p.reset();
        }
    }

    /// Make `proc` match a source; keeps the existing one when compatible (seamless splice).
    fn ensure_proc(&mut self, info: &SourceInfo) -> bool {
        let Some(o) = self.out.as_ref() else { return true };
        if let Some(p) = &self.proc {
            if p.compatible(info.sample_rate, info.channels) && p.dst_rate == o.fmt.rate && p.dst_ch == o.fmt.channels {
                return true;
            }
        }
        if let Some(mut p) = self.proc.take() {
            p.flush(&mut self.pending);
        }
        match StreamProcessor::new(info.sample_rate, info.channels, o.fmt.rate, o.fmt.channels) {
            Ok(p) => {
                self.proc = Some(p);
                true
            }
            Err(e) => {
                log::error!("{e:#}");
                false
            }
        }
    }

    fn compatible_next(&self, info: &SourceInfo) -> bool {
        let Some(o) = self.out.as_ref() else { return false };
        if o.fmt.exclusive {
            choose_exclusive_rate(info.sample_rate, &o.fmt.supported_rates) == o.fmt.rate
        } else {
            true
        }
    }

    /// Once per item: tell the log that garbage samples were replaced.
    fn note_bad_samples(&mut self, before: u64, seq: u64) {
        if self.bad_samples > before && self.bad_logged_seq != Some(seq) {
            self.bad_logged_seq = Some(seq);
            log::warn!("decoder: non-finite samples in the source (seq {seq}) replaced with silence");
        }
    }

    fn step(&mut self) {
        if self.out.is_none() || self.cur.is_none() {
            return;
        }
        if self.xfade.is_some() {
            self.step_xfade();
            return;
        }
        // Pre-open the next decoder ~15 s before the end; maybe start a crossfade.
        self.hold = false;
        let mut xfade_at: Option<(u64, u64)> = None;
        let (now_remaining, src_rate) = {
            let c = self.cur.as_ref().unwrap();
            (c.dec.remaining_frames(), c.dec.info().sample_rate)
        };
        // A chunk read earlier and held back (see below): `remaining` as it was before that read.
        let held = self.held_rem.take();
        let remaining = held.or(now_remaining);
        if let (Some(rem), Some(n)) = (remaining, self.next.as_ref()) {
            let xf = src_rate as u64 * self.xfade_ms as u64 / 1000;
            if !n.continuation && n.dec.is_none() && n.opening.is_none() && rem < src_rate as u64 * PREOPEN_SECS + xf {
                self.request_next_open(); // off-thread; this track keeps flowing meanwhile
            }
            if self.xfade_ms > 0 && self.gapless_eligible_for_xfade() {
                if rem <= xf && rem > 0 && held.is_none() {
                    // Track shorter than the fade (or first check already inside it; or the next
                    // decoder arrived late: the fade is just shorter).
                    self.start_xfade(rem, &[]);
                    if self.xfade.is_some() {
                        return;
                    }
                    if self.may_wait_for_next_open() {
                        self.hold = true; // it is on its way and the ring is full enough: wait
                        return;
                    }
                } else if rem > xf {
                    xfade_at = Some((rem, xf));
                }
            }
        }
        let bad_before = self.bad_samples;
        let cur = self.cur.as_mut().unwrap();
        if cur.eof {
            self.handle_eof();
            return;
        }
        let seq = cur.item.seq;
        let read = if held.is_some() {
            Ok(true) // `read_buf` still holds the chunk
        } else {
            self.read_buf.clear();
            read_clean(cur.dec.as_mut(), &mut self.read_buf, &mut self.bad_samples)
        };
        match read {
            Ok(true) => {
                let ch = cur.dec.info().channels;
                let n = (self.read_buf.len() / ch) as u64;
                // Does this chunk cross the crossfade start? Split it exactly there. If the next
                // decoder is still being opened, hold the chunk back while the ring has plenty
                // of audio (the open usually takes milliseconds); when the ring runs low, give
                // the fade point up — the fade then starts later and shorter, or not at all.
                let crossing = xfade_at.filter(|&(rem, xf)| rem.saturating_sub(n) < xf);
                if crossing.is_some() && self.next.as_ref().is_some_and(|n| n.dec.is_none()) && self.may_wait_for_next_open() {
                    self.held_rem = remaining;
                    self.hold = true;
                    return;
                }
                let split = crossing.filter(|_| self.next.as_ref().is_some_and(|n| n.dec.is_some())).map(|(rem, xf)| ((rem - xf) as usize, xf));
                let keep = split.map_or(self.read_buf.len(), |(k, _)| k * ch);
                if let Some(p) = self.proc.as_mut() {
                    p.process(&self.read_buf[..keep], &mut self.pending);
                }
                if let Some((_, xf)) = split {
                    let carry = self.read_buf.split_off(keep);
                    self.start_xfade(xf, &carry);
                    if self.xfade.is_none() {
                        if let Some(p) = self.proc.as_mut() {
                            p.process(&carry, &mut self.pending);
                        }
                    }
                }
                self.note_bad_samples(bad_before, seq);
            }
            Ok(false) => {
                cur.eof = true;
                self.handle_eof();
            }
            Err(e) => {
                cur.eof = true;
                if source_error_kind(&e) == Some(SourceErrorKind::Network) {
                    // The source stalled (timeout / connection lost). Splicing the next track
                    // would fail the same way and lose the place in the queue: end the stream
                    // here; the controller pauses when the buffered audio has played out.
                    self.send_err(seq, e, DecErr::Stalled);
                    self.end_stream();
                } else {
                    self.send_err(seq, e, DecErr::Stream);
                    self.handle_eof();
                }
            }
        }
    }

    fn gapless_eligible_for_xfade(&self) -> bool {
        let (Some(c), Some(n)) = (self.cur.as_ref(), self.next.as_ref()) else { return false };
        if n.continuation {
            return false;
        }
        // Same album → gapless-adjacent → never crossfade.
        !(c.item.album.is_some() && c.item.album == n.item.album)
    }

    fn end_stream(&mut self) {
        if let Some(p) = self.proc.as_mut() {
            p.flush(&mut self.pending);
        }
        if let Some(c) = self.cur.take() {
            self.push_marker(MarkerKind::Eos { seq: c.item.seq });
        }
        self.next = None;
        self.next_known = false;
    }

    fn handle_eof(&mut self) {
        if !self.next_known {
            return; // wait for SetNext
        }
        let Some(ns) = self.next.as_ref() else {
            self.end_stream();
            return;
        };
        if ns.continuation {
            let ns = self.next.take().unwrap();
            let cur = self.cur.as_mut().unwrap();
            cur.dec.set_end(ns.item.end);
            let info = cur.dec.info().clone();
            cur.item = ns.item;
            cur.eof = false;
            let (seq, rg, corr) = (cur.item.seq, cur.item.rg, cur.item.corr);
            self.next_known = false;
            let ahead = self.splice_backlog();
            self.push_marker_ahead(MarkerKind::Start { seq, start_sec: 0.0, rg, corr }, ahead);
            let _ = self.msgs.send(DecMsg::Spliced { seq, info });
            return;
        }
        if !self.gapless {
            self.end_stream(); // controller starts the next track fresh
            return;
        }
        // Not open yet (short track, slow source): requested — wait for `Opened` (or its timeout).
        let Some(dec) = self.take_next_decoder() else { return };
        let info = dec.info().clone();
        if !self.compatible_next(&info) {
            drop(dec);
            self.end_stream(); // controller reopens the device at the new rate
            return;
        }
        let ns = self.next.take().unwrap();
        if !self.ensure_proc(&info) {
            self.send_err(ns.item.seq, anyhow::anyhow!("resampler setup failed"), DecErr::Open);
            self.end_stream();
            return;
        }
        let (seq, rg, corr) = (ns.item.seq, ns.item.rg, ns.item.corr);
        // Same processor kept (seamless): the boundary is where the resampler's backlog ends. A
        // new processor was created after flushing the old one: no backlog, the boundary is here.
        let ahead = self.splice_backlog();
        self.push_marker_ahead(MarkerKind::Start { seq, start_sec: 0.0, rg, corr }, ahead);
        self.cur = Some(Active { item: ns.item, dec, eof: false });
        self.next_known = false;
        let _ = self.msgs.send(DecMsg::Spliced { seq, info });
    }

    /// Begin a crossfade over the remaining `rem_src` source frames of the current track.
    /// `carry` = already-decoded current-track frames that belong to the fade region.
    fn start_xfade(&mut self, rem_src: u64, carry: &[f32]) {
        let Some(dec) = self.take_next_decoder() else { return };
        let info = dec.info().clone();
        if !self.compatible_next(&info) {
            if let Some(n) = self.next.as_mut() {
                n.dec = Some(dec); // keep it; EOF handling will end the stream
            }
            return;
        }
        let Some(o) = self.out.as_ref() else { return };
        let Ok(proc_b) = StreamProcessor::new(info.sample_rate, info.channels, o.fmt.rate, o.fmt.channels) else {
            if let Some(n) = self.next.as_mut() {
                n.dec = Some(dec); // no fade; the plain splice at EOF still works (or reports)
            }
            return;
        };
        let src_rate = self.cur.as_ref().unwrap().dec.info().sample_rate;
        let total = (rem_src as f64 * o.fmt.rate as f64 / src_rate as f64).round().max(1.0) as u64;
        let ns = self.next.take().unwrap();
        let (seq, rg, corr) = (ns.item.seq, ns.item.rg, ns.item.corr);
        self.push_marker(MarkerKind::Start { seq, start_sec: 0.0, rg, corr });
        self.next_known = false;
        let _ = self.msgs.send(DecMsg::Spliced { seq, info });
        let mut xa = Vec::new();
        if let Some(p) = self.proc.as_mut() {
            p.process(carry, &mut xa);
        }
        self.xfade = Some(Xfade { b: Active { item: ns.item, dec, eof: false }, proc_b, total, done: 0, xa, xb: Vec::new() });
    }

    fn step_xfade(&mut self) {
        let ch = self.out.as_ref().map_or(2, |o| o.fmt.channels);
        let mut x = self.xfade.take().unwrap();
        let cur = self.cur.as_mut().unwrap();
        // Keep both accumulators fed (only A once B has ended — B shorter than the fade or a
        // decode error in B — otherwise nothing would make progress).
        if !cur.eof && (x.xa.len() <= x.xb.len() || x.b.eof) {
            self.read_buf.clear();
            match read_clean(cur.dec.as_mut(), &mut self.read_buf, &mut self.bad_samples) {
                Ok(true) => {
                    if let Some(p) = self.proc.as_mut() {
                        p.process(&self.read_buf, &mut x.xa);
                    }
                }
                _ => {
                    cur.eof = true;
                    if let Some(p) = self.proc.as_mut() {
                        p.flush(&mut x.xa);
                    }
                }
            }
        } else if !x.b.eof {
            self.read_buf.clear();
            match read_clean(x.b.dec.as_mut(), &mut self.read_buf, &mut self.bad_samples) {
                Ok(true) => x.proc_b.process(&self.read_buf, &mut x.xb),
                _ => x.b.eof = true,
            }
        }
        let a_done = cur.eof;
        let n = (x.xa.len().min(x.xb.len()) / ch) * ch;
        if n > 0 || a_done {
            let n = if a_done && x.b.eof { x.xa.len().min(x.xb.len()) / ch * ch } else { n };
            for f in 0..n / ch {
                let t = ((x.done + f as u64) as f64 / x.total as f64).min(1.0);
                let (ga, gb) = ((t * std::f64::consts::FRAC_PI_2).cos() as f32, (t * std::f64::consts::FRAC_PI_2).sin() as f32);
                for c in 0..ch {
                    let k = f * ch + c;
                    self.pending.push(x.xa[k] * ga + x.xb[k] * gb);
                }
            }
            x.done += (n / ch) as u64;
            x.xa.drain(..n);
            x.xb.drain(..n);
        }
        if a_done && x.xa.is_empty() {
            // Fade finished: B becomes the current stream.
            self.pending.extend_from_slice(&x.xb);
            self.cur = Some(x.b);
            self.proc = Some(x.proc_b);
            return;
        }
        if a_done && x.b.eof && !x.xa.is_empty() {
            // B shorter than the fade: flush A's remainder, still fading out.
            let frames = x.xa.len() / ch;
            for f in 0..frames {
                let t = ((x.done + f as u64) as f64 / x.total as f64).min(1.0);
                let ga = (t * std::f64::consts::FRAC_PI_2).cos() as f32;
                self.pending.extend(x.xa[f * ch..(f + 1) * ch].iter().map(|v| v * ga));
            }
            x.done += frames as u64;
            x.xa.clear();
        }
        self.xfade = Some(x);
    }
}
