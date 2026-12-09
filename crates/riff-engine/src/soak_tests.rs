//! Property / soak tests of the whole engine on the null output.
//!
//! - `soak_*`: thousands of random transport / settings commands with a deterministic seed
//!   (queue, shuffle flavours, repeat, stop-after-current, gapless on / off, crossfade, exclusive
//!   rate changes, CUE continuation, tracks of 30 ms, missing and garbage files, device faults,
//!   restore, auto-continue). Whatever the order: no deadlock, no panic on any engine thread, no
//!   heap use on the render path (the null output runs every `render` under the allocation
//!   guard), sane state all the way — and afterwards the player still plays a track from start
//!   to end.
//! - `every_source_format_*`: mono / stereo / 5.1, 8-bit / 16-bit / 24-bit / float (with samples
//!   above full scale and NaNs), 8 kHz … 384 kHz through every DSP stage, bit-exact device rate
//!   and resampled: finite output within ±1.0, no errors.

use crate::decode::tests::{temp_dir, write_test_wav};
use crate::dsp::headphone::{bundled_profile, DEFAULT_PROFILE};
use crate::{AutoEq, EventSink, NullConfig, OutputBackend, Player, PlayerEvent, PlayerOptions, ShuffleHint, TrackResolver, TrackSource};
use parking_lot::Mutex;
use riff_core::{
    AudioSettings, CrossfeedLevel, EqState, OutputMode, PlayContext, PlaybackStatus as S, PlayerState, RepeatMode, ReplayGainMode, ShuffleMode,
    TrackId,
};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        // xorshift64*
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
    fn unit(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }
    fn chance(&mut self, p: f64) -> bool {
        self.unit() < p
    }
    fn pick<T: Copy>(&mut self, v: &[T]) -> T {
        v[self.below(v.len())]
    }
}

struct Lib {
    src: HashMap<TrackId, TrackSource>,
}

impl TrackResolver for Lib {
    fn resolve(&self, id: TrackId) -> Option<TrackSource> {
        self.src.get(&id).cloned()
    }
    fn shuffle_hints(&self, ids: &[TrackId]) -> Option<Vec<ShuffleHint>> {
        Some(ids.iter().map(|&id| ShuffleHint { artist: (id % 3) as u64, album: (id % 5) as u64, album_pos: id as u32, weight: 1.0 }).collect())
    }
}

/// The soak library: short tracks of different rates / channel counts, three contiguous CUE
/// ranges of one image, a missing file (99), a garbage file (98) and an id nobody knows (97).
fn soak_library(tag: &str) -> HashMap<TrackId, TrackSource> {
    let dir = temp_dir(tag);
    let mut m = HashMap::new();
    let spec: [(TrackId, f64, u32, u16); 9] =
        [(1, 0.03, 8000, 1), (2, 0.25, 8000, 1), (3, 0.5, 11025, 2), (4, 0.9, 8000, 2), (5, 0.4, 16000, 1), (6, 0.15, 8000, 1), (7, 1.5, 8000, 2), (8, 0.6, 22050, 2), (9, 0.3, 8000, 1)];
    for (id, secs, rate, ch) in spec {
        let frames = (secs * rate as f64) as usize;
        let amp = 0.04 * id as f32;
        let p = write_test_wav(&dir, &format!("s{id}.wav"), rate, ch, frames, move |i, c| if (i / 16 + c) % 2 == 0 { amp } else { -amp });
        m.insert(
            id,
            TrackSource {
                path: p,
                duration: secs,
                album_id: Some(id % 4),
                rg_track_gain: (id % 2 == 0).then_some(-3.0 - id as f32),
                rg_album_gain: (id % 3 == 0).then_some(-5.0),
                rg_track_peak: Some(0.5),
                auto_eq: (id % 3 == 1).then(|| AutoEq { bands_db: [3.0, 2.0, 1.0, 0.0, -1.0, -2.0, -1.0, 0.0, 1.0, 2.0], preamp_db: -1.0, fixed: false }),
                ..Default::default()
            },
        );
    }
    let img = write_test_wav(&dir, "img.wav", 8000, 1, 8000, |i, _| ((i % 100) as f32 / 100.0) * 0.3);
    for (id, a, b) in [(20, 0.0, Some(0.3)), (21, 0.3, Some(0.7)), (22, 0.7, None)] {
        m.insert(id, TrackSource { path: img.clone(), cue_start: Some(a), cue_end: b, duration: b.unwrap_or(1.0) - a, album_id: Some(9), ..Default::default() });
    }
    m.insert(99, TrackSource { path: dir.join("missing.flac"), duration: 1.0, ..Default::default() });
    let junk = dir.join("junk.wav");
    std::fs::write(&junk, b"RIFF\x10\0\0\0WAVEthis is not audio at all, just bytes").unwrap();
    m.insert(98, TrackSource { path: junk, duration: 1.0, ..Default::default() });
    m
}

