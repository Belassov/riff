//! The "walk": `next` pressed again the moment the state shows the new track — what the E2E
//! album-shuffle test does to the real app (`scripts/e2e/tests/30-listening.mjs`), which once
//! found the player *paused* in the middle of such a walk.
//!
//! Set-up as in the app during that test: the null output paced at real time, exclusive mode (the
//! null device follows the source rate, so an album change reopens the device), the user's 1.5 s
//! crossfade, shuffle on in album mode, a context of three whole albums listed interleaved. The
//! walk does not wait for a track to finish loading (the state names the new track at once), and
//! the app's own reactions to a track change are sprinkled in (re-resolve, queue / EQ / volume
//! writes).
//!
//! Property: between `play_context` and the end of the walk nothing but the walker sends
//! transport commands, so the player is `Playing` at every single observation — never paused or
//! stopped by itself, no error — every `next` lands on the track the play order names, and
//! afterwards audio really flows (the position advances): a stuck `loading` flag, a `primed`
//! hold-back that is never released or a dropped opener result would show up there.

use crate::decode::tests::{temp_dir, write_test_wav};
use crate::{EventSink, NullConfig, OutputBackend, Player, PlayerEvent, PlayerOptions, ShuffleHint, TrackResolver, TrackSource};
use parking_lot::Mutex;
use riff_core::{AudioSettings, EqState, OutputMode, PlayContext, PlaybackStatus as S, PlayerState, RepeatMode, ShuffleMode, TrackId};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
}

struct Lib {
    src: HashMap<TrackId, TrackSource>,
}

/// Album = id / 10, position in the album = id % 10.
fn album_of(id: TrackId) -> u64 {
    (id / 10) as u64
}

impl TrackResolver for Lib {
    fn resolve(&self, id: TrackId) -> Option<TrackSource> {
        self.src.get(&id).cloned()
    }
    fn shuffle_hints(&self, ids: &[TrackId]) -> Option<Vec<ShuffleHint>> {
        Some(ids.iter().map(|&id| ShuffleHint { artist: album_of(id), album: album_of(id), album_pos: (id % 10) as u32, weight: 1.0 }).collect())
    }
}

/// `walkslow:<ms>:<path>`: a source whose open takes `<ms>`. Real files take 5–50 ms to open
/// (the generated WAVs here: well under one), and that is what makes "`next` the moment the state
/// shows the new track" land while the track is still loading — the case the walks are about.
fn slow_path(ms: u64, p: &std::path::Path) -> std::path::PathBuf {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        crate::decode::register_decoder_scheme(
            "walkslow:",
            Arc::new(|uri, start, end| {
                let (ms, path) = uri.strip_prefix("walkslow:").and_then(|r| r.split_once(':')).expect("walkslow:<ms>:<path>");
                std::thread::sleep(Duration::from_millis(ms.parse().expect("ms")));
                crate::decode::open_decoder(std::path::Path::new(path), start, end)
            }),
        );
    });
    std::path::PathBuf::from(format!("walkslow:{ms}:{}", p.display()))
}

/// Three albums (4, 6 and 3 tracks) with a sample rate each; the context lists them interleaved.
const ALBUMS: [(TrackId, usize, u32, u16); 3] = [(10, 4, 8000, 1), (20, 6, 11025, 2), (30, 3, 16000, 1)];

fn library(tag: &str, secs: f64) -> (HashMap<TrackId, TrackSource>, Vec<TrackId>, std::path::PathBuf) {
    let dir = temp_dir(tag);
    let mut m = HashMap::new();
    for (base, n, rate, ch) in ALBUMS {
        for k in 1..=n as TrackId {
            let id = base + k;
            // (short mode: every track a little different, so boundaries drift against the walk)
            let secs = if secs < 2.0 { secs * (0.7 + 0.1 * k as f64) } else { secs };
            let frames = (secs * rate as f64) as usize;
            let amp = 0.01 * id as f32;
            let p = write_test_wav(&dir, &format!("w{id}.wav"), rate, ch, frames, move |i, c| if (i / 8 + c) % 2 == 0 { amp } else { -amp });
            // (opens of 0 … 22 ms, a different one per track)
            m.insert(id, TrackSource { path: slow_path(id as u64 * 7 % 23, &p), duration: secs, album_id: Some(album_of(id) as i64), ..Default::default() });
        }
    }
    let mut mixed = Vec::new();
    for k in 1..=6 {
        for (base, n, _, _) in ALBUMS {
            if k <= n as TrackId {
                mixed.push(base + k);
            }
        }
    }
    (m, mixed, dir)
}

