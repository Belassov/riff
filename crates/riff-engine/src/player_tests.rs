//! Controller tests on the null output (no hardware). Tracks are tiny generated WAVs; the null
//! sink runs faster than real time so natural track ends happen quickly.

use super::*;
use crate::decode::tests::{temp_dir, write_test_wav};
use crate::output::NullConfig;
use riff_core::PlaybackStatus as S;
use std::collections::HashMap;
use std::path::Path;

struct Lib(HashMap<TrackId, TrackSource>);

impl TrackResolver for Lib {
    fn resolve(&self, id: TrackId) -> Option<TrackSource> {
        self.0.get(&id).cloned()
    }
}

struct Rig {
    p: Player,
    ev: Arc<Mutex<Vec<PlayerEvent>>>,
}

const RATE: u32 = 8000;

fn track(dir: &Path, id: TrackId, secs: f64) -> (TrackId, TrackSource) {
    let frames = (secs * RATE as f64) as usize;
    let amp = 0.05 * id as f32;
    let p = write_test_wav(dir, &format!("t{id}.wav"), RATE, 1, frames, move |_, _| amp);
    (id, TrackSource { path: p, duration: secs, ..Default::default() })
}

fn rig(tag: &str, tracks: &[(TrackId, f64)], cfg: NullConfig) -> Rig {
    let dir = temp_dir(tag);
    let mut m: HashMap<TrackId, TrackSource> = tracks.iter().map(|&(id, s)| track(&dir, id, s)).collect();
    m.insert(99, TrackSource { path: dir.join("missing.flac"), duration: 1.0, ..Default::default() });
    let ev: Arc<Mutex<Vec<PlayerEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev2 = ev.clone();
    let sink: EventSink = Arc::new(move |e| {
        if !matches!(e, PlayerEvent::Viz(_)) {
            ev2.lock().push(e)
        }
    });
    let p = Player::new(
        Arc::new(Lib(m)),
        sink,
        PlayerOptions { backend: OutputBackend::Null(cfg), ..Default::default() },
    );
    Rig { p, ev }
}

fn fast() -> NullConfig {
    NullConfig { speed: 10.0, ..Default::default() }
}

impl Rig {
    fn started(&self) -> Vec<TrackId> {
        self.ev
            .lock()
            .iter()
            .filter_map(|e| if let PlayerEvent::TrackStarted(t) = e { Some(*t) } else { None })
            .collect()
    }
    fn errors(&self) -> usize {
        self.error_list().len()
    }
    fn error_list(&self) -> Vec<PlayerError> {
        self.ev.lock().iter().filter_map(|e| if let PlayerEvent::Error(e) = e { Some(e.clone()) } else { None }).collect()
    }
    /// Generous limit: the suite runs in parallel, often next to other builds on the machine
    /// (and some paths spawn ffprobe). A healthy run needs a fraction of it.
    fn wait(&self, what: &str, f: impl Fn(&Rig) -> bool) {
        let t0 = Instant::now();
        while !f(self) {
            assert!(
                t0.elapsed() < Duration::from_secs(30),
                "timeout waiting for {what}; started={:?} errors={:?} state={:?}",
                self.started(),
                self.error_list(),
                self.p.state()
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    fn wait_stopped(&self) {
        self.wait("stopped", |r| r.p.state().status == S::Stopped && !r.started().is_empty());
    }
}

fn ctx(ids: &[TrackId], index: usize) -> PlayContext {
    PlayContext { source_id: "pl".into(), source_name: "Test".into(), track_ids: ids.to_vec(), index }
}

/// Remember the rows the UI saw, then consume the head and append another copy of track 2.
fn shifted_queue(tag: &str) -> (Rig, Vec<QueueKey>) {
    let r = rig(tag, &[(1, 8.0), (2, 8.0), (3, 8.0)], NullConfig { speed: 1.0, ..Default::default() });
    r.p.set_queue(vec![1, 2, 1, 3]);
    r.p.sync();
    let seen = r.p.state().queue_keys;
    r.p.next();
    r.p.pause();
    r.p.enqueue(vec![2]);
    r.p.sync();
    assert_eq!(r.p.state().queue, [2, 1, 3, 2]);
    (r, seen)
}

#[test]
fn atomic_queue_insert_move_remove_and_play_address_occurrences() {
    use QueueEdit::*;
    use QueueEditResult::{Applied, Unchanged};
    use QueueGap::*;
    let (r, seen) = shifted_queue("atomic-rows");
    let edit = |op| r.p.edit_queue(op).unwrap();
    assert_eq!(edit(Remove { key: seen[0] }), Unchanged, "the consumed copy stays gone");
    assert_eq!(edit(Play { key: seen[0] }), Unchanged);
    assert_eq!(edit(Move { key: seen[0], at: End }), Unchanged);
    assert_eq!(edit(Move { key: seen[1], at: Before(seen[0]) }), Unchanged);
    assert_eq!(edit(Insert { at: Before(seen[3]), ids: vec![3, 1] }), Applied);
    assert_eq!(r.p.state().queue, [2, 1, 3, 1, 3, 2]);
    assert_eq!(edit(Move { key: seen[2], at: After(seen[3]) }), Applied);
    assert_eq!(r.p.state().queue, [2, 3, 1, 3, 1, 2]);
    assert_eq!(edit(Remove { key: seen[1] }), Applied);
    assert_eq!(edit(Remove { key: seen[1] }), Unchanged, "a repeated delete preserves the later copy");
    assert_eq!(edit(Play { key: seen[2] }), Applied);
    r.p.pause();
    r.p.sync();
    assert_eq!(r.p.state().track_id, Some(1));
    assert_eq!(r.p.state().queue, [3, 1, 3, 2], "play removes the later occurrence of track 1");
    assert_eq!(edit(Insert { at: Before(seen[0]), ids: vec![2] }), Applied);
    assert_eq!(r.p.state().queue, [3, 1, 3, 2, 2], "drop with a vanished anchor appends");
}

#[test]
fn atomic_queue_insert_after_a_natural_end_preserves_the_remaining_occurrences() {
    let r = rig("atomic-natural", &[(1, 8.0), (2, 8.0), (3, 0.2)], NullConfig { speed: 1.0, ..Default::default() });
    r.p.set_queue(vec![1, 2, 1]);
    r.p.sync();
    let seen = r.p.state().queue_keys;
    r.p.play_context(ctx(&[3], 0));
    r.wait("queued head heard", |r| r.p.state().track_id == Some(1));
    r.p.pause();
    r.p.enqueue(vec![2]);
    let edit = QueueEdit::Insert { at: QueueGap::Before(seen[2]), ids: vec![3] };
    assert_eq!(r.p.edit_queue(edit).unwrap(), QueueEditResult::Applied);
    let state = r.p.state();
    assert_eq!(state.queue, [2, 3, 1, 2]);
    assert_eq!([state.queue_keys[0], state.queue_keys[2]], [seen[1], seen[2]]);
}

#[test]
fn atomic_queue_clear_returns_only_removed_entries_and_undo_prepends() {
    use QueueEdit::*;
    let (r, seen) = shifted_queue("atomic-clear");
    let QueueEditResult::Cleared { ids } = r.p.edit_queue(Clear).unwrap() else { panic!("expected a clear receipt") };
    assert_eq!(ids, [2, 1, 3, 2]);
    r.p.enqueue(vec![3]);
    r.p.play_next(vec![1]);
    r.p.edit_queue(Insert { at: QueueGap::Front, ids }).unwrap();
    assert_eq!(r.p.state().queue, [2, 1, 3, 2, 1, 3]);
    assert_eq!(r.p.edit_queue(Remove { key: seen[1] }).unwrap(), QueueEditResult::Unchanged);
    let newest = *r.p.state().queue_keys.iter().max().unwrap();
    r.p.edit_queue(SetQueued { track: 1, seen: Some(newest) }).unwrap();
    assert_eq!(r.p.state().queue, [2, 3, 2, 3]);
    r.p.edit_queue(SetQueued { track: 1, seen: None }).unwrap();
    assert_eq!(r.p.edit_queue(SetQueued { track: 1, seen: Some(newest) }).unwrap(), QueueEditResult::Unchanged);
    assert_eq!(r.p.edit_queue(SetQueued { track: 1, seen: None }).unwrap(), QueueEditResult::Unchanged);
    assert_eq!(r.p.state().queue, [2, 3, 2, 3, 1]);
}

#[test]
fn atomic_queue_shuffle_undo_checks_the_live_prefix_including_duplicate_keys() {
    use QueueEdit::*;
    use QueueEditResult::*;
    let (r, _) = shifted_queue("atomic-shuffle");
    let original = r.p.state();
    let Shuffled { before, after } = r.p.edit_queue(Shuffle).unwrap() else { panic!("expected a shuffle receipt") };
    let shuffled = r.p.state();
    assert_ne!(shuffled.queue, original.queue);
    assert_eq!(before, original.queue_keys);
    assert_eq!(after, shuffled.queue_keys);
    r.p.enqueue(vec![2, 3]);
    assert_eq!(r.p.edit_queue(UndoShuffle { before, after }).unwrap(), Applied);
    assert_eq!(r.p.state().queue, [2, 1, 3, 2, 2, 3]);
    assert!(r.p.state().queue_keys.starts_with(&original.queue_keys));

    let Shuffled { before, after } = r.p.edit_queue(Shuffle).unwrap() else { panic!("expected a shuffle receipt") };
    let same_tracks = r.p.state().queue;
    r.p.next();
    r.p.pause();
    r.p.sync();
    let remaining = r.p.state().queue_keys;
    assert_eq!(remaining, after[1..]);
    assert_eq!(r.p.edit_queue(UndoShuffle { before: before.clone(), after: after.clone() }).unwrap(), Unchanged);
    assert_eq!(r.p.state().queue_keys, remaining);
    r.p.set_queue(same_tracks);
    r.p.sync();
    let replaced = r.p.state().queue_keys;
    assert_eq!(r.p.edit_queue(UndoShuffle { before, after }).unwrap(), Unchanged);
    assert_eq!(r.p.state().queue_keys, replaced);
}

#[test]
fn queue_plays_before_context_and_keeps_index() {
    let r = rig("queue", &[(1, 0.4), (2, 0.4), (3, 0.4), (5, 0.4)], fast());
    r.p.play_context(ctx(&[1, 2, 3], 0));
    r.p.enqueue(vec![5]);
    r.wait("track 5", |r| r.started().contains(&5));
    let s = r.p.state();
    assert_eq!(s.track_id, Some(5));
    assert_eq!(s.context.as_ref().unwrap().index, 0, "queued track must not move the context index");
    assert!(s.queue.is_empty());
    r.wait_stopped();
    assert_eq!(r.started(), vec![1, 5, 2, 3]);
    assert_eq!(r.p.state().context.unwrap().index, 2);
}

#[test]
fn play_next_goes_to_front() {
    let r = rig("playnext", &[(1, 0.4), (2, 0.4), (5, 0.4), (6, 0.4)], fast());
    r.p.play_context(ctx(&[1, 2], 0));
    r.p.pause(); // (so the queue cannot start being consumed before it is looked at)
    r.p.enqueue(vec![5]);
    r.p.play_next(vec![6]);
    r.p.sync();
    assert_eq!(r.p.state().queue, vec![6, 5]);
    r.p.play();
    r.wait_stopped();
    assert_eq!(r.started(), vec![1, 6, 5, 2]);
}

#[test]
fn repeat_one_and_all() {
    let r = rig("repeat", &[(1, 0.3), (2, 0.3)], fast());
    r.p.set_repeat(RepeatMode::One);
    r.p.play_context(ctx(&[1, 2], 0));
    r.wait("3 plays of 1", |r| r.started().len() >= 3);
    assert!(r.started().iter().take(3).all(|&t| t == 1));
    r.p.set_repeat(RepeatMode::All);
    r.wait("wrap to 1 again", |r| {
        let s = r.started();
        s.windows(3).any(|w| w == [1, 2, 1])
    });
    r.p.set_repeat(RepeatMode::Off);
    r.wait_stopped();
}

#[test]
fn shuffle_keeps_current_and_covers_all() {
    let ids: Vec<TrackId> = (1..=6).collect();
    let tracks: Vec<(TrackId, f64)> = ids.iter().map(|&i| (i, 0.25)).collect();
    let r = rig("shuffle", &tracks, fast());
    r.p.play_context(ctx(&ids, 2));
    r.p.pause(); // (these tracks last 25 ms of real time: look at the state before they move on)
    r.p.set_shuffle(true);
    r.p.sync();
    let s = r.p.state();
    assert_eq!(s.track_id, Some(3), "current track stays when shuffle turns on");
    assert_eq!(s.context.as_ref().unwrap().index, 2);
    r.p.play();
    r.wait_stopped();
    let mut got = r.started();
    assert_eq!(got[0], 3);
    got.sort();
    assert_eq!(got, ids, "every track exactly once");
}

#[test]
fn prev_restarts_after_3s_else_goes_back() {
    let r = rig("prev", &[(1, 6.0), (2, 6.0), (3, 6.0)], NullConfig { speed: 1.0, ..Default::default() });
    r.p.play_context(ctx(&[1, 2, 3], 1));
    r.p.pause();
    r.p.sync();
    r.p.seek(4.0);
    r.p.sync();
    assert!((r.p.state().position - 4.0).abs() < 0.01);
    r.p.prev(); // > 3 s → restart same track
    r.p.sync();
    let s = r.p.state();
    assert_eq!(s.track_id, Some(2));
    assert!(s.position < 0.5, "{}", s.position);
    r.p.prev(); // < 3 s → previous
    r.p.sync();
    assert_eq!(r.p.state().track_id, Some(1));
    assert_eq!(r.p.state().context.unwrap().index, 0);
    r.p.prev(); // first track, repeat off → restart
    r.p.sync();
    assert_eq!(r.p.state().track_id, Some(1));
    r.p.next();
    r.p.next();
    r.p.sync();
    assert_eq!(r.p.state().track_id, Some(3));
    r.p.next(); // end of context → stop
    r.p.sync();
    assert_eq!(r.p.state().status, S::Stopped);
}

#[test]
fn stop_after_current_resets() {
    let r = rig("sac", &[(1, 0.4), (2, 0.4)], fast());
    r.p.play_context(ctx(&[1, 2], 0));
    r.p.set_stop_after_current(true);
    r.wait_stopped();
    let s = r.p.state();
    assert_eq!(r.started(), vec![1]);
    assert!(!s.stop_after_current);
    assert_eq!(s.track_id, Some(1));
}

#[test]
fn undecodable_track_is_skipped() {
    let r = rig("skip", &[(1, 0.3), (2, 0.3)], fast());
    r.p.play_context(ctx(&[1, 99, 2], 0));
    r.wait_stopped();
    assert_eq!(r.started(), vec![1, 2]);
    assert!(r.errors() >= 1);
    assert!(r.p.state().last_error.is_some());
    // Starting directly on a broken track skips forward too.
    let r = rig("skip2", &[(1, 0.3), (2, 0.3)], fast());
    r.p.play_context(ctx(&[99, 2], 0));
    r.wait_stopped();
    assert_eq!(r.started(), vec![2]);
}

#[test]
fn restore_is_paused_without_device_then_plays() {
    let r = rig("restore", &[(1, 2.0), (2, 2.0)], fast());
    let st = PlayerState {
        track_id: Some(2),
        position: 0.7,
        volume: 0.5,
        shuffle: false,
        queue: vec![1],
        context: Some(ctx(&[1, 2], 1)),
        ..Default::default()
    };
    r.p.restore(st);
    r.p.sync();
    let s = r.p.state();
    assert_eq!(s.status, S::Paused);
    assert_eq!(s.track_id, Some(2));
    assert!((s.position - 0.7).abs() < 1e-9);
    assert!(s.output.is_none(), "device must not be opened on restore");
    assert_eq!(s.queue, vec![1]);
    assert!((s.volume - 0.5).abs() < 1e-6);
    r.p.play();
    r.wait("track 2 audible", |r| r.p.state().position > 0.75);
    let s = r.p.state();
    assert_eq!(s.status, S::Playing);
    assert!(s.position >= 0.69, "{}", s.position);
    assert!(s.output.is_some());
    // Resuming a restored track mid-way is not a new play (the old session counted it).
    assert!(r.started().is_empty(), "{:?}", r.started());
    // The queued track that follows is.
    r.wait("queued track 1", |r| r.started() == vec![1]);
}

#[test]
fn restore_at_zero_counts_the_play() {
    let r = rig("restore0", &[(1, 0.5)], fast());
    r.p.restore(PlayerState { track_id: Some(1), position: 0.0, context: Some(ctx(&[1], 0)), ..Default::default() });
    r.p.play();
    r.wait_stopped();
    assert_eq!(r.started(), vec![1]);
}

#[test]
fn device_fault_pauses_then_resumes_without_recount() {
    let dir = temp_dir("fault");
    let fault = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut m = HashMap::new();
    m.insert(1, track(&dir, 1, 3.0).1);
    let cfg = NullConfig { speed: 1.0, fault: Some(fault.clone()), ..Default::default() };
    let r = player_with(m, cfg, AudioSettings::default());
    r.p.play_context(ctx(&[1], 0));
    r.wait("audible", |r| r.started() == vec![1] && r.p.state().position > 0.3);
    fault.store(true, Ordering::Release);
    r.wait("paused by fault", |r| r.p.state().status == S::Paused);
    let s = r.p.state();
    assert!(s.last_error.is_some());
    let at = s.position;
    assert!(at > 0.25, "{at}");
    // Auto-resume (bounded retries) at the same position; the play is not counted twice.
    r.wait("resumed", |r| r.p.state().status == S::Playing && r.p.state().output.is_some());
    let p = r.p.state().position;
    assert!(p >= at - 0.05 && p < at + 1.0, "resumed at {p}, faulted at {at}");
    assert_eq!(r.started(), vec![1]);
    // Pause during the retry window cancels the resume.
    fault.store(true, Ordering::Release);
    r.wait("paused by fault again", |r| r.p.state().status == S::Paused);
    r.p.pause();
    r.p.stop();
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(r.p.state().status, S::Stopped);
}

#[test]
fn empty_and_junk_tracks_are_skipped_gaplessly() {
    let dir = temp_dir("odd-player");
    let mut m = HashMap::new();
    let z = write_test_wav(&dir, "zero.wav", RATE, 1, 0, |_, _| 0.0);
    let junk = dir.join("junk.mp3");
    std::fs::write(&junk, vec![0x55u8; 3000]).unwrap();
    m.insert(1, TrackSource { path: z, ..Default::default() });
    m.insert(2, TrackSource { path: junk, duration: 3.0, ..Default::default() });
    m.insert(3, track(&dir, 3, 0.3).1);
    let r = player_with(m, fast(), AudioSettings::default());
    r.p.play_context(ctx(&[1, 2, 3], 0));
    r.wait("track 3 heard", |r| r.started().contains(&3));
    r.wait_stopped();
    assert_eq!(r.started().last(), Some(&3));
}

#[test]
fn last_error_clears_on_next_user_play() {
    let r = rig("lasterr", &[(2, 0.3)], fast());
    r.p.play_context(ctx(&[99, 2], 0));
    r.wait_stopped();
    assert!(r.p.state().last_error.is_some(), "missing file must be reported");
    r.p.play();
    r.p.sync();
    assert_eq!(r.p.state().last_error, None);
    r.wait("replayed", |r| r.started() == vec![2, 2]);
}

/// A next track shorter than the crossfade (or one that errors right away) must not stall the
/// decoder: A finishes fading out, B and the track after it still play.
#[test]
fn crossfade_into_track_shorter_than_fade() {
    let dir = temp_dir("xfade-short");
    let a = write_test_wav(&dir, "a.wav", 8000, 1, 8000, |_, _| 0.3);
    let b = write_test_wav(&dir, "b.wav", 8000, 1, 400, |_, _| 0.3); // 50 ms ≪ 250 ms fade
    let c = write_test_wav(&dir, "c.wav", 8000, 1, 4000, |_, _| 0.3);
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: 1.0, album_id: Some(1), ..Default::default() });
    m.insert(2, TrackSource { path: b, duration: 0.05, album_id: Some(2), ..Default::default() });
    m.insert(3, TrackSource { path: c, duration: 0.5, album_id: Some(3), ..Default::default() });
    let cap = Arc::new(Mutex::new(Vec::new()));
    let cfg = NullConfig { speed: 2.0, capture: Some(cap.clone()), ..Default::default() };
    let r = player_with(m, cfg, AudioSettings { crossfade_ms: 250, ..Default::default() });
    r.p.set_volume(1.0);
    r.p.play_context(ctx(&[1, 2, 3], 0));
    r.wait_stopped();
    assert_eq!(r.started(), vec![1, 2, 3]);
    // A's tail keeps fading (no full-level jump after B ended).
    let left: Vec<f32> = cap.lock().iter().step_by(2).copied().collect();
    let max = left.iter().fold(0f32, |a, b| a.max(b.abs()));
    assert!(max < 0.45, "{max}");
}

/// ReplayGain settings act on the playing track at once (no wait for the next track), including
/// the preamp for files without RG tags.
#[test]
fn rg_change_applies_to_playing_track() {
    let dir = temp_dir("rg-live");
    let a = write_test_wav(&dir, "a.wav", 8000, 1, 16000, |_, _| 0.4);
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: 2.0, ..Default::default() }); // no RG tags
    let cap = Arc::new(Mutex::new(Vec::new()));
    let cfg = NullConfig { speed: 2.0, capture: Some(cap.clone()), ..Default::default() };
    let audio = AudioSettings { replay_gain: riff_core::ReplayGainMode::Album, ..Default::default() };
    let r = player_with(m, cfg, audio.clone());
    r.p.set_volume(1.0);
    r.p.play_context(ctx(&[1], 0));
    r.wait("audible", |r| r.p.state().position > 0.2);
    r.p.set_audio_settings(AudioSettings { rg_preamp_no_tags: -6.0206, ..audio });
    r.wait_stopped();
    let left: Vec<f32> = cap.lock().iter().step_by(2).copied().collect();
    let first = left.iter().position(|v| v.abs() > 1e-4).unwrap();
    let last = left.iter().rposition(|v| v.abs() > 1e-4).unwrap();
    assert!((left[first + 800] - 0.4).abs() < 1e-3, "{}", left[first + 800]);
    assert!((left[last - 800] - 0.2).abs() < 1e-3, "{}", left[last - 800]);
}