const IDS: [TrackId; 15] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 20, 21, 22, 97, 98, 99];

fn ids(r: &mut Rng, max: usize) -> Vec<TrackId> {
    (0..1 + r.below(max)).map(|_| r.pick(&IDS)).collect()
}

struct Soak {
    p: Player,
    ev: Arc<Mutex<Vec<PlayerEvent>>>,
    fault: Arc<AtomicBool>,
    audio: AudioSettings,
}

fn soak_player(tag: &str, device_rate: Option<u32>) -> Soak {
    let ev: Arc<Mutex<Vec<PlayerEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev2 = ev.clone();
    let sink: EventSink = Arc::new(move |e| {
        if !matches!(e, PlayerEvent::Viz(_) | PlayerEvent::StateChanged(_)) {
            ev2.lock().push(e)
        }
    });
    let fault = Arc::new(AtomicBool::new(false));
    let audio = AudioSettings { replay_gain: ReplayGainMode::Track, ..Default::default() };
    let p = Player::new(
        Arc::new(Lib { src: soak_library(tag) }),
        sink,
        PlayerOptions {
            backend: OutputBackend::Null(NullConfig { speed: 4.0, rate: device_rate, fault: Some(fault.clone()), ..Default::default() }),
            audio: audio.clone(),
            ..Default::default()
        },
    );
    Soak { p, ev, fault, audio }
}

impl Soak {
    /// Errors that mean a panic was caught on an engine thread (always a bug).
    fn panics(&self) -> Vec<String> {
        self.ev
            .lock()
            .iter()
            .filter_map(|e| match e {
                PlayerEvent::Error(e) if e.detail.contains("panicked") || e.message.contains("Internal") => Some(format!("{e}")),
                _ => None,
            })
            .collect()
    }

    fn started(&self) -> Vec<TrackId> {
        self.ev.lock().iter().filter_map(|e| if let PlayerEvent::TrackStarted(t) = e { Some(*t) } else { None }).collect()
    }