#[derive(Clone, Copy, Debug)]
struct Walk {
    seed: u64,
    iters: usize,
    /// Track length: long = the walk never reaches the end of a track (the E2E case); short =
    /// tracks end by themselves all the time, so a `next` regularly lands on a boundary.
    secs: f64,
    crossfade_ms: u32,
    mode: OutputMode,
    gapless: bool,
}

struct Rig {
    p: Player,
    ev: Arc<Mutex<Vec<(Instant, PlayerEvent)>>>,
    t0: Instant,
    log: Vec<String>,
}

impl Rig {
    fn fail(&self, what: &str, s: &PlayerState) -> ! {
        let ev = self.ev.lock();
        let events: Vec<String> = ev
            .iter()
            .rev()
            .take(40)
            .rev()
            .map(|(t, e)| match e {
                PlayerEvent::StateChanged(s) => format!(
                    "  [{:8.3}] state {:?} track {:?} loading {} pos {:.3} out {} err {:?}",
                    t.duration_since(self.t0).as_secs_f64(),
                    s.status,
                    s.track_id,
                    s.loading,
                    s.position,
                    s.output.as_ref().map_or("none".into(), |o| o.sample_rate.to_string()),
                    s.last_error
                ),
                other => format!("  [{:8.3}] {other:?}", t.duration_since(self.t0).as_secs_f64()),
            })
            .collect();
        let log: Vec<&String> = self.log.iter().rev().take(30).rev().collect();
        panic!(
            "{what}\nstate: {:?} track {:?} loading {} pos {:.3} err {:?} ({:?})\nlast commands:\n  {}\nlast events:\n{}",
            s.status,
            s.track_id,
            s.loading,
            s.position,
            s.last_error,
            s.last_error_kind,
            log.iter().map(|s| s.as_str()).collect::<Vec<_>>().join("\n  "),
            events.join("\n")
        );
    }

    fn errors(&self) -> Vec<String> {
        self.ev.lock().iter().filter_map(|(_, e)| if let PlayerEvent::Error(e) = e { Some(format!("{e}")) } else { None }).collect()
    }

    /// Poll the state until `done`; every observation on the way must be `Playing`.
    fn until(&self, what: &str, limit: Duration, done: impl Fn(&PlayerState) -> bool) -> PlayerState {
        let t = Instant::now();
        loop {
            let s = self.p.state();
            if s.status != S::Playing {
                self.fail(&format!("{what}: the player is {:?} — nobody paused / stopped it", s.status), &s);
            }
            if done(&s) {
                return s;
            }
            if t.elapsed() > limit {
                self.fail(&format!("{what}: not reached within {limit:?}"), &s);
            }
            std::thread::sleep(Duration::from_micros(500));
        }
    }
}

/// The track `next` must land on, from the state before it (the play order is the engine's own:
/// the context lists it only in library order, so follow the album rule instead).
fn check_next(w: &Walk, mode: ShuffleMode, before: TrackId, after: TrackId, rig: &Rig, s: &PlayerState) {
    if w.secs < 2.0 {
        return; // tracks also advance by themselves: only "another track, playing" is checked
    }
    if mode == ShuffleMode::Albums && album_of(before) == album_of(after) && after != before + 1 {
        rig.fail(&format!("album shuffle: {before} → {after} inside one album (expected {})", before + 1), s);
    }
    if after == before {
        rig.fail("next did not change the track", s);
    }
}

