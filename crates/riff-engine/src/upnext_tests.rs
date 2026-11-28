//! `PlayerState::up_next` is a promise: the tracks it names are the ones `next` and the natural
//! track ends play, in that order — for every shuffle flavour, with queue edits, repeat changes,
//! shuffle on/off, flavour switches and `prev` in between (null output, generated WAVs).

use crate::decode::tests::{temp_dir, write_test_wav};
use crate::{NullConfig, OutputBackend, Player, PlayerEvent, PlayerOptions, ShuffleHint, TrackResolver, TrackSource};
use parking_lot::Mutex;
use riff_core::{AudioSettings, PlayContext, PlaybackStatus as S, PlayerState, RepeatMode, ShuffleMode, TrackId, UP_NEXT_LEN};
use std::collections::{HashMap, HashSet};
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

const N: TrackId = 24;

/// 4 artists × 6 tracks, 6 albums × 4 tracks (album position = order of the ids).
fn artist_of(id: TrackId) -> u64 {
    ((id - 1) / 6 + 1) as u64
}
fn album_of(id: TrackId) -> u64 {
    ((id - 1) / 4 + 1) as u64
}

struct Lib(HashMap<TrackId, TrackSource>);

impl TrackResolver for Lib {
    fn resolve(&self, id: TrackId) -> Option<TrackSource> {
        self.0.get(&id).cloned()
    }
    fn shuffle_hints(&self, ids: &[TrackId]) -> Option<Vec<ShuffleHint>> {
        Some(ids.iter().map(|&id| ShuffleHint { artist: artist_of(id), album: album_of(id), album_pos: ((id - 1) % 4) as u32, weight: 1.0 }).collect())
    }
}

fn player(tag: &str, secs: f64, speed: f64, mode: ShuffleMode) -> (Player, Arc<Mutex<Vec<PlayerEvent>>>) {
    let dir = temp_dir(tag);
    let m: HashMap<TrackId, TrackSource> = (1..=N)
        .map(|id| {
            let frames = (secs * 8000.0) as usize;
            let amp = 0.01 * id as f32;
            let p = write_test_wav(&dir, &format!("u{id}.wav"), 8000, 1, frames, move |_, _| amp);
            (id, TrackSource { path: p, duration: secs, album_id: Some(album_of(id) as i64), ..Default::default() })
        })
        .collect();
    let ev: Arc<Mutex<Vec<PlayerEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev2 = ev.clone();
    let p = Player::new(
        Arc::new(Lib(m)),
        Arc::new(move |e| {
            if !matches!(e, PlayerEvent::Viz(_)) {
                ev2.lock().push(e)
            }
        }),
        PlayerOptions { backend: OutputBackend::Null(NullConfig { speed, ..Default::default() }), audio: AudioSettings { shuffle_mode: mode, ..Default::default() }, ..Default::default() },
    );
    (p, ev)
}

/// The context lists the library scrambled (album shuffle must restore the album order).
fn context(index: usize) -> PlayContext {
    let ids: Vec<TrackId> = (0..N).map(|k| (k * 7) % N + 1).collect();
    PlayContext { source_id: "pl".into(), source_name: "Test".into(), track_ids: ids, index }
}

fn other_mode(m: ShuffleMode, k: usize) -> ShuffleMode {
    let all = [ShuffleMode::Random, ShuffleMode::Smart, ShuffleMode::Albums];
    let i = all.iter().position(|x| *x == m).unwrap_or(0);
    all[(i + 1 + k % 2) % 3]
}

fn shown(s: &PlayerState) -> String {
    format!("track {:?}, upNext {:?}, queue {:?}, shuffle {}, repeat {:?}", s.track_id, s.up_next, s.queue, s.shuffle, s.repeat)
}