    /// One random command.
    fn step(&mut self, r: &mut Rng) -> String {
        let p = &self.p;
        let k = r.below(100);
        match k {
            0..=7 => {
                let t = ids(r, 8);
                let index = r.below(t.len() + 1); // may be one past the end
                p.play_context(PlayContext { source_id: "soak".into(), source_name: "Soak".into(), track_ids: t.clone(), index });
                format!("play_context({t:?}, {index})")
            }
            8..=13 => {
                p.toggle_play();
                "toggle".into()
            }
            14..=18 => {
                p.play();
                "play".into()
            }
            19..=23 => {
                p.pause();
                // A pause holds: nothing the engine does by itself (a track ending just now, a
                // device-fault retry, a late open result) may turn it back into playback.
                p.sync();
                for _ in 0..3 {
                    let s = p.state();
                    assert!(s.status != S::Playing, "playing again after pause() without any command: {s:?}");
                    std::thread::sleep(Duration::from_millis(4));
                }
                "pause".into()
            }
            24..=26 => {
                p.stop();
                p.sync();
                for _ in 0..2 {
                    let s = p.state();
                    assert!(s.status == S::Stopped && s.output.is_none(), "not stopped after stop(): {s:?}");
                    std::thread::sleep(Duration::from_millis(4));
                }
                "stop".into()
            }
            27..=37 => {
                p.next();
                "next".into()
            }
            38..=43 => {
                p.prev();
                "prev".into()
            }
            44..=53 => {
                let s = match r.below(10) {
                    0 => -1.0,
                    1 => f64::NAN,
                    2 => f64::INFINITY,
                    3 => 1e9,
                    4 => 0.0,
                    _ => r.unit() * 1.6,
                };
                p.seek(s);
                format!("seek({s})")
            }
            54..=56 => {
                let v = [0.0f32, 1.0, 0.5, f32::NAN, 2.0, -1.0][r.below(6)];
                p.set_volume(v);
                format!("volume({v})")
            }
            57 => {
                let m = r.chance(0.5);
                p.set_muted(m);
                format!("muted({m})")
            }
            58..=60 => {
                let on = r.chance(0.5);
                p.set_shuffle(on);
                format!("shuffle({on})")
            }
            61..=63 => {
                let m = r.pick(&[RepeatMode::Off, RepeatMode::All, RepeatMode::One]);
                p.set_repeat(m);
                format!("repeat({m:?})")
            }
            64..=65 => {
                let on = r.chance(0.5);
                p.set_stop_after_current(on);
                format!("stop_after_current({on})")
            }
            66..=67 => {
                let q = if r.chance(0.3) { Vec::new() } else { ids(r, 4) };
                p.set_queue(q.clone());
                format!("set_queue({q:?})")
            }
            68..=69 => {
                let q = ids(r, 3);
                p.enqueue(q.clone());
                format!("enqueue({q:?})")
            }
            70 => {
                let q = ids(r, 2);
                p.play_next(q.clone());
                format!("play_next({q:?})")
            }
            71..=73 => {
                let eq = if r.chance(0.3) {
                    EqState::default()
                } else {
                    EqState { enabled: true, preamp: [0.0, 6.0, -6.0][r.below(3)], bands: (0..10).map(|_| (r.unit() * 24.0 - 12.0) as f32).collect(), preset: "x".into() }
                };
                p.set_eq(eq);
                "eq".into()
            }
            74..=75 => {
                let on = r.chance(0.6);
                p.set_headphone_eq(if on { bundled_profile(DEFAULT_PROFILE).map(|h| h.eq) } else { None });
                p.set_headphone_strength(r.unit() as f32, r.unit() as f32);
                format!("headphone({on})")
            }
            76..=77 => {
                let on = r.chance(0.5);
                p.set_auto_eq_enabled(on);
                p.set_auto_eq_strength(r.unit() as f32);
                format!("auto_eq({on})")
            }
            78..=79 => {
                let l = r.pick(&[CrossfeedLevel::Off, CrossfeedLevel::Light, CrossfeedLevel::Medium, CrossfeedLevel::Strong]);
                p.set_crossfeed(l);
                format!("crossfeed({l:?})")
            }
            80..=87 => {
                let a = &mut self.audio;
                match r.below(7) {
                    0 => a.gapless = !a.gapless,
                    1 => a.crossfade_ms = r.pick(&[0, 0, 40, 150, 400]),
                    2 => a.mode = r.pick(&[OutputMode::Shared, OutputMode::Exclusive]),
                    3 => a.replay_gain = r.pick(&[ReplayGainMode::Off, ReplayGainMode::Track, ReplayGainMode::Album, ReplayGainMode::Auto]),
                    4 => a.shuffle_mode = r.pick(&[ShuffleMode::Random, ShuffleMode::Smart, ShuffleMode::Albums]),
                    5 => a.auto_continue = !a.auto_continue,
                    _ => a.rg_preamp = r.pick(&[0.0, 10.0, -6.0]),
                }
                p.set_audio_settings(a.clone());
                format!("audio({:?} gapless={} xfade={} ac={})", a.mode, a.gapless, a.crossfade_ms, a.auto_continue)
            }
            88 => {
                let on = r.chance(0.5);
                p.set_viz_enabled(on);
                format!("viz({on})")
            }
            89..=90 => {
                let t = ids(r, 6);
                let index = r.below(t.len());
                let track = if r.chance(0.8) { Some(t[index]) } else { Some(r.pick(&IDS)) };
                let position = [0.0, 0.1, 5.0, f64::NAN][r.below(4)];
                p.restore(PlayerState {
                    track_id: track,
                    position,
                    volume: 1.0,
                    shuffle: r.chance(0.3),
                    queue: if r.chance(0.3) { ids(r, 3) } else { Vec::new() },
                    context: Some(PlayContext { source_id: "r".into(), source_name: "R".into(), track_ids: t, index }),
                    ..Default::default()
                });
                format!("restore({track:?} @ {position})")
            }
            91..=93 => {
                // answer the newest `ContextEnding` (or a stale / made-up token)
                let newest = self.ev.lock().iter().rev().find_map(|e| if let PlayerEvent::ContextEnding { token } = e { Some(*token) } else { None });
                let token = if r.chance(0.7) { newest.unwrap_or(0) } else { r.below(50) as u64 };
                let add = ids(r, 4);
                p.extend_context(token, add.clone(), r.chance(0.5).then(|| "Radio".to_string()));
                format!("extend_context({token}, {add:?})")
            }
            94 => {
                p.refresh_current_source();
                "refresh".into()
            }
            95..=96 => {
                self.fault.store(true, Ordering::Release);
                "device fault".into()
            }
            _ => {
                p.sync();
                "sync".into()
            }
        }
    }
}