fn walk(w: Walk) {
    let (m, mixed, dir) = library(&format!("walk{}-{}", w.seed, (w.secs * 1000.0) as u64), w.secs);
    let ev: Arc<Mutex<Vec<(Instant, PlayerEvent)>>> = Arc::new(Mutex::new(Vec::new()));
    let ev2 = ev.clone();
    let sink: EventSink = Arc::new(move |e| {
        if !matches!(e, PlayerEvent::Viz(_)) {
            let mut v = ev2.lock();
            if v.len() > 4000 {
                v.drain(..2000);
            }
            v.push((Instant::now(), e));
        }
    });
    let mut audio = AudioSettings { mode: w.mode, crossfade_ms: w.crossfade_ms, gapless: w.gapless, shuffle_mode: ShuffleMode::Albums, ..Default::default() };
    let p = Player::new(
        Arc::new(Lib { src: m }),
        sink,
        PlayerOptions { backend: OutputBackend::Null(NullConfig { speed: 1.0, ..Default::default() }), audio: audio.clone(), ..Default::default() },
    );
    let mut rig = Rig { p, ev, t0: Instant::now(), log: Vec::new() };
    let mut r = Rng(w.seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
    let short = w.secs < 2.0;
    rig.p.set_shuffle(true);
    // Short tracks run off the end of the context by themselves: wrap around instead.
    rig.p.set_repeat(if short { RepeatMode::All } else { RepeatMode::Off });
    let mut nexts = 0usize;
    for it in 0..w.iters {
        // (the E2E test walks a smart-shuffled playlist first, then switches to albums)
        let mode = [ShuffleMode::Albums, ShuffleMode::Albums, ShuffleMode::Smart, ShuffleMode::Random][r.below(4)];
        if audio.shuffle_mode != mode {
            audio.shuffle_mode = mode;
            rig.p.set_audio_settings(audio.clone());
        }
        // (the first track of one of the albums, as in the E2E test: album shuffle starts the
        // order at the chosen track, so a start in the middle of an album would skip its head)
        let index = r.below(ALBUMS.len());
        let source = format!("walk-{it}");
        rig.log.push(format!("#{it} play_context(index {index}, {mode:?})"));
        rig.p.play_context(PlayContext { source_id: source.clone(), source_name: "Walk".into(), track_ids: mixed.clone(), index });
        // (the state of the previous walk may still be visible for a moment: wait for this one)
        let t = Instant::now();
        let mut s = loop {
            let s = rig.p.state();
            if s.context.as_ref().is_some_and(|c| c.source_id == source) {
                break s;
            }
            if t.elapsed() > Duration::from_secs(10) {
                rig.fail("the new context never showed up", &s);
            }
            std::thread::sleep(Duration::from_micros(500));
        };
        if s.status != S::Playing {
            rig.fail("not playing right after play_context", &s);
        }
        if !short && s.track_id != Some(mixed[index]) {
            rig.fail(&format!("play_context started {:?}, not {}", s.track_id, mixed[index]), &s);
        }
        let mut seen = vec![s.track_id.unwrap_or(0)];
        for step in 0..mixed.len() - 1 {
            let before = s.track_id.unwrap_or(0);
            // what the app does around a track change
            match r.below(12) {
                0 => rig.p.refresh_current_source(),
                1 => rig.p.set_queue(Vec::new()),
                2 => rig.p.set_volume(0.5 + 0.01 * r.below(40) as f32),
                3 => rig.p.set_eq(EqState { enabled: r.below(2) == 0, ..Default::default() }),
                4 => rig.p.set_viz_enabled(r.below(2) == 0),
                _ => {}
            }
            rig.log.push(format!("#{it}.{step} next (from {before})"));
            rig.p.next();
            nexts += 1;
            s = rig.until(&format!("track {} of walk {it}", step + 2), Duration::from_secs(10), |x| x.track_id != Some(before));
            let after = s.track_id.unwrap_or(0);
            check_next(&w, mode, before, after, &rig, &s);
            seen.push(after);
            // how long the walker looks at the new track before the next `next`
            match r.below(10) {
                0..=3 => {} // at once: the open is still in flight
                4..=5 => std::thread::sleep(Duration::from_millis(1 + r.below(6) as u64)),
                6 => std::thread::sleep(Duration::from_millis(20 + r.below(70) as u64)),
                7..=8 => {
                    // until it has loaded
                    s = rig.until("loaded", Duration::from_secs(10), |x| !x.loading || x.track_id != Some(after));
                }
                _ => {
                    // short tracks: until just before its end (a `next` on the boundary)
                    if short {
                        let t = Instant::now();
                        while t.elapsed() < Duration::from_secs(3) {
                            let x = rig.p.state();
                            if x.status != S::Playing {
                                rig.fail("paused / stopped while a track was playing out", &x);
                            }
                            if x.track_id != Some(after) || (!x.loading && x.duration - x.position < 0.004 * (1 + r.below(12)) as f64) {
                                break;
                            }
                            std::thread::sleep(Duration::from_micros(300));
                        }
                        s = rig.p.state();
                    }
                }
            }
        }
        if !short {
            let mut sorted = seen.clone();
            sorted.sort_unstable();
            let mut all = mixed.clone();
            all.sort_unstable();
            if sorted != all {
                rig.fail(&format!("the walk did not visit every track once: {seen:?}"), &s);
            }
        }
        // … and the track the walk ended on is really playing: loaded, position advancing.
        let last = rig.until("the last track loads", Duration::from_secs(10), |x| !x.loading);
        if !short {
            let p0 = last.position;
            rig.until("audio flows after the walk", Duration::from_secs(5), |x| x.position > p0 + 0.03);
        }
        let errors = rig.errors();
        if !errors.is_empty() {
            rig.fail(&format!("errors during the walk: {errors:?}"), &rig.p.state());
        }
    }
    assert!(rig.p.is_responsive(Duration::from_secs(20)), "engine thread stuck after the walks");
    let (under, frames) = rig.p.underruns();
    eprintln!("walk {w:?}: {nexts} nexts in {:.1} s, underruns {under} ({frames} frames)", rig.t0.elapsed().as_secs_f64());
    rig.p.stop();
    rig.p.sync();
    assert_eq!(rig.p.state().status, S::Stopped);
    drop(rig);
    let _ = std::fs::remove_dir_all(dir);
}

fn exclusive_xfade(seed: u64, iters: usize, secs: f64) -> Walk {
    Walk { seed, iters, secs, crossfade_ms: 1500, mode: OutputMode::Exclusive, gapless: true }
}

/// The E2E case: long tracks, exclusive, 1.5 s crossfade.
#[test]
fn album_shuffle_walk_never_pauses_long_tracks() {
    walk(exclusive_xfade(1, 12, 20.0));
}

/// Tracks of a few hundred milliseconds: `next` keeps landing on natural boundaries (splices,
/// crossfades, the end of the stream before a rate change).
#[test]
fn album_shuffle_walk_never_pauses_on_boundaries() {
    walk(exclusive_xfade(2, 12, 0.35));
    walk(Walk { seed: 3, iters: 8, secs: 0.3, crossfade_ms: 0, mode: OutputMode::Exclusive, gapless: true });
}

#[test]
fn shared_and_gapless_off_walks_never_pause() {
    walk(Walk { seed: 4, iters: 6, secs: 20.0, crossfade_ms: 0, mode: OutputMode::Shared, gapless: true });
    walk(Walk { seed: 5, iters: 6, secs: 0.3, crossfade_ms: 40, mode: OutputMode::Exclusive, gapless: false });
}

// ---------------------------------------------------------------------------------------------
// a stalled disk: opens that hang

/// While set, every `walkstall:` open hangs (a disk that stopped answering for a moment).
static STALL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// One stall at a time (the flag is process-wide; so is the opener's cap).
static STALL_TESTS: Mutex<()> = Mutex::new(());

/// The stall lasts as long as this lives (a failing assertion ends it too — otherwise every
/// other test in the process would wait for opens that never come back).
struct Stalled;

impl Stalled {
    fn begin() -> Stalled {
        STALL.store(true, std::sync::atomic::Ordering::Release);
        Stalled
    }
}

impl Drop for Stalled {
    fn drop(&mut self) {
        STALL.store(false, std::sync::atomic::Ordering::Release);
    }
}

fn stall_path(p: &std::path::Path) -> std::path::PathBuf {
    crate::decode::register_decoder_scheme(
        "walkstall:",
        Arc::new(|uri, start, end| {
            while STALL.load(std::sync::atomic::Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(2));
            }
            crate::decode::open_decoder(std::path::Path::new(uri.strip_prefix("walkstall:").expect("walkstall:<path>")), start, end)
        }),
    );
    std::path::PathBuf::from(format!("walkstall:{}", p.display()))
}