/// A plain walk (no edits) through the whole shuffled context: every promise is kept, the walk
/// plays every track exactly once, and the flavour's rules hold over the whole walk.
fn walk_whole_context(mode: ShuffleMode, seeds: u64) {
    let (p, _) = player(&format!("upnext-walk-{mode:?}"), 20.0, 1.0, mode);
    p.set_shuffle(true);
    for seed in 0..seeds {
        p.play_context(context(seed as usize * 5 % N as usize));
        p.sync();
        let first = p.state().track_id.unwrap();
        // album shuffle starts inside the current album: its earlier tracks are not in the walk
        let skipped: Vec<TrackId> = if mode == ShuffleMode::Albums { ((album_of(first) as TrackId - 1) * 4 + 1..first).collect() } else { Vec::new() };
        let total = N as usize - skipped.len();
        let mut played = vec![first];
        loop {
            let s = p.state();
            // no repeats inside the promise, never the current track (queue empty, repeat off)
            let uniq: HashSet<TrackId> = s.up_next.iter().copied().chain(s.track_id).collect();
            assert_eq!(uniq.len(), s.up_next.len() + 1, "{mode:?} seed {seed}: {}", shown(&s));
            let left = total - played.len();
            assert_eq!(s.up_next.len(), left.min(UP_NEXT_LEN), "{mode:?} seed {seed}: {}", shown(&s));
            if s.up_next.is_empty() {
                break;
            }
            p.next();
            p.sync();
            let t = p.state();
            assert_eq!(t.track_id, Some(s.up_next[0]), "{mode:?} seed {seed}: next did not play the announced track; before: {}", shown(&s));
            assert!(t.up_next.starts_with(&s.up_next[1..]), "{mode:?} seed {seed}: the promise changed by itself: {} → {}", shown(&s), shown(&t));
            played.push(t.track_id.unwrap());
        }
        let mut sorted = played.clone();
        sorted.sort();
        assert_eq!(sorted, (1..=N).filter(|t| !skipped.contains(t)).collect::<Vec<_>>(), "{mode:?} seed {seed}: every track exactly once");
        match mode {
            ShuffleMode::Smart => {
                // 4 artists with 6 tracks each: never the same artist twice in a row
                assert!(played.windows(2).all(|w| artist_of(w[0]) != artist_of(w[1])), "{mode:?} seed {seed}: {played:?}");
            }
            ShuffleMode::Albums => {
                // the rest of the first album, then whole albums in album order
                let first = played[0];
                let rest_of_first = (first..=album_of(first) as TrackId * 4).count();
                for w in played[..rest_of_first].windows(2) {
                    assert_eq!(w[1], w[0] + 1, "{mode:?} seed {seed}: current album first: {played:?}");
                }
                assert_eq!((played.len() - rest_of_first) % 4, 0);
                for chunk in played[rest_of_first..].chunks(4) {
                    let base = (album_of(chunk[0]) as TrackId - 1) * 4 + 1;
                    assert_eq!(chunk.to_vec(), (base..base + 4).collect::<Vec<_>>(), "{mode:?} seed {seed}: album split: {played:?}");
                }
            }
            ShuffleMode::Random => {}
        }
    }
    p.stop();
}

#[test]
fn up_next_walk_random() {
    walk_whole_context(ShuffleMode::Random, 6);
}

#[test]
fn up_next_walk_smart() {
    walk_whole_context(ShuffleMode::Smart, 6);
}

#[test]
fn up_next_walk_albums() {
    walk_whole_context(ShuffleMode::Albums, 6);
}

/// `next` with edits in between: whatever was edited, the state after the edit names what the
/// following `next` plays, and a `next` without an edit keeps the rest of the promise.
fn next_with_edits(start_mode: ShuffleMode, seeds: u64) {
    let (p, _) = player(&format!("upnext-edit-{start_mode:?}"), 20.0, 1.0, start_mode);
    p.set_shuffle(true);
    let mut mode = start_mode;
    for seed in 0..seeds {
        let mut rng = Rng(seed * 0x9E37_79B9 + 17 + start_mode as u64);
        p.set_queue(Vec::new());
        p.set_repeat(RepeatMode::Off);
        p.play_context(context(rng.below(N as usize)));
        p.sync();
        for step in 0..60 {
            let mut edited = true;
            match rng.below(14) {
                0 => p.enqueue(vec![rng.below(N as usize) as TrackId + 1]),
                1 => p.play_next(vec![rng.below(N as usize) as TrackId + 1, rng.below(N as usize) as TrackId + 1]),
                2 => p.set_queue(Vec::new()),
                3 => p.set_repeat(if rng.below(2) == 0 { RepeatMode::All } else { RepeatMode::Off }),
                4 => {
                    mode = other_mode(mode, rng.below(2));
                    p.set_audio_settings(AudioSettings { shuffle_mode: mode, ..Default::default() });
                }
                5 => {
                    let on = !p.state().shuffle;
                    p.set_shuffle(on);
                }
                6 => p.prev(),
                7 => p.set_repeat(RepeatMode::One), // (ignored by `next` and by the promise)
                _ => edited = false,
            }
            p.sync();
            let s = p.state();
            // the queue, then (at most) UP_NEXT_LEN context tracks
            assert!(s.up_next.len() <= UP_NEXT_LEN + s.queue.len(), "{}", shown(&s));
            assert_eq!(&s.up_next[..s.queue.len().min(s.up_next.len())], &s.queue[..s.queue.len().min(s.up_next.len())], "queue first: {}", shown(&s));
            if s.repeat == RepeatMode::All {
                assert_eq!(s.up_next.len(), UP_NEXT_LEN + s.queue.len(), "repeat all never runs out: {}", shown(&s));
            }
            if s.up_next.is_empty() {
                // ran through the context: start over
                assert!(s.queue.is_empty());
                p.set_repeat(RepeatMode::All);
                continue;
            }
            p.next();
            p.sync();
            let t = p.state();
            assert_eq!(t.track_id, Some(s.up_next[0]), "{start_mode:?} seed {seed} step {step}: next did not play the announced track; before: {}", shown(&s));
            assert_eq!(t.status, S::Playing);
            // (the edit came before `s`: `next` itself only consumes the first entry)
            assert!(t.up_next.starts_with(&s.up_next[1..]), "{start_mode:?} seed {seed} step {step} (edited: {edited}): {} → {}", shown(&s), shown(&t));
            if rng.below(4) == 0 {
                p.set_repeat(RepeatMode::Off);
            }
        }
    }
    p.stop();
}