/// Two halves of one continuous ramp played gaplessly must come out bit-identical and contiguous.
#[test]
fn gapless_splice_is_sample_exact() {
    let dir = temp_dir("gapless");
    let n1 = 3001; // odd sizes: boundary not aligned to anything
    let n2 = 2999;
    let f = |i: usize| ((i % 400) as f32 / 400.0) * 0.5 + 0.1;
    let a = write_test_wav(&dir, "a.wav", RATE, 1, n1, move |i, _| f(i));
    let b = write_test_wav(&dir, "b.wav", RATE, 1, n2, move |i, _| f(i + n1));
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: n1 as f64 / RATE as f64, ..Default::default() });
    m.insert(2, TrackSource { path: b, duration: n2 as f64 / RATE as f64, ..Default::default() });
    let cap = Arc::new(Mutex::new(Vec::new()));
    let cfg = NullConfig { speed: 2.0, capture: Some(cap.clone()), ..Default::default() };
    let ev: Arc<Mutex<Vec<PlayerEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev2 = ev.clone();
    let p = Player::new(
        Arc::new(Lib(m)),
        Arc::new(move |e| ev2.lock().push(e)),
        PlayerOptions { backend: OutputBackend::Null(cfg), ..Default::default() },
    );
    p.set_volume(1.0);
    p.sync();
    p.play_context(ctx(&[1, 2], 0));
    let r = Rig { p, ev };
    r.wait_stopped();
    assert_eq!(r.started(), vec![1, 2]);
    let out = cap.lock().clone();
    // Null output is stereo (mono duplicated); take the left channel.
    let left: Vec<f32> = out.iter().step_by(2).copied().collect();
    let first = left.iter().position(|v| *v != 0.0).expect("audio");
    let fade = (RATE / 200) as usize + 2; // 5 ms fade-in at start
    let total = n1 + n2;
    for i in fade..total {
        let want = (f(i) * 32767.0).round() / 32768.0;
        assert_eq!(left[first + i], want, "sample {i} (boundary at {n1})");
    }
    assert_eq!(left[first + total], 0.0, "silence after the end");
}

/// Consecutive CUE ranges of one file continue the same decoder: exact frame count.
#[test]
fn cue_continuation_is_seamless() {
    let dir = temp_dir("cuecont");
    let n = 8000 * 2;
    let f = |i: usize| ((i % 333) as f32 / 333.0) * 0.4 + 0.05;
    let img = write_test_wav(&dir, "img.wav", RATE, 1, n, move |i, _| f(i));
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: img.clone(), cue_start: Some(0.0), cue_end: Some(0.75), duration: 0.75, ..Default::default() });
    m.insert(2, TrackSource { path: img, cue_start: Some(0.75), cue_end: None, duration: 1.25, ..Default::default() });
    let cap = Arc::new(Mutex::new(Vec::new()));
    let cfg = NullConfig { speed: 2.0, capture: Some(cap.clone()), ..Default::default() };
    let ev: Arc<Mutex<Vec<PlayerEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev2 = ev.clone();
    let p = Player::new(
        Arc::new(Lib(m)),
        Arc::new(move |e| ev2.lock().push(e)),
        PlayerOptions { backend: OutputBackend::Null(cfg), ..Default::default() },
    );
    p.set_volume(1.0);
    p.play_context(ctx(&[1, 2], 0));
    let r = Rig { p, ev };
    r.wait_stopped();
    assert_eq!(r.started(), vec![1, 2]);
    let left: Vec<f32> = cap.lock().iter().step_by(2).copied().collect();
    let first = left.iter().position(|v| *v != 0.0).unwrap();
    let last = left.iter().rposition(|v| *v != 0.0).unwrap();
    assert_eq!(last + 1 - first, n);
    for i in 100..n {
        let want = (f(i) * 32767.0).round() / 32768.0;
        assert_eq!(left[first + i], want, "sample {i}");
    }
}

#[test]
fn seek_and_volume_state() {
    let r = rig("seek", &[(1, 5.0)], NullConfig { speed: 1.0, ..Default::default() });
    r.p.play_context(ctx(&[1], 0));
    r.wait("audible", |r| r.started() == vec![1]);
    r.p.seek(2.5);
    r.p.sync();
    std::thread::sleep(Duration::from_millis(200));
    let pos = r.p.position();
    assert!((2.5..3.2).contains(&pos), "{pos}");
    r.p.set_volume(0.3);
    r.p.set_muted(true);
    r.p.sync();
    let s = r.p.state();
    assert!((s.volume - 0.3).abs() < 1e-6 && s.muted);
    r.p.pause();
    r.p.sync();
    let a = r.p.position();
    std::thread::sleep(Duration::from_millis(150));
    let b = r.p.position();
    assert!((a - b).abs() < 0.02, "position must not move while paused: {a} → {b}");
    r.p.stop();
    r.p.sync();
    let s = r.p.state();
    assert_eq!(s.status, S::Stopped);
    assert!(s.output.is_none());
}

fn player_with(m: HashMap<TrackId, TrackSource>, cfg: NullConfig, audio: AudioSettings) -> Rig {
    let ev: Arc<Mutex<Vec<PlayerEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev2 = ev.clone();
    let p = Player::new(
        Arc::new(Lib(m)),
        Arc::new(move |e| ev2.lock().push(e)),
        PlayerOptions { backend: OutputBackend::Null(cfg), audio, ..Default::default() },
    );
    Rig { p, ev }
}