fn stall_rig(tag: &str, n: TrackId, secs: f64) -> (Rig, std::path::PathBuf) {
    let dir = temp_dir(tag);
    let mut m = HashMap::new();
    for id in 1..=n {
        let p = write_test_wav(&dir, &format!("s{id}.wav"), 8000, 1, (secs * 8000.0) as usize, move |i, _| if i % 16 < 8 { 0.2 } else { -0.2 });
        m.insert(id, TrackSource { path: stall_path(&p), duration: secs, ..Default::default() });
    }
    let ev: Arc<Mutex<Vec<(Instant, PlayerEvent)>>> = Arc::new(Mutex::new(Vec::new()));
    let ev2 = ev.clone();
    let sink: EventSink = Arc::new(move |e| {
        if !matches!(e, PlayerEvent::Viz(_)) {
            ev2.lock().push((Instant::now(), e));
        }
    });
    let p = Player::new(
        Arc::new(Lib { src: m }),
        sink,
        PlayerOptions { backend: OutputBackend::Null(NullConfig { speed: 1.0, ..Default::default() }), ..Default::default() },
    );
    (Rig { p, ev, t0: Instant::now(), log: Vec::new() }, dir)
}

impl Rig {
    /// `play_context` was sent a moment ago: wait until the engine has taken it.
    fn wait_started(&self) {
        let t = Instant::now();
        while self.p.state().status != S::Playing {
            assert!(t.elapsed() < Duration::from_secs(10), "play_context was never taken: {:?}", self.p.state());
            std::thread::sleep(Duration::from_micros(500));
        }
    }