#[test]
fn up_next_with_edits_random() {
    next_with_edits(ShuffleMode::Random, 5);
}

#[test]
fn up_next_with_edits_smart() {
    next_with_edits(ShuffleMode::Smart, 5);
}

#[test]
fn up_next_with_edits_albums() {
    next_with_edits(ShuffleMode::Albums, 5);
}

/// Natural track ends (gapless splices — the next track is in the decoder's buffer before it is
/// heard) with edits sent at random moments from another thread: every track that starts is the
/// first of the last promise published while the track before it was playing.
fn natural_ends_with_edits(start_mode: ShuffleMode, seed: u64) {
    let (p, ev) = player(&format!("upnext-nat-{start_mode:?}"), 0.25, 1.0, start_mode);
    p.set_shuffle(true);
    let mut rng = Rng(seed);
    let mut mode = start_mode;
    p.play_context(context(rng.below(N as usize)));
    let t0 = Instant::now();
    let started = |ev: &Mutex<Vec<PlayerEvent>>| ev.lock().iter().filter(|e| matches!(e, PlayerEvent::TrackStarted(_))).count();
    while started(&ev) < 30 && t0.elapsed() < Duration::from_secs(40) {
        std::thread::sleep(Duration::from_millis(rng.below(120) as u64));
        match rng.below(8) {
            0 => p.enqueue(vec![rng.below(N as usize) as TrackId + 1]),
            1 => p.set_queue(Vec::new()),
            2 => {
                mode = other_mode(mode, rng.below(2));
                p.set_audio_settings(AudioSettings { shuffle_mode: mode, ..Default::default() });
            }
            3 => {
                let on = !p.state().shuffle;
                p.set_shuffle(on);
            }
            4 => p.set_repeat(RepeatMode::All),
            5 => p.set_repeat(RepeatMode::Off),
            _ => {}
        }
        if p.state().status == S::Stopped {
            // ran out of tracks: go on from the start
            p.set_repeat(RepeatMode::All);
            p.play_context(context(rng.below(N as usize)));
        }
    }
    p.stop();
    p.sync();
    let log = ev.lock().clone();
    let (mut current, mut promise): (Option<TrackId>, Option<Vec<TrackId>>) = (None, None);
    let mut checked = 0;
    for e in &log {
        match e {
            PlayerEvent::StateChanged(s) if s.track_id.is_some() && s.track_id == current && s.status != S::Stopped => promise = Some(s.up_next.clone()),
            PlayerEvent::StateChanged(s) if s.status == S::Stopped => (current, promise) = (None, None),
            PlayerEvent::TrackStarted(t) => {
                if let (Some(_), Some(pr)) = (current, promise.as_ref()) {
                    assert_eq!(pr.first(), Some(t), "{start_mode:?} seed {seed}: after {current:?} the promise was {pr:?}, {t} started");
                    checked += 1;
                }
                (current, promise) = (Some(*t), None);
            }
            _ => {}
        }
    }
    assert!(checked >= 15, "{start_mode:?}: only {checked} track changes checked");
}

#[test]
fn up_next_natural_ends_random() {
    natural_ends_with_edits(ShuffleMode::Random, 3);
}

#[test]
fn up_next_natural_ends_smart() {
    natural_ends_with_edits(ShuffleMode::Smart, 5);
}

#[test]
fn up_next_natural_ends_albums() {
    natural_ends_with_edits(ShuffleMode::Albums, 7);
}