/// Exclusive mode: a track at another rate reopens the output at that rate (no resampling).
#[test]
fn exclusive_reopens_on_rate_change() {
    let dir = temp_dir("exclrate");
    // 2 s tracks at 4× speed: each is audible for half a second of real time — long enough to
    // look at the output while it plays, also on a busy machine.
    let a = write_test_wav(&dir, "a.wav", 8000, 2, 16000, |_, _| 0.2);
    let b = write_test_wav(&dir, "b.wav", 16000, 2, 32000, |_, _| 0.3);
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: 2.0, ..Default::default() });
    m.insert(2, TrackSource { path: b, duration: 2.0, ..Default::default() });
    let audio = AudioSettings { mode: OutputMode::Exclusive, ..Default::default() };
    let r = player_with(m, NullConfig { speed: 4.0, ..Default::default() }, audio);
    r.p.set_volume(1.0);
    r.p.play_context(ctx(&[1, 2], 0));
    r.wait("track 1 on an 8 kHz bit-perfect output", |r| {
        r.started() == vec![1] && r.p.state().output.is_some_and(|o| o.sample_rate == 8000 && o.bit_perfect)
    });
    r.wait("track 2 on a 16 kHz output", |r| r.started() == vec![1, 2] && r.p.state().output.is_some_and(|o| o.sample_rate == 16000));
    r.wait_stopped();
    assert_eq!(r.started(), vec![1, 2]);
    // Volume < 1 → not bit-perfect any more.
    r.p.play_context(ctx(&[1], 0));
    r.p.set_volume(0.5);
    r.wait("not bit-perfect below full volume", |r| r.started() == vec![1, 2, 1] && r.p.state().output.is_some_and(|o| !o.bit_perfect));
}

/// Shared mode with a fixed device rate: both tracks resampled, gapless, exact total length.
#[test]
fn shared_resampling_gapless_length() {
    let dir = temp_dir("resamp");
    let a = write_test_wav(&dir, "a.wav", 8000, 1, 4000, |i, _| (i as f32 * 0.05).sin() * 0.3);
    let b = write_test_wav(&dir, "b.wav", 8000, 1, 4000, |i, _| ((i + 4000) as f32 * 0.05).sin() * 0.3);
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: 0.5, ..Default::default() });
    m.insert(2, TrackSource { path: b, duration: 0.5, ..Default::default() });
    let cap = Arc::new(Mutex::new(Vec::new()));
    let cfg = NullConfig { speed: 2.0, rate: Some(48000), capture: Some(cap.clone()), ..Default::default() };
    let r = player_with(m, cfg, AudioSettings::default());
    r.p.set_volume(1.0);
    r.p.play_context(ctx(&[1, 2], 0));
    r.wait_stopped();
    assert_eq!(r.started(), vec![1, 2]);
    let left: Vec<f32> = cap.lock().iter().step_by(2).copied().collect();
    let first = left.iter().position(|v| v.abs() > 1e-4).unwrap();
    let last = left.iter().rposition(|v| v.abs() > 1e-4).unwrap();
    let len = (last - first) as i64;
    assert!((len - 48000).abs() < 120, "resampled length {len}");
    // No discontinuity around the splice (sine slope at 48k is tiny).
    let mid = first + 24000;
    for i in mid - 200..mid + 200 {
        assert!((left[i + 1] - left[i]).abs() < 0.02, "jump at {i}");
    }
}

/// Crossfade between tracks of different albums shortens the total by the fade length.
#[test]
fn crossfade_overlaps_tracks() {
    let dir = temp_dir("xfade");
    let a = write_test_wav(&dir, "a.wav", 8000, 1, 8000, |_, _| 0.3);
    let b = write_test_wav(&dir, "b.wav", 8000, 1, 8000, |_, _| 0.3);
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: 1.0, album_id: Some(1), ..Default::default() });
    m.insert(2, TrackSource { path: b, duration: 1.0, album_id: Some(2), ..Default::default() });
    let cap = Arc::new(Mutex::new(Vec::new()));
    let cfg = NullConfig { speed: 2.0, rate: None, capture: Some(cap.clone()), ..Default::default() };
    let audio = AudioSettings { crossfade_ms: 250, ..Default::default() };
    let r = player_with(m, cfg, audio);
    r.p.set_volume(1.0);
    r.p.play_context(ctx(&[1, 2], 0));
    r.wait_stopped();
    assert_eq!(r.started(), vec![1, 2]);
    let left: Vec<f32> = cap.lock().iter().step_by(2).copied().collect();
    let first = left.iter().position(|v| v.abs() > 1e-4).unwrap();
    let last = left.iter().rposition(|v| v.abs() > 1e-4).unwrap();
    let len = (last + 1 - first) as i64;
    assert!((len - 14000).abs() < 50, "crossfaded length {len}");
    // Equal-power: mid-fade level ≈ 0.3·(cos45°+sin45°) ≈ 0.42.
    let v = left[first + 7000];
    assert!((v - 0.424).abs() < 0.02, "{v}");
}

fn viz_frame_count(r: &Rig) -> usize {
    r.ev.lock().iter().map(|e| match e {
        PlayerEvent::Viz(batch) => batch.len(),
        _ => 0,
    }).sum()
}

#[test]
fn viz_frames_flow_when_enabled() {
    // No fixed sleeps as deadlines (this test used to flake under machine load): a track long
    // enough that it cannot end meanwhile, and every expectation is waited for.
    let dir = temp_dir("viz");
    let a = write_test_wav(&dir, "a.wav", 8000, 2, 8000 * 60, |i, _| (i as f32 * 0.3).sin() * 0.5);
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: 60.0, ..Default::default() });
    let r = player_with(m, NullConfig { speed: 1.0, ..Default::default() }, AudioSettings::default());
    r.p.set_volume(1.0);
    r.p.play_context(ctx(&[1], 0));
    r.wait("audible", |r| r.p.state().position > 0.2);
    assert_eq!(viz_frame_count(&r), 0, "no viz while disabled");
    r.p.set_viz_enabled(true);
    r.wait("viz frames", |r| viz_frame_count(r) >= 10);
    // … and they show the signal (the first frames may still be the analyzer warming up)
    r.wait("a pair of timed frames with the signal's level", |r| {
        r.ev.lock().iter().rev().take(5).any(|e| {
            let PlayerEvent::Viz(batch) = e else { return false };
            matches!(batch.as_slice(), [a, b]
                if a.heard_at_ms < b.heard_at_ms && b.bands.len() == 36 && b.peak_l > 0.5 && b.rms_r > 0.3)
        })
    });
    r.p.set_viz_enabled(false);
    r.p.sync();
    // Stops: a frame that was in flight may still arrive, then nothing for a quarter of a second.
    let t0 = Instant::now();
    loop {
        let n1 = viz_frame_count(&r);
        std::thread::sleep(Duration::from_millis(250));
        if viz_frame_count(&r) == n1 {
            break;
        }
        assert!(t0.elapsed() < Duration::from_secs(10), "viz keeps flowing after it was disabled");
    }
    r.p.stop();
}

/// Paused, the renderer keeps writing silence (and feeding it to the viz ring): the stream must
/// still go quiet after its decay frames — and come back with the sound.
#[test]
fn viz_goes_quiet_while_paused() {
    let dir = temp_dir("viz-pause");
    let a = write_test_wav(&dir, "a.wav", 8000, 2, 8000 * 60, |i, _| (i as f32 * 0.3).sin() * 0.5);
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: 60.0, ..Default::default() });
    let r = player_with(m, NullConfig { speed: 1.0, ..Default::default() }, AudioSettings::default());
    r.p.set_volume(1.0);
    r.p.set_viz_enabled(true);
    r.p.play_context(ctx(&[1], 0));
    r.wait("viz frames while playing", |r| viz_frame_count(r) >= 10);
    r.p.pause();
    r.wait("paused", |r| r.p.state().status == S::Paused);
    // the decay frames (≤ IDLE_TICKS + one in flight), then nothing for half a second
    let t0 = Instant::now();
    loop {
        let n1 = viz_frame_count(&r);
        std::thread::sleep(Duration::from_millis(500));
        if viz_frame_count(&r) == n1 {
            break;
        }
        assert!(t0.elapsed() < Duration::from_secs(10), "viz keeps flowing while paused");
    }
    let quiet = viz_frame_count(&r);
    r.p.play();
    r.wait("viz frames again after play", |r| viz_frame_count(r) >= quiet + 10);
    r.p.stop();
}

fn win_peak(v: &[f32], a: usize, b: usize) -> f32 {
    v[a..b].iter().fold(0f32, |m, x| m.max(x.abs()))
}

/// Per-track auto-EQ switches exactly at the (gapless) boundary; its boost is pre-attenuated.
#[test]
fn auto_eq_switches_at_gapless_boundary() {
    let dir = temp_dir("autoeq");
    const SR: u32 = 16000;
    let n = 8000; // 0.5 s per track
    let sine = |i: usize| (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / SR as f32).sin() * 0.4;
    let a = write_test_wav(&dir, "a.wav", SR, 1, n, move |i, _| sine(i));
    let b = write_test_wav(&dir, "b.wav", SR, 1, n, move |i, _| sine(i + n));
    let c = write_test_wav(&dir, "c.wav", SR, 1, n, move |i, _| sine(i + 2 * n));
    let band = |db: f32| {
        let mut e = AutoEq::default();
        e.bands_db[5] = db; // 1 kHz
        Some(e)
    };
    let dur = n as f64 / SR as f64;
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: dur, album_id: Some(1), ..Default::default() });
    m.insert(2, TrackSource { path: b, duration: dur, album_id: Some(1), auto_eq: band(-6.0), ..Default::default() });
    m.insert(3, TrackSource { path: c, duration: dur, album_id: Some(1), auto_eq: band(6.0), ..Default::default() });
    let cap = Arc::new(Mutex::new(Vec::new()));
    let cfg = NullConfig { speed: 2.0, capture: Some(cap.clone()), ..Default::default() };
    let r = player_with(m, cfg, AudioSettings { replay_gain: riff_core::ReplayGainMode::Off, ..Default::default() });
    r.p.set_volume(1.0);
    r.p.play_context(ctx(&[1, 2, 3], 0));
    r.wait_stopped();
    assert_eq!(r.started(), vec![1, 2, 3]);
    let left: Vec<f32> = cap.lock().iter().step_by(2).copied().collect();
    let first = left.iter().position(|v| v.abs() > 1e-4).unwrap();
    let (b1, b2) = (first + n, first + 2 * n);
    // Track 1: untouched, right up to the boundary frame.
    let p = win_peak(&left, b1 - 800, b1);
    assert!((p - 0.4).abs() < 0.005, "before boundary {p}");
    // Track 2: −6 dB at 1 kHz once the 10 ms ramp + filter settled.
    let p = win_peak(&left, b1 + 1200, b2 - 50);
    assert!((p - 0.2).abs() < 0.01, "after boundary {p}");
    // Nothing changed before the boundary: the switch starts on the boundary itself.
    assert!((win_peak(&left, b1 - 40, b1) - 0.4).abs() < 0.005);
    // Track 3: +6 dB band − 6 dB automatic headroom = unity at 1 kHz, no clipping/limiting.
    let p = win_peak(&left, b2 + 1200, first + 3 * n - 50);
    assert!((p - 0.4).abs() < 0.01, "boost + headroom {p}");
}

/// Headphone EQ applies to the playing track (smoothly) and `None` bypasses it again (A/B).
#[test]
fn headphone_eq_applies_live_and_bypasses() {
    use riff_core::{PeqFilter, PeqKind};
    let dir = temp_dir("hpeq");
    const SR: u32 = 16000;
    let n = SR as usize * 3;
    let a = write_test_wav(&dir, "a.wav", SR, 1, n, |i, _| (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / SR as f32).sin() * 0.4);
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: 3.0, ..Default::default() });
    let cap = Arc::new(Mutex::new(Vec::new()));
    let cfg = NullConfig { speed: 1.0, capture: Some(cap.clone()), ..Default::default() };
    let r = player_with(m, cfg, AudioSettings { replay_gain: riff_core::ReplayGainMode::Off, ..Default::default() });
    r.p.set_volume(1.0);
    r.p.play_context(ctx(&[1], 0));
    r.wait("audible", |r| r.p.state().position > 0.3);
    let eq = ParametricEq { preamp_db: 0.0, filters: vec![PeqFilter { kind: PeqKind::Peaking, freq_hz: 1000.0, q: 1.41, gain_db: -6.0 }] };
    r.p.set_headphone_eq(Some(eq.clone()));
    r.wait("hp on", |r| r.p.state().position > 1.2);
    r.p.set_headphone_strength(0.5, 1.0);
    r.wait("half", |r| r.p.state().position > 2.0);
    r.p.set_headphone_eq(None);
    r.wait_stopped();
    let left: Vec<f32> = cap.lock().iter().step_by(2).copied().collect();
    let first = left.iter().position(|v| v.abs() > 1e-4).unwrap();
    let v: Vec<f32> = left[first..].to_vec();
    let at = |sec: f64| win_peak(&v, (sec * SR as f64) as usize, (sec * SR as f64) as usize + 400);
    assert!((at(0.15) - 0.4).abs() < 0.005, "{}", at(0.15));
    assert!((at(1.0) - 0.2).abs() < 0.01, "−6 dB {}", at(1.0));
    assert!((at(1.8) - 0.283).abs() < 0.01, "−3 dB at half strength {}", at(1.8));
    assert!((at(2.8) - 0.4).abs() < 0.005, "bypassed {}", at(2.8));
    // Click-free: no sample step larger than the sine's own slope allows.
    let max_step = v[..(2.9 * SR as f64) as usize].windows(2).map(|w| (w[0] - w[1]).abs()).fold(0f32, f32::max);
    assert!(max_step < 0.2, "step {max_step}");
}

// ---------------------------------------------------------------------------------------------
// listening features: shuffle flavours, auto-continue (extend_context), live re-resolve, crossfeed