    fn started(&self) -> Vec<TrackId> {
        self.ev.lock().iter().filter_map(|(_, e)| if let PlayerEvent::TrackStarted(t) = e { Some(*t) } else { None }).collect()
    }
}

/// The E2E failure, reproduced: the disk stops answering for a moment while `next` is pressed
/// again and again. Every open hangs, the opener's sixteen slots fill up with opens of tracks
/// that were skipped past long ago, and the open of the track the user finally stopped on is
/// turned away. That used to *pause* the player ("opener busy → stay on the track, paused") —
/// with nobody having pressed pause. Now the track stays "loading" and starts as soon as the
/// disk is back.
#[test]
fn a_burst_of_next_during_a_disk_stall_does_not_pause() {
    let _one = STALL_TESTS.lock();
    let n: TrackId = 30;
    let (mut rig, dir) = stall_rig("walkstall", n, 20.0);
    let stalled = Stalled::begin();
    rig.p.play_context(PlayContext { source_id: "stall".into(), source_name: "Stall".into(), track_ids: (1..=n).collect(), index: 0 });
    rig.wait_started();
    let mut s = rig.until("first track selected", Duration::from_secs(10), |x| x.track_id == Some(1));
    for k in 0..24 {
        let before = s.track_id;
        rig.log.push(format!("next #{k} (from {before:?})"));
        rig.p.next();
        s = rig.until("the next track is selected", Duration::from_secs(10), |x| x.track_id != before);
        assert!(s.loading, "nothing can have opened while the disk hangs: {s:?}");
    }
    assert_eq!(s.track_id, Some(25));
    // still hanging: selected, loading, playing — and not a word of an error
    let t = Instant::now();
    while t.elapsed() < Duration::from_millis(80) {
        let x = rig.until("waiting for the disk", Duration::from_secs(1), |_| true);
        assert!(x.loading && x.track_id == Some(25), "{x:?}");
        std::thread::sleep(Duration::from_millis(2));
    }
    assert_eq!(rig.errors(), Vec::<String>::new());
    drop(stalled);
    // the disk is back: the track the walk stopped on plays (and only that one ever started)
    let s = rig.until("the selected track loads", Duration::from_secs(10), |x| !x.loading);
    assert_eq!(s.track_id, Some(25));
    rig.until("audio flows", Duration::from_secs(5), |x| x.position > 0.05);
    assert_eq!(rig.started(), vec![25]);
    assert_eq!(rig.errors(), Vec::<String>::new());
    rig.p.stop();
    rig.p.sync();
    drop(rig);
    let _ = std::fs::remove_dir_all(dir);
}