/// `play_up_next`: a context entry jumps the play order there (queue kept, `prev` walks back over
/// the passed tracks), a queue entry plays and leaves the queue, a stale index does nothing.
#[test]
fn play_up_next_jumps_in_the_promised_order() {
    for mode in [ShuffleMode::Random, ShuffleMode::Smart, ShuffleMode::Albums] {
        let (p, _) = player(&format!("upnext-jump-{mode:?}"), 20.0, 1.0, mode);
        p.set_shuffle(true);
        p.play_context(context(0));
        p.set_queue(vec![23, 24]);
        p.sync();
        let s = p.state();
        assert_eq!(s.up_next.len(), 2 + UP_NEXT_LEN);
        let (c2, c3) = (s.up_next[3], s.up_next[4]);
        p.play_up_next(4, s.up_next[5]); // stale: entry 4 is not that track
        p.sync();
        assert_eq!(p.state().track_id, s.track_id, "{mode:?}: a stale index is ignored");
        p.play_up_next(4, c3);
        p.sync();
        let t = p.state();
        assert_eq!(t.track_id, Some(c3), "{mode:?}");
        assert_eq!(t.queue, vec![23, 24], "{mode:?}: the queue stays");
        assert_eq!(&t.up_next[..4], &[23, 24, s.up_next[5], s.up_next[6]], "{mode:?}: {}", shown(&t));
        p.prev();
        p.sync();
        assert_eq!(p.state().track_id, Some(c2), "{mode:?}: prev goes back over the passed tracks");
        p.play_up_next(1, 24);
        p.sync();
        let u = p.state();
        assert_eq!((u.track_id, u.queue.clone()), (Some(24), vec![23]), "{mode:?}");
        assert_eq!(&u.up_next[..3], &[23, c3, s.up_next[5]], "{mode:?}: after a queue entry the context goes on where it stood: {}", shown(&u));
        p.next();
        p.sync();
        assert_eq!(p.state().track_id, Some(23));
        p.stop();
    }
}

/// Without shuffle the same field holds the context order; repeat all wraps; extending the
/// context (auto-continue / radio) extends the promise.
#[test]
fn up_next_in_order_repeat_and_extension() {
    let (p, ev) = player("upnext-order", 20.0, 1.0, ShuffleMode::Random);
    p.set_audio_settings(AudioSettings { auto_continue: true, ..Default::default() });
    let ctx = |ids: &[TrackId], index| PlayContext { source_id: "pl".into(), source_name: "Test".into(), track_ids: ids.to_vec(), index };
    p.play_context(ctx(&[1, 2, 3, 4, 5, 6, 7, 8], 1));
    p.sync();
    assert_eq!(p.state().up_next, vec![3, 4, 5, 6, 7]);
    p.enqueue(vec![20]);
    p.play_next(vec![21]);
    p.sync();
    assert_eq!(p.state().up_next, vec![21, 20, 3, 4, 5, 6, 7], "the queue, then five context tracks");
    // a huge queue: only its head, nothing of the context
    p.set_queue((0..150).map(|k| k % N + 1).collect());
    p.sync();
    assert_eq!(p.state().up_next, (0..riff_core::UP_NEXT_QUEUE_MAX as TrackId).map(|k| k % N + 1).collect::<Vec<_>>());
    p.set_queue(vec![21, 20]);
    p.sync();
    p.set_repeat(RepeatMode::All);
    p.play_context(ctx(&[1, 2], 0));
    p.set_queue(Vec::new());
    p.sync();
    assert_eq!(p.state().up_next, vec![2, 1, 2, 1, 2]);
    p.prev(); // at the start of the context with repeat all: the last track
    p.sync();
    assert_eq!((p.state().track_id, p.state().up_next.clone()), (Some(2), vec![1, 2, 1, 2, 1]));
    p.set_repeat(RepeatMode::Off);
    p.play_context(ctx(&[1, 2, 3], 1));
    p.sync();
    assert_eq!(p.state().up_next, vec![3]);
    p.next(); // the last track: the app is asked for more
    p.sync();
    let t0 = Instant::now();
    let token = loop {
        if let Some(t) = ev.lock().iter().rev().find_map(|e| if let PlayerEvent::ContextEnding { token } = e { Some(*token) } else { None }) {
            break t;
        }
        assert!(t0.elapsed() < Duration::from_secs(30), "no ContextEnding");
        std::thread::sleep(Duration::from_millis(5));
    };
    assert!(p.state().up_next.is_empty());
    p.extend_context(token, vec![9, 10], None);
    p.sync();
    assert_eq!(p.state().up_next, vec![9, 10]);
    p.next();
    p.sync();
    assert_eq!((p.state().track_id, p.state().up_next.clone()), (Some(9), vec![10]));
    p.stop();
    p.sync();
    assert_eq!(p.state().up_next, vec![10], "stopped: still the order a play would follow");
}