/// Resolver whose sources can change while playing and that knows artists/albums (shuffle hints).
struct LiveLib {
    src: Arc<Mutex<HashMap<TrackId, TrackSource>>>,
    /// id → (artist, album, album_pos)
    hints: HashMap<TrackId, (u64, u64, u32)>,
}

impl TrackResolver for LiveLib {
    fn resolve(&self, id: TrackId) -> Option<TrackSource> {
        self.src.lock().get(&id).cloned()
    }
    fn shuffle_hints(&self, ids: &[TrackId]) -> Option<Vec<crate::ShuffleHint>> {
        if self.hints.is_empty() {
            return None;
        }
        Some(
            ids.iter()
                .map(|id| {
                    let (artist, album, album_pos) = self.hints.get(id).copied().unwrap_or_default();
                    crate::ShuffleHint { artist, album, album_pos, weight: 1.0 }
                })
                .collect(),
        )
    }
}

struct LiveRig {
    r: Rig,
    src: Arc<Mutex<HashMap<TrackId, TrackSource>>>,
}

fn live_rig(m: HashMap<TrackId, TrackSource>, hints: HashMap<TrackId, (u64, u64, u32)>, cfg: NullConfig, audio: AudioSettings) -> LiveRig {
    let src = Arc::new(Mutex::new(m));
    let ev: Arc<Mutex<Vec<PlayerEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev2 = ev.clone();
    let p = Player::new(
        Arc::new(LiveLib { src: src.clone(), hints }),
        Arc::new(move |e| {
            if !matches!(e, PlayerEvent::Viz(_)) {
                ev2.lock().push(e)
            }
        }),
        PlayerOptions { backend: OutputBackend::Null(cfg), audio, ..Default::default() },
    );
    LiveRig { r: Rig { p, ev }, src }
}

fn short_tracks(tag: &str, ids: &[TrackId], secs: f64) -> HashMap<TrackId, TrackSource> {
    let dir = temp_dir(tag);
    ids.iter().map(|&id| track(&dir, id, secs)).collect()
}

impl Rig {
    fn ending_tokens(&self) -> Vec<u64> {
        self.ev.lock().iter().filter_map(|e| if let PlayerEvent::ContextEnding { token } = e { Some(*token) } else { None }).collect()
    }
}

/// Smart shuffle: artists come from the resolver's hints; no artist plays twice in a row.
#[test]
fn smart_shuffle_spreads_artists() {
    let ids: Vec<TrackId> = (1..=9).collect();
    // library order: AAA BBB CCC
    let hints: HashMap<TrackId, (u64, u64, u32)> = ids.iter().map(|&i| (i, ((i as u64 - 1) / 3 + 1, i as u64, 0))).collect();
    let audio = AudioSettings { shuffle_mode: ShuffleMode::Smart, ..Default::default() };
    let l = live_rig(short_tracks("smartshuf", &ids, 0.15), hints.clone(), fast(), audio);
    l.r.p.set_shuffle(true);
    l.r.p.play_context(ctx(&ids, 4));
    l.r.wait_stopped();
    let got = l.r.started();
    assert_eq!(got[0], 5, "the chosen track starts");
    let mut sorted = got.clone();
    sorted.sort();
    assert_eq!(sorted, ids, "every track exactly once");
    let artists: Vec<u64> = got.iter().map(|t| hints[t].0).collect();
    assert!(artists.windows(2).all(|w| w[0] != w[1]), "artist repeated back-to-back: {artists:?}");
}

/// Album shuffle: albums stay whole and in album order; switching the mode while playing keeps
/// the current track and re-orders the rest.
#[test]
fn album_shuffle_plays_whole_albums() {
    let ids: Vec<TrackId> = (1..=8).collect();
    // 4 albums × 2 tracks, the context lists them interleaved: 1 3 5 7 2 4 6 8 (album = (id+1)/2)
    let hints: HashMap<TrackId, (u64, u64, u32)> = ids.iter().map(|&i| (i, ((i as u64).div_ceil(2), (i as u64).div_ceil(2), 2 - (i as u32 % 2)))).collect();
    let l = live_rig(short_tracks("albumshuf", &ids, 0.15), hints, fast(), AudioSettings::default());
    l.r.p.set_shuffle(true);
    l.r.p.play_context(ctx(&[1, 3, 5, 7, 2, 4, 6, 8], 2)); // starts at track 5 (album 3, first track)
    l.r.p.pause(); // (15 ms tracks: look at the state before they move on)
    l.r.p.set_audio_settings(AudioSettings { shuffle_mode: ShuffleMode::Albums, ..Default::default() });
    l.r.p.sync();
    assert_eq!(l.r.p.state().track_id, Some(5));
    l.r.p.play();
    l.r.wait_stopped();
    let got = l.r.started();
    assert_eq!(&got[..2], &[5, 6], "current album first, in album order");
    let mut sorted = got.clone();
    sorted.sort();
    assert_eq!(sorted, ids);
    for pair in got.chunks(2) {
        assert_eq!((pair[0] + 1) / 2, (pair[1] + 1) / 2, "album split: {got:?}");
        assert!(pair[0] < pair[1], "album order: {got:?}");
    }
}

/// Auto-continue: `ContextEnding` fires on the last track; `extend_context` appends and playback
/// continues without stopping. Off / stop-after-current / stale tokens do nothing.
#[test]
fn auto_continue_extends_the_context() {
    let ids: Vec<TrackId> = (1..=6).collect();
    let audio = AudioSettings { auto_continue: true, ..Default::default() };
    // 0.3 s of real time per track: wide windows for the commands sent "while track N plays"
    let cfg = NullConfig { speed: 2.0, ..Default::default() };
    let l = live_rig(short_tracks("autocont", &ids, 0.6), HashMap::new(), cfg, audio.clone());
    let r = &l.r;
    r.p.play_context(ctx(&[1, 2], 0));
    r.wait("track 2", |r| r.started().contains(&2));
    r.wait("ending event", |r| !r.ending_tokens().is_empty());
    let tokens = r.ending_tokens();
    assert_eq!(tokens.len(), 1, "once per last track");
    r.p.extend_context(tokens[0] + 77, vec![6], None); // stale token: ignored
    r.p.extend_context(tokens[0], vec![2, 3, 4, 3], Some("Test → радио".into()));
    r.p.sync();
    let s = r.p.state();
    let c = s.context.as_ref().unwrap();
    assert_eq!(c.track_ids, vec![1, 2, 3, 4], "new ids appended once");
    assert_eq!(c.source_name, "Test → радио");
    assert_eq!(c.source_id, "pl");
    // … and again at the new end; this time stop-after-current is set: no event, playback stops.
    r.wait("track 4", |r| r.started().contains(&4));
    r.wait("second ending event", |r| r.ending_tokens().len() == 2);
    r.p.extend_context(tokens[0], vec![5], None);
    r.p.set_stop_after_current(true);
    r.wait_stopped();
    assert_eq!(r.started(), vec![1, 2, 3, 4], "stop-after-current wins over auto-continue");
    assert_eq!(r.ending_tokens().len(), 2);
    assert_eq!(r.p.state().context.unwrap().track_ids, vec![1, 2, 3, 4, 5]);
    // Continue: 5 plays, the context ends for good (no answer) → stopped; a late answer resumes.
    r.p.next();
    r.wait("third ending event", |r| r.ending_tokens().len() == 3);
    r.wait("ran out", |r| r.p.state().status == S::Stopped && r.started().contains(&5));
    r.p.extend_context(tokens[0], vec![6], None);
    r.wait("resumed with 6", |r| r.started().contains(&6));
    r.wait("stopped again", |r| r.p.state().status == S::Stopped);
    assert_eq!(r.started(), vec![1, 2, 3, 4, 5, 6]);
    // A new context has a new token; with the setting off nothing fires.
    let before = r.ending_tokens().len();
    r.p.set_audio_settings(AudioSettings { auto_continue: false, ..audio.clone() });
    r.p.play_context(ctx(&[1], 0));
    r.wait("stopped", |r| r.p.state().status == S::Stopped && r.started().len() == 7);
    assert_eq!(r.ending_tokens().len(), before);
    // Turning it on while the last track plays asks right away, with the new context's token.
    r.p.play_context(ctx(&[2], 0));
    r.p.set_audio_settings(audio);
    r.wait("event after enabling", |r| r.ending_tokens().len() == before + 1);
    assert!(r.ending_tokens()[before] > tokens[0]);
    // Repeat-all never runs out.
    r.p.set_repeat(RepeatMode::All);
    r.p.play_context(ctx(&[1, 2], 0));
    r.wait("wrapped", |r| r.started().len() >= 11);
    assert_eq!(r.ending_tokens().len(), before + 1);
    r.p.stop();
}

/// `refresh_current_source`: a changed ReplayGain / auto-EQ of the *playing* track applies at
/// once (ramped), without waiting for the next track.
#[test]
fn refresh_current_source_applies_new_gain_live() {
    let dir = temp_dir("refresh-src");
    const SR: u32 = 16000;
    let n = SR as usize * 3;
    let a = write_test_wav(&dir, "a.wav", SR, 1, n, |i, _| (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / SR as f32).sin() * 0.4);
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: 3.0, ..Default::default() }); // no RG data yet
    let cap = Arc::new(Mutex::new(Vec::new()));
    let cfg = NullConfig { speed: 1.0, capture: Some(cap.clone()), ..Default::default() };
    let audio = AudioSettings { replay_gain: riff_core::ReplayGainMode::Track, ..Default::default() };
    let l = live_rig(m, HashMap::new(), cfg, audio);
    let r = &l.r;
    r.p.set_volume(1.0);
    r.p.play_context(ctx(&[1], 0));
    r.wait("audible", |r| r.p.state().position > 0.5);
    // Background analysis measured the track: −6.02 dB.
    l.src.lock().get_mut(&1).unwrap().rg_track_gain = Some(-6.0206);
    r.p.refresh_current_source();
    r.wait("gain applied", |r| r.p.state().position > 1.5);
    // The user sets an album override: −6 dB at 1 kHz on top.
    let mut bands = [0f32; 10];
    bands[5] = -6.0206;
    l.src.lock().get_mut(&1).unwrap().auto_eq = Some(AutoEq { bands_db: bands, preamp_db: 0.0, fixed: false });
    r.p.refresh_current_source();
    r.p.refresh_current_source(); // unchanged → no-op
    r.wait_stopped();
    let left: Vec<f32> = cap.lock().iter().step_by(2).copied().collect();
    let first = left.iter().position(|v| v.abs() > 1e-4).unwrap();
    let v: Vec<f32> = left[first..].to_vec();
    let at = |sec: f64| win_peak(&v, (sec * SR as f64) as usize, (sec * SR as f64) as usize + 400);
    assert!((at(0.2) - 0.4).abs() < 0.005, "before {}", at(0.2));
    assert!((at(1.2) - 0.2).abs() < 0.005, "ReplayGain applied to the playing track {}", at(1.2));
    assert!((at(2.6) - 0.1).abs() < 0.01, "auto-EQ applied on top {}", at(2.6));
    let max_step = v.windows(2).map(|w| (w[0] - w[1]).abs()).fold(0f32, f32::max);
    assert!(max_step < 0.2, "click: step {max_step}");
    assert_eq!(r.started(), vec![1], "no restart, no recount");
}

/// Crossfeed: off by default (bit-perfect stays), on → leak into the other channel, bit-perfect
/// off; switching is click-free and the mono sum never changes.
#[test]
fn crossfeed_applies_live_and_clears_bit_perfect() {
    let dir = temp_dir("crossfeed");
    const SR: u32 = 16000;
    let n = SR as usize * 3;
    // hard-panned left: 200 Hz
    let a = write_test_wav(&dir, "a.wav", SR, 2, n, |i, c| if c == 0 { (2.0 * std::f32::consts::PI * 200.0 * i as f32 / SR as f32).sin() * 0.4 } else { 0.0 });
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: 3.0, ..Default::default() });
    let cap = Arc::new(Mutex::new(Vec::new()));
    let cfg = NullConfig { speed: 1.0, capture: Some(cap.clone()), ..Default::default() };
    let audio = AudioSettings { mode: OutputMode::Exclusive, replay_gain: riff_core::ReplayGainMode::Off, ..Default::default() };
    let r = player_with(m, cfg, audio);
    r.p.set_volume(1.0);
    r.p.play_context(ctx(&[1], 0));
    r.wait("audible", |r| r.p.state().position > 0.5);
    assert!(r.p.state().output.unwrap().bit_perfect);
    r.p.set_crossfeed(CrossfeedLevel::Strong);
    r.p.sync();
    assert!(!r.p.state().output.unwrap().bit_perfect, "crossfeed is DSP");
    r.wait("on", |r| r.p.state().position > 1.5);
    r.p.set_crossfeed(CrossfeedLevel::Light);
    r.wait("light", |r| r.p.state().position > 2.2);
    r.p.set_crossfeed(CrossfeedLevel::Off);
    r.p.sync();
    assert!(r.p.state().output.unwrap().bit_perfect);
    r.wait_stopped();
    let all = cap.lock().clone();
    let first = all.as_chunks::<2>().0.iter().position(|f| f[0].abs() > 1e-4).unwrap();
    let (l, rt): (Vec<f32>, Vec<f32>) = all[first * 2..].as_chunks::<2>().0.iter().map(|f| (f[0], f[1])).unzip();
    let at = |v: &[f32], sec: f64| win_peak(v, (sec * SR as f64) as usize, (sec * SR as f64) as usize + 400);
    assert!(at(&rt, 0.2) < 1e-6, "off: right channel silent");
    // strong: g = 0.373, |LP(200 Hz)| ≈ 0.96 → ≈ 0.143; light: g = 0.251 → ≈ 0.096 (fc 650)
    assert!((at(&rt, 1.2) - 0.143).abs() < 0.01, "strong leak {}", at(&rt, 1.2));
    assert!((at(&rt, 2.0) - 0.096).abs() < 0.01, "light leak {}", at(&rt, 2.0));
    assert!(at(&rt, 2.8) < 1e-6, "off again");
    assert!(at(&l, 1.2) < 0.4 && at(&l, 1.2) > 0.24, "direct channel gives up what it feeds {}", at(&l, 1.2));
    // L + R keeps the original level the whole time (also during the ramps); no clicks.
    let sum: Vec<f32> = l.iter().zip(&rt).map(|(a, b)| a + b).collect();
    for k in 2..58 {
        let p = at(&sum, k as f64 * 0.05);
        assert!((p - 0.4).abs() < 1e-3, "mono sum changed at {:.2} s: {p}", k as f64 * 0.05);
    }
    let max_step = rt.windows(2).map(|w| (w[0] - w[1]).abs()).fold(0f32, f32::max);
    assert!(max_step < 0.02, "click in the fed channel: {max_step}");
}