fn check_state(s: &PlayerState, log: &[String]) {
    let tail = || log.iter().rev().take(25).rev().cloned().collect::<Vec<_>>().join("\n  ");
    assert!(s.position.is_finite() && s.position >= 0.0, "position {} — last commands:\n  {}", s.position, tail());
    assert!(s.duration.is_finite() && s.duration >= 0.0, "duration {}\n  {}", s.duration, tail());
    if s.duration > 0.0 {
        assert!(s.position <= s.duration + 0.25, "position {} past the end {}\n  {}", s.position, s.duration, tail());
    }
    assert!((0.0..=1.0).contains(&s.volume), "volume {}\n  {}", s.volume, tail());
    if let Some(c) = &s.context {
        assert!(!c.track_ids.is_empty() && c.index < c.track_ids.len(), "context index {} of {}\n  {}", c.index, c.track_ids.len(), tail());
    }
    match s.status {
        S::Stopped => assert!(s.output.is_none() && !s.loading, "stopped with output {:?} / loading {}\n  {}", s.output, s.loading, tail()),
        S::Playing => {
            assert!(s.track_id.is_some(), "playing without a track\n  {}", tail());
            assert!(s.loading || s.output.is_some(), "playing without a device and not loading\n  {}", tail());
        }
        S::Paused => assert!(s.track_id.is_some() && !s.loading, "paused: track {:?} loading {}\n  {}", s.track_id, s.loading, tail()),
    }
}