/// The same for the track that follows by itself: its pre-open is turned away by the saturated
/// opener while the current track plays out. That used to end playback at the end of the
/// current track (with an error for a perfectly good file); now the open is repeated and the
/// track starts — late, if the stall outlasts the current track, but it starts.
#[test]
fn a_saturated_opener_does_not_end_playback_at_the_track_boundary() {
    let _one = STALL_TESTS.lock();
    let (rig, dir) = stall_rig("walkstall-next", 2, 0.6);
    rig.p.play_context(PlayContext { source_id: "stall".into(), source_name: "Stall".into(), track_ids: vec![1, 2], index: 0 });
    // track 1 is open and audible; its successor has been pre-opened (tracks shorter than the
    // pre-open lead are opened at once) — now the opener fills up with opens that hang …
    rig.wait_started();
    rig.until("track 1 audible", Duration::from_secs(10), |x| x.track_id == Some(1) && !x.loading && x.position > 0.02);
    let stalled = Stalled::begin();
    // (twice: slots that other tests' opens held during the first round are taken in the second)
    for _ in 0..2 {
        for _ in 0..40 {
            crate::opener::open_async(std::path::PathBuf::from("walkstall:nowhere.wav"), 0.0, None, |_| {});
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    // … and the player needs a decoder for a track it has not opened yet: three more in the queue.
    // The request is turned away (that used to be the end: "nothing follows"). The stall is kept
    // short — the opener's cap is process-wide and other tests wait for it too.
    rig.p.set_queue(vec![2, 1, 2]);
    let t = Instant::now();
    while t.elapsed() < Duration::from_millis(120) {
        let x = rig.p.state();
        assert!(x.status == S::Playing, "playback ended while the opener was saturated: {x:?}, errors: {:?}", rig.errors());
        std::thread::sleep(Duration::from_millis(3));
    }
    drop(stalled);
    // everything queued plays, in order, without an error
    let t = Instant::now();
    loop {
        let st = rig.started();
        let x = rig.p.state();
        if x.status == S::Stopped {
            break;
        }
        assert!(x.status == S::Playing, "{x:?}");
        assert!(t.elapsed() < Duration::from_secs(20), "stuck: started {st:?}, state {x:?}");
        std::thread::sleep(Duration::from_millis(3));
    }
    // (track 2 of the context was usually spliced before the queue was set: 1 2 | 2 1 2)
    let st = rig.started();
    assert_eq!((st.len(), st[0], st.iter().filter(|t| **t == 2).count()), (5, 1, 3), "started {st:?}, errors: {:?}", rig.errors());
    assert_eq!(rig.errors(), Vec::<String>::new());
    drop(rig);
    let _ = std::fs::remove_dir_all(dir);
}

// ---------------------------------------------------------------------------------------------
// auto-continue + smart shuffle + queue: the endless radio

/// Any id resolves (twelve files shared by all ids); four artists (id % 4) for the smart shuffle.
struct RadioLib {
    files: Vec<std::path::PathBuf>,
}

impl TrackResolver for RadioLib {
    fn resolve(&self, id: TrackId) -> Option<TrackSource> {
        (id > 0).then(|| TrackSource { path: slow_path(id as u64 * 5 % 19, &self.files[id as usize % self.files.len()]), duration: 20.0, ..Default::default() })
    }
    fn shuffle_hints(&self, ids: &[TrackId]) -> Option<Vec<ShuffleHint>> {
        Some(ids.iter().map(|&id| ShuffleHint { artist: (id % 4) as u64 + 1, album: id as u64, album_pos: 0, weight: 1.0 }).collect())
    }
}

/// What the glue does with `ContextEnding` (`listening.rs`): on its own thread, after a moment
/// (the similarity query), it reads the player state and appends tracks that are not in the
/// context yet. Here: the next three ids from 100 up.
fn radio_walk(seed: u64, steps: usize) {
    let dir = temp_dir(&format!("radio{seed}"));
    let files: Vec<_> = (0..12).map(|k| write_test_wav(&dir, &format!("r{k}.wav"), 8000, 1, 20 * 8000, move |i, _| if (i / (8 + k)) % 2 == 0 { 0.1 } else { -0.1 })).collect();
    let ev: Arc<Mutex<Vec<(Instant, PlayerEvent)>>> = Arc::new(Mutex::new(Vec::new()));
    let cell: Arc<Mutex<Option<Player>>> = Arc::new(Mutex::new(None));
    let appended = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (ev2, cell2, appended2) = (ev.clone(), cell.clone(), appended.clone());
    let sink: EventSink = Arc::new(move |e| {
        if let PlayerEvent::ContextEnding { token } = e {
            let (cell, appended) = (cell2.clone(), appended2.clone());
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(3 + (token * 7 + seed) % 25));
                let Some(p) = cell.lock().clone() else { return };
                let st = p.state();
                let Some(ctx) = st.context else { return };
                let first = 100 + appended.fetch_add(3, std::sync::atomic::Ordering::AcqRel) as TrackId;
                // (an id that is already there must be ignored, like a similarity hit that is in the context)
                p.extend_context(token, vec![first, ctx.track_ids[0], first + 1, first + 2], Some("Walk → радио".into()));
            });
        }
        if !matches!(e, PlayerEvent::Viz(_)) {
            ev2.lock().push((Instant::now(), e));
        }
    });
    let audio = AudioSettings { shuffle_mode: ShuffleMode::Smart, auto_continue: true, ..Default::default() };
    let p = Player::new(Arc::new(RadioLib { files }), sink, PlayerOptions { backend: OutputBackend::Null(NullConfig { speed: 1.0, ..Default::default() }), audio, ..Default::default() });
    *cell.lock() = Some(p.clone());
    let mut rig = Rig { p, ev, t0: Instant::now(), log: Vec::new() };
    let mut r = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
    rig.p.set_shuffle(true);
    let first: Vec<TrackId> = (1..=8).collect();
    rig.p.play_context(PlayContext { source_id: "radio".into(), source_name: "Walk".into(), track_ids: first.clone(), index: 2 });
    rig.wait_started();
    let mut s = rig.p.state();
    let mut seen = vec![s.track_id.unwrap_or(0)];
    let mut queued: Vec<TrackId> = Vec::new();
    for step in 0..steps {
        let before = s.track_id;
        // now and then a track is put in the queue: it plays next, the radio goes on after it
        let expect = (r.below(8) == 0).then(|| {
            let id = 300 + queued.len() as TrackId;
            queued.push(id);
            rig.p.enqueue(vec![id]);
            id
        });
        rig.log.push(format!("#{step} next (from {before:?}){}", expect.map_or(String::new(), |q| format!(", queued {q}"))));
        rig.p.next();
        // Skipping past the last track before the app has answered stops playback for a moment
        // (nothing to play yet); the answer picks it up again. Anything else must be `Playing`.
        let t = Instant::now();
        s = loop {
            let x = rig.p.state();
            if x.status == S::Paused {
                rig.fail("paused by itself", &x);
            }
            if x.status == S::Playing && x.track_id != before {
                break x;
            }
            if t.elapsed() > Duration::from_secs(10) {
                rig.fail(&format!("step {step}: the radio did not go on (context ran out and nobody was asked, or the answer was dropped)"), &x);
            }
            std::thread::sleep(Duration::from_micros(500));
        };
        let now = s.track_id.unwrap_or(0);
        if let Some(q) = expect {
            if now != q {
                rig.fail(&format!("queued track {q} did not play next (got {now})"), &s);
            }
        }
        seen.push(now);
        match r.below(6) {
            0..=2 => {} // at once: still loading
            3 => std::thread::sleep(Duration::from_millis(1 + r.below(8) as u64)),
            4 => std::thread::sleep(Duration::from_millis(20 + r.below(40) as u64)),
            _ => {
                rig.until("loaded", Duration::from_secs(10), |x| !x.loading || x.track_id != Some(now));
            }
        }
    }
    let s = rig.until("the last track loads", Duration::from_secs(10), |x| !x.loading);
    rig.until("audio flows", Duration::from_secs(5), |x| x.position > s.position + 0.03);
    let ctx = rig.p.state().context.expect("context");
    // every track once
    let mut sorted = seen.clone();
    sorted.sort_unstable();
    sorted.dedup();
    assert_eq!(sorted.len(), seen.len(), "a track played twice: {seen:?}");
    // the original context first (smart shuffle: the chosen track, then no artist twice in a row) …
    let radio: Vec<TrackId> = seen.iter().copied().filter(|t| *t < 300).collect();
    assert_eq!(radio[0], 3, "the chosen track starts");
    let head: Vec<TrackId> = radio.iter().copied().take(8).collect();
    let mut head_sorted = head.clone();
    head_sorted.sort_unstable();
    assert_eq!(head_sorted, first, "the context plays out before anything appended: {radio:?}");
    assert!(head.windows(2).all(|w| w[0] % 4 != w[1] % 4), "smart shuffle: an artist twice in a row: {head:?}");
    // … then what the app appended, in the order it was given, nothing skipped
    let tail: Vec<TrackId> = radio.iter().copied().skip(8).collect();
    assert!(!tail.is_empty(), "the walk never left the original context");
    assert_eq!(tail, (100..100 + tail.len() as TrackId).collect::<Vec<_>>(), "appended tracks play in the given order");
    // the queue: every queued track played, in order
    assert_eq!(seen.iter().copied().filter(|t| *t >= 300).collect::<Vec<_>>(), queued);
    // the context: the original tracks + whole answers, no duplicates, the name marked once
    let mut ids = ctx.track_ids.clone();
    assert_eq!(&ids[..8], &first[..]);
    assert_eq!(ids[8..], (100..100 + (ids.len() - 8) as TrackId).collect::<Vec<_>>()[..], "context: {ids:?}");
    assert_eq!((ids.len() - 8) % 3, 0, "whole answers only");
    ids.sort_unstable();
    ids.dedup();
    assert_eq!(ids.len(), ctx.track_ids.len());
    assert_eq!(ctx.source_name, "Walk → радио");
    assert!(ctx.track_ids.len() >= 8 + tail.len(), "everything that played is in the context");
    assert_eq!(rig.errors(), Vec::<String>::new());
    // a new context: an answer for the old one that arrives late changes nothing
    let old_tokens: Vec<u64> = rig.ev.lock().iter().filter_map(|(_, e)| if let PlayerEvent::ContextEnding { token } = e { Some(*token) } else { None }).collect();
    rig.p.set_audio_settings(AudioSettings { shuffle_mode: ShuffleMode::Smart, ..Default::default() }); // (auto-continue off: nobody answers any more)
    rig.p.play_context(PlayContext { source_id: "other".into(), source_name: "Other".into(), track_ids: vec![50, 51], index: 0 });
    rig.p.extend_context(*old_tokens.last().expect("the radio asked at least once"), vec![60, 61], Some("late".into()));
    let s = rig.until("the new context is playing", Duration::from_secs(10), |x| x.context.as_ref().is_some_and(|c| c.source_id == "other") && !x.loading);
    assert_eq!((s.context.as_ref().unwrap().track_ids.clone(), s.context.unwrap().source_name), (vec![50, 51], "Other".to_string()));
    eprintln!("radio walk seed {seed}: {steps} nexts, {} tracks appended in {} answers, {} queued, {:.1} s", ctx.track_ids.len() - 8, (ctx.track_ids.len() - 8) / 3, queued.len(), rig.t0.elapsed().as_secs_f64());
    rig.p.stop();
    rig.p.sync();
    *cell.lock() = None;
    drop(rig);
    let _ = std::fs::remove_dir_all(dir);
}