// ---------------------------------------------------------------------------------------------
// slow sources: decoder opens never run on the producer / engine threads

/// Test decoder scheme `slowtest:<ms>:<path>`: sleeps `<ms>` in open (a cold HDD, a network
/// source, an ffmpeg spawn), then decodes `<path>`.
fn slow_path(ms: u64, p: &Path) -> PathBuf {
    crate::decode::register_decoder_scheme(
        "slowtest:",
        Arc::new(|uri, start, end| {
            let (ms, path) = uri.strip_prefix("slowtest:").and_then(|r| r.split_once(':')).expect("slowtest:<ms>:<path>");
            std::thread::sleep(Duration::from_millis(ms.parse().expect("ms")));
            crate::decode::open_decoder(Path::new(path), start, end)
        }),
    );
    PathBuf::from(format!("slowtest:{ms}:{}", p.display()))
}

/// The next track takes 2 s to open while the current one plays: the current track must not
/// starve (no underrun) and the splice stays sample-exact.
#[test]
fn slow_next_open_does_not_starve_the_current_track() {
    let dir = temp_dir("slow-next");
    let n1 = RATE as usize * 7 / 2 + 1; // 3.5 s — longer than the open, shorter than the pre-open lead
    let n2 = 2999;
    let f = |i: usize| ((i % 400) as f32 / 400.0) * 0.5 + 0.1;
    let a = write_test_wav(&dir, "a.wav", RATE, 1, n1, move |i, _| f(i));
    let b = write_test_wav(&dir, "b.wav", RATE, 1, n2, move |i, _| f(i + n1));
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: n1 as f64 / RATE as f64, ..Default::default() });
    m.insert(2, TrackSource { path: slow_path(2000, &b), duration: n2 as f64 / RATE as f64, ..Default::default() });
    let cap = Arc::new(Mutex::new(Vec::new()));
    let cfg = NullConfig { speed: 1.0, capture: Some(cap.clone()), ..Default::default() };
    let r = player_with(m, cfg, AudioSettings::default());
    r.p.set_volume(1.0);
    r.p.play_context(ctx(&[1], 0));
    // Announced mid-stream (the ring is full of track 1): the open starts right away because the
    // track ends in < 15 s — exactly what happens 15 s before the end of every longer track.
    r.wait("track 1 audible", |r| r.p.state().position > 0.5);
    r.p.enqueue(vec![2]);
    r.wait_stopped();
    assert_eq!(r.started(), vec![1, 2]);
    let (events, frames) = r.p.underruns();
    eprintln!("slow next open (2 s): {events} underrun event(s), {frames} frames = {:.0} ms of silence", frames as f64 * 1000.0 / RATE as f64);
    assert_eq!((events, frames), (0, 0), "the current track starved while the next one was opening");
    let left: Vec<f32> = cap.lock().iter().step_by(2).copied().collect();
    let first = left.iter().position(|v| *v != 0.0).expect("audio");
    let fade = (RATE / 200) as usize + 2;
    for i in fade..n1 + n2 {
        let want = (f(i) * 32767.0).round() / 32768.0;
        assert_eq!(left[first + i], want, "sample {i} (boundary at {n1})");
    }
    assert_eq!(left[first + n1 + n2], 0.0, "silence after the end");
}

/// How long until `f` holds (polled every millisecond) — "the transport answers at once".
fn latency(r: &Rig, what: &str, f: impl Fn(&Rig) -> bool) -> Duration {
    let t0 = Instant::now();
    while !f(r) {
        assert!(t0.elapsed() < Duration::from_secs(5), "{what}: no reaction; state={:?}", r.p.state());
        std::thread::sleep(Duration::from_millis(1));
    }
    t0.elapsed()
}

/// A user-initiated start of a slow source (2 s open): the state shows it as loading at once and
/// every transport command is answered immediately; a newer command supersedes the pending open.
#[test]
fn slow_open_keeps_the_transport_responsive() {
    let dir = temp_dir("slow-start");
    let mut m = HashMap::new();
    let (_, plain2) = track(&dir, 2, 4.0);
    let (_, fast3) = track(&dir, 3, 1.0);
    m.insert(2, TrackSource { path: slow_path(2000, &plain2.path), duration: 4.0, ..Default::default() });
    m.insert(3, fast3);
    let r = player_with(m, NullConfig { speed: 1.0, ..Default::default() }, AudioSettings::default());
    // The property: nothing waits for the 2 s open. Under machine load (the suite runs in parallel,
    // next to other builds) threads are scheduled late, so "at once" is anything clearly shorter
    // than that open — 1.2 s, where the old code blocked for the whole 2 s.
    let quick = Duration::from_millis(1200);
    let t0 = Instant::now();
    r.p.play_context(ctx(&[2, 3], 0));
    let d = latency(&r, "loading state", |r| {
        let s = r.p.state();
        s.track_id == Some(2) && s.status == S::Playing && s.loading
    });
    assert!(d < quick, "state after {d:?}");
    assert!(r.p.is_responsive(quick), "engine thread blocked by the open");
    // volume, seek, pause while it loads
    r.p.set_volume(0.3);
    let d = latency(&r, "volume", |r| (r.p.state().volume - 0.3).abs() < 1e-6);
    assert!(d < quick, "volume after {d:?}");
    r.p.seek(0.4);
    let d = latency(&r, "seek while loading", |r| (r.p.state().position - 0.4).abs() < 1e-9);
    assert!(d < quick, "seek after {d:?}");
    assert!(r.p.state().loading, "still loading: the seek only moved the start position");
    r.p.pause();
    let d = latency(&r, "pause while loading", |r| r.p.state().status == S::Paused && !r.p.state().loading);
    assert!(d < quick, "pause after {d:?}");
    assert_eq!(r.p.state().track_id, Some(2), "paused on the track that was loading");
    assert!((r.p.state().position - 0.4).abs() < 1e-9);
    // play → loads again; `next` while it loads → the fast track plays at once
    r.p.play();
    latency(&r, "loading again", |r| r.p.state().loading && r.p.state().status == S::Playing);
    r.p.next();
    let d = latency(&r, "next while loading", |r| r.started() == vec![3]);
    assert!(d < quick, "track 3 audible after {d:?} — it waited for the slow open");
    assert!(t0.elapsed() < Duration::from_millis(3900), "the whole sequence must not have waited for the 2 s open twice: {:?}", t0.elapsed());
    // Both slow opens finish in the background; their results must be dropped.
    r.wait("track 3 done", |r| r.p.state().status == S::Stopped);
    std::thread::sleep(Duration::from_millis(2300));
    let s = r.p.state();
    assert_eq!((s.status, s.track_id, s.loading), (S::Stopped, Some(3), false), "a stale open result changed the state");
    assert_eq!(r.started(), vec![3]);
    assert_eq!(r.errors(), 0, "{:?}", r.error_list());
    // And left alone, the slow track does start — at the position sought while it was loading.
    r.p.play_context(ctx(&[2], 0));
    r.p.seek(0.5);
    r.wait("slow track audible", |r| r.started() == vec![3, 2]);
    let s = r.p.state();
    assert!(!s.loading && s.status == S::Playing);
    assert!(s.position >= 0.5 && s.position < 2.0, "{}", s.position);
    r.p.stop();
}

/// An open that never finishes in time is an error: reported (kind `Network` for a remote
/// source, with track id and path as fields), the track is skipped — and a second remote failure
/// in a row stops the skipping instead of running through the queue.
#[test]
fn open_timeout_reports_skips_and_then_stays_put() {
    let dir = temp_dir("open-timeout");
    let mut m = HashMap::new();
    let (_, t1) = track(&dir, 1, 0.4);
    let (_, t2) = track(&dir, 2, 0.4);
    let (_, t3) = track(&dir, 3, 0.4);
    let slow = slow_path(1500, &t1.path);
    m.insert(1, TrackSource { path: slow.clone(), duration: 0.4, ..Default::default() });
    m.insert(2, TrackSource { path: slow_path(1500, &t2.path), duration: 0.4, ..Default::default() });
    m.insert(3, t3);
    let r = player_with(m, fast(), AudioSettings::default());
    r.p.tune(Some(Duration::from_millis(250)), None, None);
    // one slow track, then a good one: error + skip
    let t0 = Instant::now();
    r.p.play_context(ctx(&[1, 3], 0));
    r.wait("track 3 after the timeout", |r| r.started() == vec![3]);
    assert!(t0.elapsed() < Duration::from_millis(1400), "skipped only when the slow open finished: {:?}", t0.elapsed());
    let errs = r.error_list();
    assert_eq!(errs.len(), 1, "{errs:?}");
    let e = &errs[0];
    assert_eq!(e.kind, riff_core::PlayerErrorKind::Network);
    assert_eq!(e.track_id, Some(1));
    assert_eq!(e.path.as_deref(), Some(slow.to_str().unwrap()));
    assert!(e.message.starts_with("Couldn't open") && !e.message.contains("slowtest") && !e.message.contains(".wav"), "{}", e.message);
    assert!(e.detail.contains("did not open within"), "{}", e.detail);
    r.wait_stopped();
    let s = r.p.state();
    assert_eq!(s.last_error.as_deref(), Some(e.message.as_str()));
    assert_eq!(s.last_error_kind, Some(riff_core::PlayerErrorKind::Network));
    assert_eq!(s.last_error_track_id, Some(1));
    assert_eq!(s.last_error_path, e.path);
    // two unreachable remote tracks in a row: stay on the second one, paused — track 3 is not burnt
    r.p.play_context(ctx(&[1, 2, 3], 0));
    r.wait("parked on the second dead track", |r| {
        let s = r.p.state();
        s.status == S::Paused && s.track_id == Some(2) && !s.loading
    });
    assert_eq!(r.p.state().last_error, Some("Couldn't open: the source is not responding".into()), "errors cleared by the new play, set by the timeouts");
    assert_eq!(r.error_list().len(), 3);
    std::thread::sleep(Duration::from_millis(1700)); // the late results arrive: dropped
    assert_eq!(r.started(), vec![3], "nothing else started");
    assert_eq!(r.p.state().track_id, Some(2));
    assert!(r.p.state().output.is_none(), "parked without holding the device");
}

/// The *next* track's open times out while the current one plays: reported, the track after it
/// is announced instead; the current track never starves.
#[test]
fn next_open_timeout_skips_to_the_following_track() {
    let dir = temp_dir("next-timeout");
    let mut m = HashMap::new();
    let (_, t1) = track(&dir, 1, 1.5);
    let (_, t2) = track(&dir, 2, 0.3);
    let (_, t3) = track(&dir, 3, 0.3);
    m.insert(1, t1);
    m.insert(2, TrackSource { path: slow_path(2500, &t2.path), duration: 0.3, ..Default::default() });
    m.insert(3, t3);
    let r = player_with(m, NullConfig { speed: 1.0, ..Default::default() }, AudioSettings::default());
    r.p.tune(None, None, Some(Duration::from_millis(300)));
    r.p.play_context(ctx(&[1, 2, 3], 0));
    r.wait_stopped();
    assert_eq!(r.started(), vec![1, 3]);
    let errs = r.error_list();
    assert_eq!(errs.len(), 1, "{errs:?}");
    assert_eq!((errs[0].kind, errs[0].track_id), (riff_core::PlayerErrorKind::Network, Some(2)));
    assert_eq!(r.p.underruns(), (0, 0), "track 1 → 3 must still be gapless");
}

// ---------------------------------------------------------------------------------------------
// structured errors

#[test]
fn errors_are_structured_and_carry_no_path_in_the_message() {
    let dir = temp_dir("err-kinds");
    let junk = dir.join("junk.mp3");
    std::fs::write(&junk, vec![0x55u8; 3000]).unwrap();
    let missing = dir.join("gone.flac");
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: missing.clone(), duration: 1.0, ..Default::default() });
    m.insert(2, TrackSource { path: junk.clone(), duration: 1.0, ..Default::default() });
    m.insert(3, track(&dir, 3, 0.2).1);
    let r = player_with(m, fast(), AudioSettings::default());
    r.p.play_context(ctx(&[4, 1, 2, 3], 0)); // 4 is not in the library at all
    r.wait_stopped();
    assert_eq!(r.started(), vec![3]);
    let errs = r.error_list();
    use riff_core::PlayerErrorKind as K;
    let of = |t: TrackId| errs.iter().find(|e| e.track_id == Some(t)).unwrap_or_else(|| panic!("no error for track {t}: {errs:?}"));
    let e = of(1);
    assert_eq!((e.kind, e.message.as_str()), (K::FileNotFound, "Couldn't open: file not found"));
    assert_eq!(e.path.as_deref(), missing.to_str());
    assert!(e.detail.contains("file not found"), "{}", e.detail);
    let e = of(2);
    assert_eq!(e.kind, K::Unsupported);
    assert_eq!(e.path.as_deref(), junk.to_str());
    let e = of(4);
    assert_eq!((e.kind, e.message.as_str(), e.path.as_deref()), (K::Other, "The track is not in the library", None));
    for e in &errs {
        assert!(!e.message.contains(dir.to_str().unwrap()) && !e.message.contains("junk") && !e.message.contains("gone"), "path in the message: {}", e.message);
        // the path appears once in the full text (fields), not twice
        if let Some(p) = &e.path {
            assert!(e.detail.matches(p.as_str()).count() <= 1, "{}", e.detail);
        }
    }
    // the last error is mirrored in the state; a new play clears all four fields
    let s = r.p.state();
    assert!(s.last_error.is_some() && s.last_error_kind.is_some());
    r.p.play_context(ctx(&[3], 0));
    r.p.sync();
    let s = r.p.state();
    assert_eq!((s.last_error, s.last_error_kind, s.last_error_track_id, s.last_error_path), (None, None, None, None));
}

