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
        self.ev.lock().iter().filter(|e| matches!(e, PlayerEvent::Error(_))).count()
    }
    fn wait(&self, what: &str, f: impl Fn(&Rig) -> bool) {
        let t0 = Instant::now();
        while !f(self) {
            assert!(t0.elapsed() < Duration::from_secs(10), "timeout waiting for {what}; started={:?} state={:?}", self.started(), self.p.state());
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
    r.p.enqueue(vec![5]);
    r.p.play_next(vec![6]);
    r.p.sync();
    assert_eq!(r.p.state().queue, vec![6, 5]);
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
    r.p.set_shuffle(true);
    r.p.sync();
    let s = r.p.state();
    assert_eq!(s.track_id, Some(3), "current track stays when shuffle turns on");
    assert_eq!(s.context.as_ref().unwrap().index, 2);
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
    let cfg = NullConfig { speed: 8.0, capture: Some(cap.clone()), ..Default::default() };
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
    let cfg = NullConfig { speed: 4.0, capture: Some(cap.clone()), ..Default::default() };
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
    let cfg = NullConfig { speed: 8.0, capture: Some(cap.clone()), ..Default::default() };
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
    let a = write_test_wav(&dir, "a.wav", 8000, 2, 2400, |_, _| 0.2);
    let b = write_test_wav(&dir, "b.wav", 16000, 2, 4800, |_, _| 0.3);
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: 0.3, ..Default::default() });
    m.insert(2, TrackSource { path: b, duration: 0.3, ..Default::default() });
    let audio = AudioSettings { mode: OutputMode::Exclusive, ..Default::default() };
    let r = player_with(m, fast(), audio);
    r.p.set_volume(1.0);
    r.p.play_context(ctx(&[1, 2], 0));
    r.p.sync();
    let o = r.p.state().output.unwrap();
    assert_eq!(o.sample_rate, 8000);
    assert!(o.bit_perfect, "exclusive + native rate + unity volume + no EQ/RG");
    r.wait("track 2", |r| r.started().contains(&2));
    let o = r.p.state().output.unwrap();
    assert_eq!(o.sample_rate, 16000);
    r.wait_stopped();
    assert_eq!(r.started(), vec![1, 2]);
    // Volume < 1 → not bit-perfect any more.
    r.p.play_context(ctx(&[1], 0));
    r.p.set_volume(0.5);
    r.p.sync();
    assert!(!r.p.state().output.unwrap().bit_perfect);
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
    let cfg = NullConfig { speed: 8.0, rate: Some(48000), capture: Some(cap.clone()), ..Default::default() };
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
    let cfg = NullConfig { speed: 8.0, rate: None, capture: Some(cap.clone()), ..Default::default() };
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

#[test]
fn viz_frames_flow_when_enabled() {
    let dir = temp_dir("viz");
    let a = write_test_wav(&dir, "a.wav", 8000, 2, 16000, |i, _| (i as f32 * 0.3).sin() * 0.5);
    let mut m = HashMap::new();
    m.insert(1, TrackSource { path: a, duration: 2.0, ..Default::default() });
    let r = player_with(m, NullConfig { speed: 1.0, ..Default::default() }, AudioSettings::default());
    let count = |r: &Rig| r.ev.lock().iter().filter(|e| matches!(e, PlayerEvent::Viz(_))).count();
    r.p.play_context(ctx(&[1], 0));
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(count(&r), 0, "no viz while disabled");
    r.p.set_viz_enabled(true);
    std::thread::sleep(Duration::from_millis(400));
    let n = count(&r);
    assert!(n >= 10, "expected ~24 frames, got {n}");
    let last = r.ev.lock().iter().rev().find_map(|e| if let PlayerEvent::Viz(f) = e { Some(f.clone()) } else { None }).unwrap();
    assert_eq!(last.bands.len(), 36);
    assert!(last.peak_l > 0.5 && last.rms_r > 0.3, "{last:?}");
    r.p.set_viz_enabled(false);
    std::thread::sleep(Duration::from_millis(100));
    let n1 = count(&r);
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(count(&r), n1, "viz stops when disabled");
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
    let cfg = NullConfig { speed: 4.0, capture: Some(cap.clone()), ..Default::default() };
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