/// Auto-continue with smart shuffle and a queue, driven like the glue drives it: `next` pressed
/// far faster than the tracks end, the app answering `ContextEnding` from another thread.
#[test]
fn radio_goes_on_with_smart_shuffle_queue_and_fast_skips() {
    radio_walk(1, 70);
    radio_walk(2, 70);
}

/// Hundreds of walks on demand: `RIFF_WALK_SEEDS=10..20 RIFF_WALK_ITERS=60 cargo test -p
/// riff-engine --release walk_many -- --ignored --nocapture` (≈ 13 `next`s per walk).
#[test]
#[ignore]
fn walk_many() {
    let iters: usize = std::env::var("RIFF_WALK_ITERS").ok().and_then(|v| v.parse().ok()).unwrap_or(40);
    let range = std::env::var("RIFF_WALK_SEEDS").unwrap_or_else(|_| "10..16".into());
    let (a, b) = range.split_once("..").expect("RIFF_WALK_SEEDS=a..b");
    let (a, b): (u64, u64) = (a.parse().unwrap(), b.parse().unwrap());
    for seed in a..b {
        let w = match seed % 6 {
            0 => exclusive_xfade(seed, iters, 20.0),
            1 => exclusive_xfade(seed, iters, 0.35),
            2 => Walk { seed, iters, secs: 0.3, crossfade_ms: 0, mode: OutputMode::Exclusive, gapless: true },
            3 => Walk { seed, iters, secs: 20.0, crossfade_ms: 0, mode: OutputMode::Shared, gapless: true },
            4 => Walk { seed, iters, secs: 0.25, crossfade_ms: 150, mode: OutputMode::Exclusive, gapless: false },
            _ => Walk { seed, iters, secs: 0.4, crossfade_ms: 1500, mode: OutputMode::Shared, gapless: true },
        };
        walk(w);
    }
}