// ---------------------------------------------------------------------------------------------
// misbehaving decoders: NaN, panics, stalls

/// What a hooked test decoder does once `at` frames were read since it was opened.
#[derive(Clone, Copy)]
enum Hook {
    /// Put a NaN and ±Inf into the stream.
    Poison,
    /// Panic inside `read`.
    Panic,
    /// Fail with a network-class io error (only while `STALL_ARMED`; disarms itself).
    Stall,
}

static STALL_ARMED: AtomicBool = AtomicBool::new(false);

struct Hooked {
    inner: Box<dyn crate::Decoder>,
    hook: Hook,
    at: u64,
    frames: u64,
    done: bool,
    /// The stream was cut at exactly `at` frames; the next read fails.
    stall_next: bool,
}

impl crate::Decoder for Hooked {
    fn info(&self) -> &SourceInfo {
        self.inner.info()
    }
    fn read(&mut self, out: &mut Vec<f32>) -> anyhow::Result<bool> {
        if self.stall_next {
            self.stall_next = false;
            return Err(anyhow::Error::new(std::io::Error::new(std::io::ErrorKind::TimedOut, "simulated network stall")).context("demux"));
        }
        let from = out.len();
        let more = self.inner.read(out)?;
        let ch = self.inner.info().channels;
        let before = self.frames;
        self.frames += ((out.len() - from) / ch) as u64;
        if !self.done && self.frames >= self.at && out.len() > from + 3 {
            match self.hook {
                Hook::Poison => {
                    self.done = true;
                    out[from] = f32::NAN;
                    out[from + 1] = f32::INFINITY;
                    out[from + 2] = f32::NEG_INFINITY;
                }
                Hook::Panic => panic!("simulated decoder panic"),
                Hook::Stall => {
                    if STALL_ARMED.swap(false, Ordering::AcqRel) {
                        // deliver exactly `at` frames (whatever the chunk size), then fail
                        self.done = true;
                        self.stall_next = true;
                        out.truncate(from + (self.at - before) as usize * ch);
                    }
                }
            }
        }
        Ok(more)
    }
    fn seek(&mut self, sec: f64) -> anyhow::Result<()> {
        self.inner.seek(sec)
    }
    fn set_end(&mut self, end_abs: Option<f64>) {
        self.inner.set_end(end_abs)
    }
    fn range_start(&self) -> f64 {
        self.inner.range_start()
    }
    fn remaining_frames(&self) -> Option<u64> {
        self.inner.remaining_frames()
    }
}

/// `<scheme><frames>:<path>` → the real decoder of `<path>` with `hook` armed at `<frames>`.
fn hooked_path(scheme: &'static str, hook: Hook, at: u64, p: &Path) -> PathBuf {
    crate::decode::register_decoder_scheme(
        scheme,
        Arc::new(move |uri, start, end| {
            let (at, path) = uri.strip_prefix(scheme).and_then(|r| r.split_once(':')).expect("<scheme><frames>:<path>");
            let inner = crate::decode::open_decoder(Path::new(path), start, end)?;
            Ok(Box::new(Hooked { inner, hook, at: at.parse().expect("frames"), frames: 0, done: false, stall_next: false }) as Box<dyn crate::Decoder>)
        }),
    );
    PathBuf::from(format!("{scheme}{at}:{}", p.display()))
}

/// NaN / Inf from a decoder never reach the output — not through the EQ (whose state they would
/// poison for good) and not through the untouched bit-perfect path either.
#[test]
fn non_finite_samples_from_a_decoder_are_silenced_at_the_boundary() {
    let dir = temp_dir("nan-src");
    const SR: u32 = 16000;
    let n = SR as usize * 2;
    let a = write_test_wav(&dir, "a.wav", SR, 2, n, |i, _| (2.0 * std::f32::consts::PI * 440.0 * i as f32 / SR as f32).sin() * 0.25);
    for eq_on in [true, false] {
        let mut m = HashMap::new();
        m.insert(1, TrackSource { path: hooked_path("nantest:", Hook::Poison, SR as u64 / 2, &a), duration: 2.0, ..Default::default() });
        let cap = Arc::new(Mutex::new(Vec::new()));
        let cfg = NullConfig { speed: 2.0, capture: Some(cap.clone()), ..Default::default() };
        let ev: Arc<Mutex<Vec<PlayerEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let ev2 = ev.clone();
        let eq = EqState { enabled: eq_on, preamp: 0.0, bands: vec![3.0; 10], preset: "x".into() };
        let p = Player::new(
            Arc::new(Lib(m)),
            Arc::new(move |e| ev2.lock().push(e)),
            PlayerOptions { backend: OutputBackend::Null(cfg), eq, audio: AudioSettings { replay_gain: riff_core::ReplayGainMode::Off, ..Default::default() } },
        );
        let r = Rig { p, ev };
        r.p.set_volume(1.0);
        r.p.play_context(ctx(&[1], 0));
        r.wait_stopped();
        let out = cap.lock().clone();
        assert!(out.iter().all(|v| v.is_finite()), "eq={eq_on}: non-finite sample reached the output");
        let left: Vec<f32> = out.iter().step_by(2).copied().collect();
        let first = left.iter().position(|v| v.abs() > 1e-3).expect("audio");
        // audio is still there well after the poisoned chunk (0.5 s in): both channels
        let tail = &out[(first + (SR as usize * 3 / 2)) * 2..(first + SR as usize * 7 / 4) * 2];
        for c in 0..2 {
            let peak = tail.iter().skip(c).step_by(2).fold(0f32, |m, v| m.max(v.abs()));
            assert!(peak > 0.2, "eq={eq_on}: channel {c} went silent after the NaN (peak {peak})");
        }
        assert_eq!(r.errors(), 0, "{:?}", r.error_list());
    }
}

/// A panic on the engine thread (here: while handling a command) does not kill the transport:
/// the engine reports it, pauses at the heard position and keeps working.
#[test]
fn engine_thread_panic_is_survived() {
    let r = rig("engine-panic", &[(1, 4.0), (2, 0.3)], NullConfig { speed: 1.0, ..Default::default() });
    r.p.play_context(ctx(&[1, 2], 0));
    r.p.enqueue(vec![2]);
    r.wait("audible", |r| r.started() == vec![1] && r.p.state().position > 0.4);
    r.p.inject_panic();
    r.wait("paused after the panic", |r| r.p.state().status == S::Paused);
    assert!(r.p.is_alive() && r.p.is_responsive(Duration::from_secs(2)));
    let s = r.p.state();
    assert!(s.position > 0.35 && s.position < 2.0, "paused at the heard position, got {}", s.position);
    assert_eq!((s.track_id, s.queue.clone(), s.context.as_ref().map(|c| c.track_ids.clone())), (Some(1), vec![2], Some(vec![1, 2])), "the session survives");
    assert!(s.output.is_none(), "the device was released");
    let e = r.error_list().pop().expect("an error event");
    assert_eq!(e.kind, riff_core::PlayerErrorKind::Other);
    assert!(e.message.starts_with("Internal player error") && e.detail.contains("simulated panic"), "{e}");
    assert_eq!(s.last_error.as_deref(), Some(e.message.as_str()));
    // … and everything still works: play resumes there (no recount), the queue goes on.
    let at = s.position;
    r.p.play();
    r.wait("resumed", |r| r.p.state().status == S::Playing && r.p.state().position > at + 0.1);
    assert_eq!(r.started(), vec![1]);
    r.p.seek(3.7);
    r.wait("queued track after the recovered one", |r| r.started() == vec![1, 2]);
    // ten in a row is something else: the engine gives up and says so
    for _ in 0..12 {
        r.p.inject_panic();
    }
    r.wait("engine gave up", |r| !r.p.is_alive());
    assert!(!r.p.is_responsive(Duration::from_millis(50)));
}

/// A panic inside the app's event sink or resolver is the app's bug: playback is not touched.
#[test]
fn panics_in_the_apps_sink_and_resolver_do_not_stop_playback() {
    struct Touchy(HashMap<TrackId, TrackSource>);
    impl TrackResolver for Touchy {
        fn resolve(&self, id: TrackId) -> Option<TrackSource> {
            if id == 66 {
                panic!("resolver bug");
            }
            self.0.get(&id).cloned()
        }
        fn shuffle_hints(&self, _ids: &[TrackId]) -> Option<Vec<crate::ShuffleHint>> {
            panic!("hints bug")
        }
    }
    let dir = temp_dir("sink-panic");
    let m: HashMap<TrackId, TrackSource> = [(1, 0.3), (2, 0.3)].iter().map(|&(id, s)| track(&dir, id, s)).collect();
    let ev: Arc<Mutex<Vec<PlayerEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev2 = ev.clone();
    let boom = Arc::new(AtomicBool::new(true));
    let sink: EventSink = Arc::new(move |e| {
        if matches!(e, PlayerEvent::TrackStarted(1)) && boom.swap(false, Ordering::AcqRel) {
            panic!("sink bug");
        }
        if !matches!(e, PlayerEvent::Viz(_)) {
            ev2.lock().push(e)
        }
    });
    let audio = AudioSettings { shuffle_mode: ShuffleMode::Smart, ..Default::default() };
    let p = Player::new(Arc::new(Touchy(m)), sink, PlayerOptions { backend: OutputBackend::Null(fast()), audio, ..Default::default() });
    let r = Rig { p, ev };
    r.p.set_shuffle(true); // → shuffle_hints panics → plain random order
    r.p.play_context(ctx(&[1, 66, 2], 0));
    r.wait_stopped();
    // TrackStarted(1) was swallowed by the panicking sink; track 2 is there; 66 was skipped.
    assert_eq!(r.started(), vec![2]);
    assert!(r.p.is_alive());
    let errs = r.error_list();
    assert_eq!(errs.len(), 1, "{errs:?}");
    assert_eq!((errs[0].track_id, errs[0].message.as_str()), (Some(66), "The track is not in the library"));
}

/// A decoder that panics mid-file: the decoder thread restarts, the player pauses with an error,
/// and the next track plays as if nothing happened.
#[test]
fn decoder_thread_panic_is_survived() {
    let dir = temp_dir("dec-panic");
    let mut m = HashMap::new();
    let (_, t1) = track(&dir, 1, 2.0);
    m.insert(1, TrackSource { path: hooked_path("panicread:", Hook::Panic, 2000, &t1.path), duration: 2.0, ..Default::default() });
    m.insert(2, track(&dir, 2, 0.3).1);
    let r = player_with(m, NullConfig { speed: 1.0, ..Default::default() }, AudioSettings::default());
    r.p.play_context(ctx(&[1, 2], 0));
    r.wait("paused after the decoder panic", |r| r.p.state().status == S::Paused && r.errors() > 0);
    let e = r.error_list().pop().unwrap();
    assert_eq!((e.kind, e.track_id), (riff_core::PlayerErrorKind::Other, Some(1)));
    assert!(e.message.starts_with("Internal decoder error") && e.detail.contains("simulated decoder panic"), "{e}");
    let s = r.p.state();
    assert_eq!(s.track_id, Some(1));
    assert!(s.output.is_none());
    assert!(r.p.is_alive());
    r.p.next();
    r.wait("track 2 after the restart", |r| r.started().last() == Some(&2));
    r.wait_stopped();
}

/// A panic on the output thread is reported like a device fault: paused, retried, playing again —
/// instead of a dead thread and silence.
#[test]
fn output_thread_panic_is_survived() {
    let dir = temp_dir("out-panic");
    let boom = Arc::new(AtomicBool::new(false));
    let mut m = HashMap::new();
    m.insert(1, track(&dir, 1, 4.0).1);
    let cfg = NullConfig { speed: 1.0, panic: Some(boom.clone()), ..Default::default() };
    let r = player_with(m, cfg, AudioSettings::default());
    r.p.play_context(ctx(&[1], 0));
    r.wait("audible", |r| r.started() == vec![1] && r.p.state().position > 0.3);
    boom.store(true, Ordering::Release);
    r.wait("error reported", |r| r.errors() == 1);
    let e = r.error_list().pop().unwrap();
    assert!(e.detail.contains("audio thread panicked"), "{e}");
    let at = r.p.state().position;
    r.wait("resumed by the retry", |r| r.p.state().status == S::Playing && r.p.state().output.is_some() && r.p.state().position > at + 0.1);
    assert_eq!(r.started(), vec![1], "no recount");
    r.p.stop();
}

/// A stream that stalls mid-track (network timeout) does not run through the queue: the buffered
/// audio plays out, then the player pauses at that position with a `Network` error; `play`
/// continues from there and the queue goes on.
#[test]
fn stalled_stream_pauses_instead_of_skipping() {
    let dir = temp_dir("stall");
    let mut m = HashMap::new();
    let (_, t1) = track(&dir, 1, 3.0);
    let stall_at = RATE as u64; // 1 s in
    m.insert(1, TrackSource { path: hooked_path("stalltest:", Hook::Stall, stall_at, &t1.path), duration: 3.0, ..Default::default() });
    m.insert(2, track(&dir, 2, 0.3).1);
    let r = player_with(m, NullConfig { speed: 1.0, ..Default::default() }, AudioSettings::default());
    STALL_ARMED.store(true, Ordering::Release);
    r.p.play_context(ctx(&[1, 2], 0));
    r.wait("paused by the stall", |r| r.p.state().status == S::Paused);
    let s = r.p.state();
    assert_eq!(s.track_id, Some(1), "still on the stalled track");
    assert_eq!(r.started(), vec![1], "the next track was not started");
    assert!(s.position > 0.9 && s.position < 1.4, "paused where the audio ran out: {}", s.position);
    assert_eq!(s.last_error_kind, Some(riff_core::PlayerErrorKind::Network));
    assert_eq!(s.last_error.as_deref(), Some("The stream broke off: no connection to the source"));
    assert!(s.output.is_none());
    let at = s.position;
    r.p.play(); // (it would also retry by itself after 3 s)
    r.wait("continues from there", |r| r.p.state().status == S::Playing && r.p.state().position > at + 0.2);
    assert!(r.p.state().position < at + 1.5);
    r.wait("then the queue goes on", |r| r.started() == vec![1, 2]);
    r.wait_stopped();
    assert_eq!(r.errors(), 1);
}