fn soak(seed: u64, steps: usize, device_rate: Option<u32>) {
    let mut r = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
    let mut k = soak_player(&format!("soak{seed}"), device_rate);
    let mut log: Vec<String> = Vec::new();
    let t0 = Instant::now();
    for i in 0..steps {
        let what = k.step(&mut r);
        log.push(format!("#{i} {what}"));
        // mostly back to back; sometimes let things play / tracks end by themselves
        match r.below(100) {
            0..=69 => {}
            70..=93 => std::thread::sleep(Duration::from_millis(1 + r.below(3) as u64)),
            _ => std::thread::sleep(Duration::from_millis(20 + r.below(60) as u64)),
        }
        if i % 40 == 39 {
            let tail = || log.iter().rev().take(25).rev().cloned().collect::<Vec<_>>().join("\n  ");
            assert!(k.p.is_alive(), "engine died — last commands:\n  {}", tail());
            assert!(k.p.is_responsive(Duration::from_secs(20)), "engine thread stuck (deadlock?) — last commands:\n  {}", tail());
            check_state(&k.p.state(), &log);
            let panics = k.panics();
            assert!(panics.is_empty(), "panic on an engine thread: {panics:?} — last commands:\n  {}", tail());
        }
    }
    let tail = || log.iter().rev().take(25).rev().cloned().collect::<Vec<_>>().join("\n  ");
    // A consistent end: everything stops, the device is released, nothing is pending.
    k.p.stop();
    k.p.sync();
    assert!(k.p.is_responsive(Duration::from_secs(20)), "engine thread stuck after the run\n  {}", tail());
    let s = k.p.state();
    assert_eq!((s.status, s.loading, s.output.is_none()), (S::Stopped, false, true), "not cleanly stopped: {s:?}\n  {}", tail());
    assert!(k.panics().is_empty(), "panic on an engine thread: {:?}\n  {}", k.panics(), tail());
    // … and the player still works: a plain track plays from start to end.
    k.audio = AudioSettings::default();
    k.p.set_audio_settings(k.audio.clone());
    k.p.set_repeat(RepeatMode::Off);
    k.p.set_shuffle(false);
    k.p.set_stop_after_current(false);
    k.p.set_queue(Vec::new());
    k.p.set_muted(false);
    k.p.set_volume(1.0);
    k.p.sync();
    let before = k.started().len();
    k.p.play_context(PlayContext { source_id: "end".into(), source_name: "End".into(), track_ids: vec![2], index: 0 });
    let t1 = Instant::now();
    loop {
        let st = k.started();
        let s = k.p.state();
        if st.len() > before && st.last() == Some(&2) && s.status == S::Stopped {
            break;
        }
        assert!(t1.elapsed() < Duration::from_secs(30), "the player no longer plays after the soak: started {:?}, state {s:?}\n  {}", &st[before.min(st.len())..], tail());
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(k.panics().is_empty());
    eprintln!("soak seed {seed}: {steps} commands in {:.1} s, {} tracks started, {} events", t0.elapsed().as_secs_f64(), k.started().len(), k.ev.lock().len());
}

#[test]
fn soak_seed_1_source_rate_device() {
    soak(1, 2000, None);
}

#[test]
fn soak_seed_2_resampling_device() {
    soak(2, 2000, Some(16000));
}

#[test]
fn soak_seed_3_source_rate_device() {
    soak(3, 2000, None);
}

#[test]
fn soak_seed_4_high_rate_device() {
    soak(4, 2000, Some(96000));
}

/// More seeds / longer runs on demand: `RIFF_SOAK_SEEDS=10..40 RIFF_SOAK_STEPS=5000 cargo test -p
/// riff-engine --release soak_many -- --ignored --nocapture`.
#[test]
#[ignore]
fn soak_many() {
    let steps: usize = std::env::var("RIFF_SOAK_STEPS").ok().and_then(|v| v.parse().ok()).unwrap_or(3000);
    let range = std::env::var("RIFF_SOAK_SEEDS").unwrap_or_else(|_| "10..20".into());
    let (a, b) = range.split_once("..").expect("RIFF_SOAK_SEEDS=a..b");
    let (a, b): (u64, u64) = (a.parse().unwrap(), b.parse().unwrap());
    for seed in a..b {
        soak(seed, steps, [None, Some(16000), Some(96000)][(seed % 3) as usize]);
    }
}

// ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq)]
enum Fmt {
    U8,
    I16,
    I24,
    /// IEEE float with samples above full scale, NaN and infinities in it.
    F32,
}

/// A WAV in any of the formats above (plain header ≤ 2 channels, WAVE_FORMAT_EXTENSIBLE above).
fn write_wav(dir: &Path, name: &str, rate: u32, ch: u16, frames: usize, fmt: Fmt) -> PathBuf {
    let bytes = match fmt {
        Fmt::U8 => 1u16,
        Fmt::I16 => 2,
        Fmt::I24 => 3,
        Fmt::F32 => 4,
    };
    let mut data = Vec::with_capacity(frames * ch as usize * bytes as usize);
    for i in 0..frames {
        for c in 0..ch as usize {
            let v = 0.6 * (((i * (3 + c)) % 64) as f32 / 32.0 - 1.0);
            match fmt {
                Fmt::U8 => data.push((128.0 + v * 127.0) as u8),
                Fmt::I16 => data.extend_from_slice(&((v * 32767.0) as i16).to_le_bytes()),
                Fmt::I24 => data.extend_from_slice(&((v * 8_388_607.0) as i32).to_le_bytes()[..3]),
                Fmt::F32 => {
                    let v = match i % 97 {
                        13 => f32::NAN,
                        29 => f32::INFINITY,
                        41 => -3.5,
                        _ => v * 2.2, // above full scale
                    };
                    data.extend_from_slice(&v.to_le_bytes());
                }
            }
        }
    }
    let tag: u16 = if fmt == Fmt::F32 { 3 } else { 1 };
    let block = ch * bytes;
    let mut w = Vec::new();
    w.extend_from_slice(b"RIFF");
    let fmt_len: u32 = if ch > 2 { 40 } else { 16 };
    w.extend_from_slice(&(4 + 8 + fmt_len + 8 + data.len() as u32).to_le_bytes());
    w.extend_from_slice(b"WAVEfmt ");
    w.extend_from_slice(&fmt_len.to_le_bytes());
    w.extend_from_slice(&(if ch > 2 { 0xFFFEu16 } else { tag }).to_le_bytes());
    w.extend_from_slice(&ch.to_le_bytes());
    w.extend_from_slice(&rate.to_le_bytes());
    w.extend_from_slice(&(rate * block as u32).to_le_bytes());
    w.extend_from_slice(&block.to_le_bytes());
    w.extend_from_slice(&(bytes * 8).to_le_bytes());
    if ch > 2 {
        w.extend_from_slice(&22u16.to_le_bytes());
        w.extend_from_slice(&(bytes * 8).to_le_bytes()); // valid bits
        w.extend_from_slice(&(if ch == 6 { 0x3Fu32 } else { (1u32 << ch) - 1 }).to_le_bytes());
        // KSDATAFORMAT_SUBTYPE_PCM / _IEEE_FLOAT
        w.extend_from_slice(&[tag as u8, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xAA, 0, 0x38, 0x9B, 0x71]);
    }
    w.extend_from_slice(b"data");
    w.extend_from_slice(&(data.len() as u32).to_le_bytes());
    w.extend_from_slice(&data);
    let p = dir.join(name);
    std::fs::write(&p, w).unwrap();
    p
}

/// Every source shape through every DSP stage, at the source rate ("exclusive") and resampled to
/// 48 kHz and 192 kHz (shared): it plays, nothing non-finite or above full scale reaches the
/// device, no error is reported.
#[test]
fn every_source_format_plays_through_every_stage() {
    let dir = temp_dir("formats");
    let rates = [8000u32, 11025, 22050, 44100, 48000, 96000, 192000, 384000];
    let fmts = [Fmt::U8, Fmt::I16, Fmt::I24, Fmt::F32];
    let chans = [1u16, 2, 6];
    let mut src = HashMap::new();
    let mut order: Vec<(TrackId, u32, u16, Fmt)> = Vec::new();
    let mut id: TrackId = 0;
    for (ri, &rate) in rates.iter().enumerate() {
        for (ci, &ch) in chans.iter().enumerate() {
            // (every rate with every channel count; the sample formats rotate through them)
            let fmt = fmts[(ri + ci) % fmts.len()];
            id += 1;
            let frames = (rate as usize / 8).max(2000); // 125 ms
            let p = write_wav(&dir, &format!("f{id}.wav"), rate, ch, frames, fmt);
            src.insert(
                id,
                TrackSource {
                    path: p,
                    duration: frames as f64 / rate as f64,
                    rg_track_gain: Some(6.0), // a boost: the limiter has to work
                    auto_eq: Some(AutoEq { bands_db: [4.0, 2.0, 0.0, -2.0, 0.0, 2.0, 0.0, -2.0, 0.0, 3.0], preamp_db: 0.0, fixed: false }),
                    album_id: Some(id),
                    ..Default::default()
                },
            );
            order.push((id, rate, ch, fmt));
        }
    }
    let all: Vec<TrackId> = order.iter().map(|o| o.0).collect();
    for (device_rate, mode) in [(None, OutputMode::Exclusive), (Some(48000), OutputMode::Shared), (Some(192000), OutputMode::Shared)] {
        let cap = Arc::new(Mutex::new(Vec::new()));
        let ev: Arc<Mutex<Vec<PlayerEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let ev2 = ev.clone();
        let p = Player::new(
            Arc::new(Lib { src: src.clone() }),
            Arc::new(move |e| {
                if !matches!(e, PlayerEvent::Viz(_) | PlayerEvent::StateChanged(_)) {
                    ev2.lock().push(e)
                }
            }),
            PlayerOptions {
                backend: OutputBackend::Null(NullConfig { speed: 0.0, rate: device_rate, capture: Some(cap.clone()), ..Default::default() }),
                audio: AudioSettings { mode, replay_gain: ReplayGainMode::Track, rg_prevent_clip: false, ..Default::default() },
                eq: EqState { enabled: true, preamp: 3.0, bands: vec![6.0, 4.0, 2.0, 0.0, -2.0, 0.0, 2.0, 4.0, 6.0, 6.0], preset: "x".into() },
            },
        );
        p.set_volume(1.0);
        p.set_headphone_eq(bundled_profile(DEFAULT_PROFILE).map(|h| h.eq));
        p.set_crossfeed(CrossfeedLevel::Strong);
        p.play_context(PlayContext { source_id: "f".into(), source_name: "F".into(), track_ids: all.clone(), index: 0 });
        let t0 = Instant::now();
        loop {
            let started = ev.lock().iter().filter(|e| matches!(e, PlayerEvent::TrackStarted(_))).count();
            if started == all.len() && p.state().status == S::Stopped {
                break;
            }
            assert!(
                t0.elapsed() < Duration::from_secs(120),
                "device {device_rate:?}: stuck after {started} of {} tracks; state {:?}; events {:?}",
                all.len(),
                p.state(),
                ev.lock().iter().filter(|e| matches!(e, PlayerEvent::Error(_))).collect::<Vec<_>>()
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        let started: Vec<TrackId> = ev.lock().iter().filter_map(|e| if let PlayerEvent::TrackStarted(t) = e { Some(*t) } else { None }).collect();
        assert_eq!(started, all, "device {device_rate:?}: every format played, in order");
        let errors: Vec<String> = ev.lock().iter().filter_map(|e| if let PlayerEvent::Error(e) = e { Some(format!("{e}")) } else { None }).collect();
        assert!(errors.is_empty(), "device {device_rate:?}: {errors:?}");
        let out = cap.lock();
        assert!(out.iter().any(|v| v.abs() > 0.05), "device {device_rate:?}: audio came out");
        let bad = out.iter().filter(|v| !v.is_finite() || v.abs() > 1.0).count();
        assert_eq!(bad, 0, "device {device_rate:?}: {bad} samples non-finite or above full scale");
        drop(out);
        p.shutdown();
    }
}