// ---------------------------------------------------------------------------------------------
// small things: device release while paused, volume event throttle, shutdown

/// Paused long enough → the device is released (exclusive mode blocks other applications, any
/// open stream keeps Windows awake); `play` reopens at the same position without a recount.
#[test]
fn long_pause_releases_the_device() {
    let r = rig("pause-release", &[(1, 8.0)], NullConfig { speed: 1.0, ..Default::default() });
    r.p.tune(None, Some(Duration::from_millis(700)), None);
    r.p.play_context(ctx(&[1], 0));
    r.wait("audible", |r| r.started() == vec![1] && r.p.state().position > 0.4);
    r.p.pause();
    r.p.sync();
    let s = r.p.state();
    assert!(s.status == S::Paused && s.output.is_some(), "a short pause keeps the device (instant resume)");
    let at = s.position;
    r.wait("device released", |r| r.p.state().output.is_none());
    let s = r.p.state();
    assert_eq!(s.status, S::Paused);
    assert!((s.position - at).abs() < 0.05, "{} vs {at}", s.position);
    r.p.play();
    r.wait("playing again", |r| r.p.state().output.is_some() && r.p.state().position > at + 0.2);
    assert!(r.p.state().position < at + 1.5);
    assert_eq!(r.started(), vec![1]);
    // pausing and resuming quickly cancels the release
    r.p.pause();
    r.p.play();
    std::thread::sleep(Duration::from_millis(1000));
    assert!(r.p.state().output.is_some());
    r.p.stop();
}

/// The renderer and `state()` follow every drag tick. Events are coalesced and the last value arrives.
#[test]
fn volume_events_are_coalesced() {
    let r = rig("vol-throttle", &[(1, 3.0)], NullConfig { speed: 1.0, ..Default::default() });
    r.p.play_context(ctx(&[1], 0));
    r.wait("audible", |r| r.started() == vec![1]);
    r.p.sync();
    let before = r.ev.lock().len();
    for i in 0..=100 {
        r.p.set_volume(i as f32 / 100.0 * 0.5);
    }
    r.p.sync();
    assert!((r.p.state().volume - 0.5).abs() < 1e-6, "the snapshot follows at once");
    r.wait("the last value arrives as an event", |r| {
        matches!(r.ev.lock().last(), Some(PlayerEvent::StateChanged(s)) if (s.volume - 0.5).abs() < 1e-6)
    });
    let events = r.ev.lock().len() - before;
    assert!(events <= 10, "{events} events for one drag");
    // a single change is not delayed noticeably
    let t0 = Instant::now();
    r.p.set_volume(0.9);
    r.wait("single change", |r| matches!(r.ev.lock().last(), Some(PlayerEvent::StateChanged(s)) if (s.volume - 0.9).abs() < 1e-6));
    assert!(t0.elapsed() < Duration::from_millis(400), "{:?}", t0.elapsed());
    r.p.stop();
}

#[test]
fn wheel_burst_limits_state_events_and_delivers_final_volume() {
    let r = player_with(HashMap::new(), NullConfig::default(), AudioSettings::default());
    r.p.set_muted(true);
    r.p.sync();
    r.ev.lock().clear();

    let start = Instant::now();
    for step in 0..10 {
        let due = start + Duration::from_millis(step * 30);
        std::thread::sleep(due.saturating_duration_since(Instant::now()));
        r.p.set_volume((step + 1) as f32 / 10.0);
    }
    r.p.sync();
    let elapsed = start.elapsed();
    assert_eq!(r.p.state().volume, 1.0);
    r.wait("final wheel volume", |r| matches!(r.ev.lock().last(), Some(PlayerEvent::StateChanged(s)) if s.volume == 1.0));
    let count = r.ev.lock().iter().filter(|e| matches!(e, PlayerEvent::StateChanged(_))).count();
    // A leading event, at most one per 100 ms, and a trailing event. Allow for a slow test machine.
    assert!(count as u128 <= 2 + elapsed.as_millis() / 100, "{count} state events during a {elapsed:?} burst");

    r.p.set_volume(0.42);
    r.p.set_muted(false);
    r.p.sync();
    assert!(matches!(r.ev.lock().last(), Some(PlayerEvent::StateChanged(s)) if !s.muted && s.volume == 0.42));
}

/// `shutdown()` fades out, releases the device and ends the engine; later commands are ignored.
#[test]
fn shutdown_fades_out_and_ends_the_engine() {
    let dir = temp_dir("shutdown");
    let mut m = HashMap::new();
    m.insert(1, track(&dir, 1, 5.0).1);
    let cap = Arc::new(Mutex::new(Vec::new()));
    let r = player_with(m, NullConfig { speed: 1.0, capture: Some(cap.clone()), ..Default::default() }, AudioSettings::default());
    r.p.set_volume(1.0);
    r.p.play_context(ctx(&[1], 0));
    r.wait("audible", |r| r.p.state().position > 0.3);
    assert!(r.p.is_alive());
    r.p.shutdown();
    assert!(!r.p.is_alive());
    r.p.play(); // ignored, must not hang
    r.p.sync();
    assert!(r.p.edit_queue(QueueEdit::Clear).is_err(), "a dead engine must reject an edit");
    // the capture ends in silence reached through a fade, not a cut: no step from full level to 0
    let left: Vec<f32> = cap.lock().iter().step_by(2).copied().collect();
    let last = left.iter().rposition(|v| v.abs() > 1e-6).expect("audio");
    assert!(left.len() > last + 8, "no silence after the fade");
    let level = 0.05f32; // track 1 = constant 0.05
    let max_step = left[last.saturating_sub(100)..].windows(2).map(|w| (w[0] - w[1]).abs()).fold(0f32, f32::max);
    assert!(max_step < level * 0.2, "cut instead of a fade: step {max_step}");
}

// ---------------------------------------------------------------------------------------------
// when is a track change reported?

/// Plays two tracks on the real-time null sink and returns (frame at which `TrackStarted(2)`
/// reached the app, frame of the true boundary in the rendered signal, device rate).
fn boundary_timing(tag: &str, device_rate: Option<u32>, crossfade_ms: u32, level: f32) -> (i64, i64, u32) {
    let dir = temp_dir(tag);
    const SR: u32 = 44100;
    let n = SR as usize * 3 / 2; // 1.5 s per track
    // track 1 at 0.1, track 2 at 0.4: the boundary is where the level changes
    let a = write_test_wav(&dir, "a.wav", SR, 2, n, |_, _| 0.1);
    let b = write_test_wav(&dir, "b.wav", SR, 2, n, |_, _| 0.4);
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: 1.5, album_id: Some(1), ..Default::default() });
    m.insert(2, TrackSource { path: b, duration: 1.5, album_id: Some(2), ..Default::default() });
    let cap: Arc<Mutex<Vec<f32>>> = Arc::new(Mutex::new(Vec::new()));
    let cfg = NullConfig { speed: 1.0, rate: device_rate, capture: Some(cap.clone()), ..Default::default() };
    let ev: Arc<Mutex<Vec<PlayerEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let (ev2, cap2) = (ev.clone(), cap.clone());
    let at_event = Arc::new(AtomicU64::new(0));
    let at2 = at_event.clone();
    let sink: EventSink = Arc::new(move |e| {
        if matches!(e, PlayerEvent::TrackStarted(2)) {
            at2.store((cap2.lock().len() / 2) as u64, Ordering::Release); // frames rendered so far
        }
        ev2.lock().push(e)
    });
    let audio = AudioSettings { crossfade_ms, replay_gain: riff_core::ReplayGainMode::Off, ..Default::default() };
    let p = Player::new(Arc::new(Lib(m)), sink, PlayerOptions { backend: OutputBackend::Null(cfg), audio, ..Default::default() });
    let r = Rig { p, ev };
    r.p.set_volume(1.0);
    r.p.play_context(ctx(&[1, 2], 0));
    r.wait_stopped();
    assert_eq!(r.started(), vec![1, 2]);
    let rate = device_rate.unwrap_or(SR);
    let left: Vec<f32> = cap.lock().iter().step_by(2).copied().collect();
    // true audible boundary: where the level leaves track 1's 0.1 towards track 2's 0.4. Hard
    // splice: the half-way level 0.25 (a resampler's step response crosses it exactly at the
    // boundary); crossfade: just above 0.1 = the first frames of the fade.
    let boundary = left.iter().position(|v| *v > level).expect("track 2 in the signal") as i64;
    (at_event.load(Ordering::Acquire) as i64, boundary, rate)
}

/// The track change is reported when the boundary is *heard*: within ±50 ms of the true audible
/// boundary on the real-time sink, for the native-rate and the resampled (44.1 → 192 kHz) path.
/// It is never early (the event comes from the frame counter of what was rendered); it can be
/// late by the scheduling of the engine thread, so a late measurement is retried.
#[test]
fn track_change_is_reported_at_the_audible_boundary() {
    for (tag, rate) in [("boundary-native", None), ("boundary-192k", Some(192_000))] {
        let mut ok = false;
        let mut seen = Vec::new();
        for _ in 0..3 {
            let (event, boundary, fs) = boundary_timing(tag, rate, 0, 0.25);
            let ms = (event - boundary) as f64 * 1000.0 / fs as f64;
            seen.push(ms);
            assert!(ms >= -15.0, "{tag}: track change reported {:.0} ms EARLY (boundary frame {boundary}, event at {event})", -ms);
            if ms <= 50.0 {
                ok = true;
                break;
            }
        }
        assert!(ok, "{tag}: track change reported late in every attempt: {seen:?} ms");
        eprintln!("{tag}: TrackStarted(2) {:+.1} ms from the audible boundary", seen.last().unwrap());
    }
}

/// With a crossfade the next track becomes audible — and current — when the fade *starts*: the
/// change is reported `crossfade` before the end of the outgoing track (that is what a "1.4 s
/// early" track change with `crossfadeMs: 1500` is), again within ±50 ms of that point.
#[test]
fn crossfade_reports_the_track_change_at_the_start_of_the_fade() {
    let mut seen = Vec::new();
    for _ in 0..3 {
        let (event, boundary, fs) = boundary_timing("boundary-xfade", None, 500, 0.11);
        // the fade starts 0.5 s before the end of track 1 (1.5 s): 1.0 s after the first audio
        let ms = (event - boundary) as f64 * 1000.0 / fs as f64;
        seen.push(ms);
        assert!(ms >= -15.0, "reported {:.0} ms before the fade started", -ms);
        if ms <= 50.0 {
            return;
        }
    }
    panic!("reported late in every attempt: {seen:?} ms");
}

/// … and the fade does start `crossfade` before the end of the outgoing track.
#[test]
fn crossfade_starts_one_fade_length_before_the_end() {
    let dir = temp_dir("xfade-pos");
    let a = write_test_wav(&dir, "a.wav", RATE, 1, RATE as usize * 2, |_, _| 0.1);
    let b = write_test_wav(&dir, "b.wav", RATE, 1, RATE as usize, |_, _| 0.4);
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: 2.0, album_id: Some(1), ..Default::default() });
    m.insert(2, TrackSource { path: b, duration: 1.0, album_id: Some(2), ..Default::default() });
    let cap = Arc::new(Mutex::new(Vec::new()));
    let cfg = NullConfig { speed: 2.0, capture: Some(cap.clone()), ..Default::default() };
    let r = player_with(m, cfg, AudioSettings { crossfade_ms: 500, replay_gain: riff_core::ReplayGainMode::Off, ..Default::default() });
    r.p.set_volume(1.0);
    r.p.play_context(ctx(&[1, 2], 0));
    r.wait_stopped();
    let left: Vec<f32> = cap.lock().iter().step_by(2).copied().collect();
    let first = left.iter().position(|v| *v > 0.01).unwrap() as i64;
    let fade_start = left.iter().position(|v| *v > 0.1005).unwrap() as i64;
    let want = (RATE as f64 * 1.5) as i64; // 2.0 s − 0.5 s
    assert!((fade_start - first - want).abs() <= 12, "fade started at frame {} of the track, expected {want}", fade_start - first);
    // … and the total is one fade shorter than the two tracks
    let last = left.iter().rposition(|v| *v > 0.01).unwrap() as i64;
    assert!((last - first - (RATE as f64 * 2.5) as i64).abs() <= 12, "{}", last - first);
}

// ---------------------------------------------------------------------------------------------
// real-time rules

/// Every `render` call of every test in this file runs under the allocation guard (see
/// `output/null.rs`); this one drives everything that was added to the render path at once —
/// user EQ, headphone EQ, per-track auto-EQ switching at a gapless boundary, crossfeed, the
/// limiter working hard, live parameter changes, viz — and expects no fault (an allocation would
/// surface as an "audio thread panicked" error and a paused player).
#[test]
fn render_path_never_allocates() {
    use riff_core::{PeqFilter, PeqKind};
    let dir = temp_dir("no-alloc");
    const SR: u32 = 48000;
    let n = SR as usize / 2;
    let noise = |i: usize, c: usize| (((i * 7919 + c * 104_729) % 2000) as f32 / 1000.0 - 1.0) * 0.9;
    let mut m = HashMap::new();
    for id in 1..=3 {
        let p = write_test_wav(&dir, &format!("t{id}.wav"), SR, 2, n, noise);
        let mut bands = [0f32; 10];
        bands[id as usize] = 6.0;
        bands[9 - id as usize] = -4.0;
        m.insert(id, TrackSource { path: p, duration: 0.5, rg_track_gain: Some(3.0), auto_eq: Some(AutoEq { bands_db: bands, preamp_db: -1.0, fixed: false }), ..Default::default() });
    }
    let audio = AudioSettings { replay_gain: riff_core::ReplayGainMode::Track, rg_prevent_clip: false, ..Default::default() };
    let r = player_with(m, NullConfig { speed: 1.0, ..Default::default() }, audio);
    r.p.set_volume(1.0);
    r.p.set_viz_enabled(true);
    r.p.set_eq(EqState { enabled: true, preamp: 6.0, bands: vec![4.0, 3.0, 1.0, -1.0, -2.0, -1.0, 1.0, 3.0, 4.0, 4.0], preset: "Rock".into() });
    r.p.set_headphone_eq(Some(ParametricEq {
        preamp_db: 0.0,
        filters: vec![
            PeqFilter { kind: PeqKind::LowShelf, freq_hz: 105.0, q: 0.7, gain_db: 5.0 },
            PeqFilter { kind: PeqKind::Peaking, freq_hz: 3000.0, q: 2.0, gain_db: -4.0 },
            PeqFilter { kind: PeqKind::HighShelf, freq_hz: 10000.0, q: 0.7, gain_db: 3.0 },
        ],
    }));
    r.p.set_crossfeed(CrossfeedLevel::Medium);
    r.p.play_context(ctx(&[1, 2, 3], 0));
    // live changes while it plays: each one is a command block for the renderer
    let mut k = 0;
    while r.p.state().status != S::Stopped || r.started().is_empty() {
        k += 1;
        r.p.set_volume(0.5 + 0.5 * ((k % 5) as f32 / 4.0));
        r.p.set_headphone_strength(0.5 + 0.1 * (k % 5) as f32, 1.0);
        r.p.set_crossfeed(if k % 2 == 0 { CrossfeedLevel::Strong } else { CrossfeedLevel::Light });
        r.p.set_auto_eq_strength(0.4 + 0.1 * (k % 6) as f32);
        std::thread::sleep(Duration::from_millis(20));
        assert!(k < 2000, "never stopped; state {:?}", r.p.state());
    }
    assert_eq!(r.started(), vec![1, 2, 3]);
    assert_eq!(r.errors(), 0, "{:?}", r.error_list());
    assert_eq!(r.p.underruns().0, 0);
}

// ---------------------------------------------------------------------------------------------
// found on the K11 verification run (docs/audit/round3-hardware.md)

/// A seek arrives while the ring is full of the old position's audio (it always is in steady
/// playback). The first samples of the new position must not be squeezed into the free sliver:
/// the renderer played that sliver, ran dry and resumed a period or two later — one underrun
/// right after the seek (3 of 20 seeks at 192 kHz). Twenty seeks, not one underrun.
#[test]
fn seek_into_a_full_ring_does_not_underrun() {
    let dir = temp_dir("seek-full-ring");
    const SR: u32 = 44100;
    let p = write_test_wav(&dir, "long.wav", SR, 2, SR as usize * 20, |i, _| ((i % 441) as f32 / 441.0) * 0.5);
    let mut seen = Vec::new();
    // (a starved machine can underrun for real — the suite runs in parallel: a clean run in three)
    for attempt in 0..3 {
        let mut m = HashMap::new();
        m.insert(1, TrackSource { path: p.clone(), duration: 20.0, ..Default::default() });
        let r = player_with(m, NullConfig { speed: 1.0, rate: Some(192_000), ..Default::default() }, AudioSettings::default());
        r.p.play_context(ctx(&[1], 0));
        r.wait("audio", |r| r.p.state().position > 0.3); // the ring is full by now
        for k in 0..20 {
            r.p.seek(1.0 + ((k * 37) % 17) as f64);
            std::thread::sleep(Duration::from_millis(100));
        }
        r.p.sync();
        let (events, frames) = r.p.underruns();
        assert_eq!(r.p.state().status, S::Playing);
        r.p.stop();
        if events == 0 {
            return;
        }
        seen.push((attempt, events, frames));
    }
    panic!("underruns after seeks in every attempt (attempt, events, frames): {seen:?}");
}

/// After a device fault the automatic resume keeps trying while the device is still busy / not
/// back (it used to give up after the first failed reopen): two failed reopens, the third works,
/// playback continues at the position without counting the play again.
#[test]
fn device_fault_resume_retries_while_the_device_is_busy() {
    let fault = Arc::new(AtomicBool::new(false));
    let fail_opens = Arc::new(AtomicU32::new(0));
    let cfg = NullConfig { speed: 1.0, fault: Some(fault.clone()), fail_opens: Some(fail_opens.clone()), ..Default::default() };
    let r = rig("fault-retry", &[(1, 30.0)], cfg);
    r.p.play_context(ctx(&[1], 0));
    r.wait("playing", |r| r.started() == vec![1] && r.p.state().position > 0.2);
    fail_opens.store(2, Ordering::Release);
    fault.store(true, Ordering::Release);
    r.wait("paused by the fault", |r| r.p.state().status == S::Paused && r.p.state().last_error_kind == Some(PlayerErrorKind::DeviceLost));
    let at = r.p.state().position;
    // +0.6 s busy, +1.2 s busy, +1.8 s open → playing again
    r.wait("resumed", |r| {
        let s = r.p.state();
        s.status == S::Playing && !s.loading && s.output.is_some() && s.position > at
    });
    assert_eq!(fail_opens.load(Ordering::Acquire), 0, "both failing opens were tried");
    let kinds: Vec<PlayerErrorKind> = r.error_list().iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![PlayerErrorKind::DeviceLost, PlayerErrorKind::DeviceBusy, PlayerErrorKind::DeviceBusy]);
    assert_eq!(r.started(), vec![1], "resuming is not a new play");
    assert!(r.p.state().position < at + 5.0, "resumed where it stopped ({at:.2} s), not {:.2} s", r.p.state().position);
    // A user pause cancels the retries for good: the next fault stays paused.
    fail_opens.store(1, Ordering::Release);
    fault.store(true, Ordering::Release);
    r.wait("paused again", |r| r.p.state().status == S::Paused);
    r.p.pause();
    r.p.sync();
    std::thread::sleep(Duration::from_millis(900)); // past the first retry time
    let s = r.p.state();
    assert_eq!((s.status, s.output.is_none()), (S::Paused, true), "a retry ran after the user paused");
    assert_eq!(fail_opens.load(Ordering::Acquire), 1, "no open was attempted after the user paused");
    r.p.stop();
}

/// The decoder splices the announced next track a moment before the controller replaces that
/// announcement (repeat / shuffle / queue / stop-after-current / a headphone slider — anything
/// that re-announces). Its `Spliced` message, still on the way, named an item the controller no
/// longer had as "upcoming" and was dropped: the controller never learned what the decoder was
/// playing, never announced what follows it, and playback stalled for good at the end of that
/// track ("playing", position frozen, the previous track shown). Found by `repeat_one_and_all`
/// failing once in a few dozen runs; here the window is hit hundreds of times.
#[test]
fn reannouncing_while_the_next_track_is_being_spliced_does_not_stall() {
    let r = rig("reannounce", &[(1, 0.06), (2, 0.06), (3, 0.06)], NullConfig { speed: 4.0, ..Default::default() });
    r.p.set_repeat(RepeatMode::All);
    r.p.play_context(ctx(&[1, 2, 3], 0));
    r.wait("playing", |r| !r.started().is_empty());
    let t0 = Instant::now();
    let mut k = 0u32;
    while t0.elapsed() < Duration::from_millis(2500) {
        // every one of these re-announces the next track (alternating between two answers)
        match k % 4 {
            0 => r.p.set_repeat(RepeatMode::One),
            1 => r.p.set_repeat(RepeatMode::All),
            2 => r.p.set_queue(vec![3]),
            _ => r.p.set_queue(Vec::new()),
        }
        k += 1;
        if k.is_multiple_of(16) {
            std::thread::sleep(Duration::from_millis(1));
        }
    }
    r.p.set_queue(Vec::new());
    r.p.set_repeat(RepeatMode::All);
    r.p.sync();
    // Still alive: tracks keep starting …
    let n = r.started().len();
    r.wait("playback goes on after the re-announcements", |r| r.started().len() >= n + 4);
    // … the state follows what is heard …
    let s = r.p.state();
    assert_eq!(s.status, S::Playing);
    // … and it ends when told to.
    r.p.set_repeat(RepeatMode::Off);
    r.wait_stopped();
    assert_eq!(r.errors(), 0, "{:?}", r.error_list());
}

// ---------------------------------------------------------------------------------------------
// a file that vanished from disk in the middle of a context (E2E `09-restart.mjs`): reported as
// «file not found», never started, playback goes on with what follows it — in playlist order and
// shuffled, reached by a natural (gapless) track end, by `next`, by «Далее» and started directly

/// Track 99 of `rig` points at a file that does not exist.
const MISSING_CTX: [TrackId; 6] = [1, 2, 99, 3, 4, 5];

fn not_found(r: &Rig, id: TrackId) -> usize {
    r.error_list().iter().filter(|e| e.track_id == Some(id) && e.kind == riff_core::PlayerErrorKind::FileNotFound).count()
}

fn missing_rig(tag: &str, secs: f64, speed: f64, shuffle: bool) -> Rig {
    let tracks: Vec<(TrackId, f64)> = (1..=5).map(|i| (i, secs)).collect();
    let r = rig(tag, &tracks, NullConfig { speed, ..Default::default() });
    r.p.set_shuffle(shuffle);
    r
}

/// Natural track ends: the track after the current one is opened ahead of time for the gapless
/// splice, so the missing file fails while the track before it still plays.
fn missing_file_in_a_natural_run(shuffle: bool) {
    let r = missing_rig(&format!("miss-run-{shuffle}"), 0.3, 10.0, shuffle);
    r.p.play_context(ctx(&MISSING_CTX, 0));
    r.wait_stopped();
    let mut got = r.started();
    got.sort();
    assert_eq!(got, vec![1, 2, 3, 4, 5], "shuffle {shuffle}: every playable track once; started {:?}", r.started());
    assert_eq!(not_found(&r, 99), 1, "shuffle {shuffle}: reported once: {:?}", r.error_list());
    // Started directly on it (double-click on the ⚠ row): skipped to what follows it.
    let n = r.started().len();
    let rest: Vec<TrackId> = if shuffle { vec![1, 2, 3, 4, 5] } else { vec![3, 4, 5] };
    r.p.play_context(ctx(&MISSING_CTX, 2));
    r.wait("the tracks after the missing one", |r| r.started().len() >= n + rest.len() && r.p.state().status == S::Stopped);
    let mut tail = r.started()[n..].to_vec();
    if !shuffle {
        assert_eq!(tail, rest, "in playlist order");
    }
    tail.sort();
    assert_eq!(tail, rest, "shuffle {shuffle}: started {:?}", r.started());
    assert_eq!(not_found(&r, 99), 2);
    let s = r.p.state();
    assert_eq!((s.last_error_kind, s.last_error_track_id), (Some(riff_core::PlayerErrorKind::FileNotFound), Some(99)));
}

/// `next` from the track just before the missing one (as «Далее» promised the order), with the
/// missing file's open already attempted for the gapless splice (`preopen`: the track before it
/// is within `PREOPEN_SECS` of its end) or not tried yet.
fn missing_file_skipped_by_next(shuffle: bool, preopen: bool) {
    let secs = if preopen { 6.0 } else { 60.0 };
    let r = missing_rig(&format!("miss-next-{shuffle}-{preopen}"), secs, 1.0, shuffle);
    let playing = |r: &Rig, t: TrackId| {
        let s = r.p.state();
        s.track_id == Some(t) && s.status == S::Playing && !s.loading
    };
    r.p.play_context(ctx(&MISSING_CTX, 0));
    r.wait("the first track playing", |r| playing(r, 1));
    let up = r.p.state().up_next;
    assert_eq!(up.len(), 5, "{up:?}");
    let k = up.iter().position(|&t| t == 99).expect("the missing track is in the order like any other");
    let before = if k == 0 { 1 } else { up[k - 1] };
    if k > 0 {
        r.p.play_up_next(k - 1, before); // «Далее»: jump to the track just before the missing one
        r.wait("the track before the missing one", |r| playing(r, before));
    }
    if preopen {
        r.wait("the missing file tried ahead of time", |r| not_found(r, 99) >= 1);
        assert!(playing(&r, before), "the current track plays on: {:?}", r.p.state());
    } else {
        std::thread::sleep(Duration::from_millis(150));
        assert_eq!(not_found(&r, 99), 0, "not tried yet: {:?}", r.error_list());
    }
    r.p.next();
    match up.get(k + 1) {
        Some(&after) => {
            r.wait("the track after the missing one", |r| playing(r, after));
            let idx = MISSING_CTX.iter().position(|&t| t == after).unwrap();
            assert_eq!(r.p.state().context.unwrap().index, idx);
        }
        // the missing track was the last of the context (repeat off): the end
        None => r.wait("the end of the context", |r| r.p.state().status == S::Stopped),
    }
    // reported exactly once: a file already found missing ahead of time is stepped over, not opened again
    assert_eq!(not_found(&r, 99), 1, "preopen {preopen}: {:?}", r.error_list());
    assert!(!r.started().contains(&99), "{:?}", r.started());
}

#[test]
fn missing_file_mid_context_is_skipped_in_order() {
    missing_file_in_a_natural_run(false);
    missing_file_skipped_by_next(false, true);
    missing_file_skipped_by_next(false, false);
}

#[test]
fn missing_file_mid_context_is_skipped_shuffled() {
    // (the shuffled order differs per run: a few rounds put the missing track at various places)
    for _ in 0..3 {
        missing_file_in_a_natural_run(true);
    }
    missing_file_skipped_by_next(true, true);
    missing_file_skipped_by_next(true, false);
}
