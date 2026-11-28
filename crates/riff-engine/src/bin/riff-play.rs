//! riff-play — command-line harness for the engine.
//!
//! ```text
//! riff-play <file> [<file> …] [--start s] [--end s] [--range s:e] [--tail s] [--exclusive]
//!                  [--device <substring>] [--volume 0..1] [--seconds N]
//!                  [--null [--rate R]] [--null-rt [--rate R]] [--peaks] [--viz-dump out.csv]
//!                  [--hp-profile <ParametricEQ.txt | bundled key>] [--hp-strength 0..1] [--hp-bass 0..1]
//!                  [--crossfeed light|medium|strong] [--eq <preset>] [--rg off|track|album|auto]
//!                  [--rg-preamp dB] [--gapless 0|1] [--crossfade ms] [--fake-rg] [--fake-autoeq]
//!                  [--same-album] [--pause-release ms] [--script "t:cmd[=arg];…"] [--log info|debug]
//! riff-play --list-devices
//! riff-play --hp-profile dt770 [--hp-strength s] [--hp-bass b] [--rate R]   (dump only)
//! ```
//! Several files = one context played in order (gapless / crossfade / rate switches between them).
//! `--start` / `--end` cut the first file, `--range s:e` the file named last before it (a CUE
//! range). `--tail s` starts the first track `s` seconds before its end (via a session restore).
//!
//! `--hp-profile` prints the parsed filters, the effective (strength-scaled) correction curve at
//! 1/3-octave points and the automatic headroom; with a file it also plays through the correction.
//! `dt770` = the bundled DT 770 PRO profile (oratory1990); other bundled keys see `dsp::headphone::BUNDLED`.
//! `--viz-dump out.csv` decodes offline, feeds the visualizer `Analyzer` exactly like the viz thread does
//! (60 Hz frames) and writes `t,b0..b35,peakL,peakR,rmsL,rmsR,onset,onsetLow` rows (`t` = the heard time the
//! app shows that frame at), then prints distribution stats.
//! `--null`  decode + DSP into a null sink as fast as possible; prints decode-only and pipeline speed.
//! `--null-rt` a null sink paced at real time (dry runs of a `--script` without a device).
//! `--peaks` prints waveform (1024 peaks) compute time.
//! Otherwise plays through WASAPI (shared by default) and prints the actual OutputInfo.
//!
//! **Hardware verification** (`--script`): timed commands, seconds after playback started —
//! `pause play toggle stop next prev seek=S vol=V mute=0|1 eq=off|<preset> hp=on|off
//! hpstrength=S,B xfeed=off|light|medium|strong autoeq=on|off autoeqstrength=X rg=<mode>
//! rgpreamp=dB gapless=0|1 crossfade=ms mode=shared|exclusive repeat=off|all|one sac=0|1
//! shuffle=0|1 viz=0|1 fault release=ms stats ping expect=playing|paused|stopped
//! expectout=open|none storm=<kind>,<count>,<ms>` (kinds: `seek next prev nextprev pauseplay
//! vol mute eq hp xfeed`). While it runs the tool reports: every state change and engine event
//! with a timestamp, how fast each command was acknowledged and when audio followed, the drift of
//! the reported position against the wall clock, silent gaps, track-boundary gaps, underruns and
//! the device-callback timing (`Player::render_stats`). A failed `expect` / an unanswered command
//! ends with exit code 1.
//!
//! Safety caps for unattended runs (environment): `RIFF_PLAY_VOLUME_CAP=0.01` clamps every
//! volume this tool sets; `RIFF_PLAY_MAX_SECONDS=8` ends the process after that long, whatever
//! the engine is doing.

use riff_core::{
    AudioSettings, CrossfeedLevel, EqState, OutputMode, PlayContext, PlaybackStatus, PlayerState, RepeatMode, ReplayGainMode, TrackId,
};
use riff_engine::{
    compute_peaks, list_output_devices, open_decoder, AutoEq, EventSink, NullConfig, OutputBackend, ParametricEq, Player, PlayerEvent,
    PlayerOptions, SourceInfo, TrackSource,
};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

#[derive(Clone)]
struct Src {
    path: PathBuf,
    start: f64,
    end: Option<f64>,
}

struct Args {
    files: Vec<Src>,
    start: f64,
    end: Option<f64>,
    tail: Option<f64>,
    exclusive: bool,
    device: Option<String>,
    volume: f32,
    seconds: Option<f64>,
    null: bool,
    null_rt: bool,
    rate: Option<u32>,
    peaks: bool,
    list: bool,
    viz_dump: Option<PathBuf>,
    hp_profile: Option<String>,
    hp_strength: f32,
    hp_bass: f32,
    crossfeed: CrossfeedLevel,
    eq: Option<String>,
    rg: ReplayGainMode,
    rg_preamp: f32,
    gapless: bool,
    crossfade_ms: u32,
    fake_rg: bool,
    fake_autoeq: bool,
    same_album: bool,
    pause_release_ms: Option<u64>,
    script: Vec<(f64, Act)>,
    log: log::LevelFilter,
}

/// One scripted action.
#[derive(Clone, Debug)]
enum Act {
    Pause,
    Play,
    Toggle,
    Stop,
    Next,
    Prev,
    Seek(f64),
    Vol(f32),
    Mute(bool),
    Eq(String),
    Hp(bool),
    HpStrength(f32, f32),
    Xfeed(CrossfeedLevel),
    AutoEq(bool),
    AutoEqStrength(f32),
    Rg(ReplayGainMode),
    RgPreamp(f32),
    Gapless(bool),
    Crossfade(u32),
    Mode(OutputMode),
    Repeat(RepeatMode),
    StopAfterCurrent(bool),
    Shuffle(bool),
    Viz(bool),
    Fault,
    Release(u64),
    Stats,
    Ping,
    Expect(PlaybackStatus),
    ExpectOut(bool),
    /// After a storm: wait until audio flows again and report how long it took.
    Settle,
}

fn parse_xfeed(s: &str) -> Result<CrossfeedLevel, String> {
    Ok(match s {
        "off" => CrossfeedLevel::Off,
        "light" => CrossfeedLevel::Light,
        "medium" => CrossfeedLevel::Medium,
        "strong" => CrossfeedLevel::Strong,
        _ => return Err("bad crossfeed level (off|light|medium|strong)".into()),
    })
}

fn parse_rg(s: &str) -> Result<ReplayGainMode, String> {
    Ok(match s {
        "off" => ReplayGainMode::Off,
        "track" => ReplayGainMode::Track,
        "album" => ReplayGainMode::Album,
        "auto" => ReplayGainMode::Auto,
        _ => return Err("bad ReplayGain mode (off|track|album|auto)".into()),
    })
}

fn parse_bool(s: &str) -> Result<bool, String> {
    match s {
        "1" | "on" | "true" => Ok(true),
        "0" | "off" | "false" => Ok(false),
        _ => Err(format!("bad switch '{s}' (0|1)")),
    }
}

fn num<T: std::str::FromStr>(s: &str, what: &str) -> Result<T, String> {
    s.trim().parse().map_err(|_| format!("bad {what} '{s}'"))
}

/// `"0.5:pause;1:seek=30;2:storm=seek,20,2000"` → timed actions (storms are expanded).
fn parse_script(s: &str) -> Result<Vec<(f64, Act)>, String> {
    let mut out: Vec<(f64, Act)> = Vec::new();
    for part in s.split(';').map(str::trim).filter(|p| !p.is_empty()) {
        let (t, cmd) = part.split_once(':').ok_or(format!("script item '{part}' needs t:cmd"))?;
        let t: f64 = num(t, "script time")?;
        let (name, arg) = cmd.split_once('=').map_or((cmd, ""), |(n, a)| (n, a));
        let act = match name.trim() {
            "pause" => Act::Pause,
            "play" => Act::Play,
            "toggle" => Act::Toggle,
            "stop" => Act::Stop,
            "next" => Act::Next,
            "prev" => Act::Prev,
            "seek" => Act::Seek(num(arg, "seek position")?),
            "vol" => Act::Vol(num(arg, "volume")?),
            "mute" => Act::Mute(parse_bool(arg)?),
            "eq" => Act::Eq(arg.to_string()),
            "hp" => Act::Hp(parse_bool(arg)?),
            "hpstrength" => {
                let (a, b) = arg.split_once(',').ok_or("hpstrength needs S,B")?;
                Act::HpStrength(num(a, "strength")?, num(b, "bass strength")?)
            }
            "xfeed" => Act::Xfeed(parse_xfeed(arg)?),
            "autoeq" => Act::AutoEq(parse_bool(arg)?),
            "autoeqstrength" => Act::AutoEqStrength(num(arg, "strength")?),
            "rg" => Act::Rg(parse_rg(arg)?),
            "rgpreamp" => Act::RgPreamp(num(arg, "preamp")?),
            "gapless" => Act::Gapless(parse_bool(arg)?),
            "crossfade" => Act::Crossfade(num(arg, "crossfade ms")?),
            "mode" => Act::Mode(match arg {
                "shared" => OutputMode::Shared,
                "exclusive" => OutputMode::Exclusive,
                _ => return Err("mode=shared|exclusive".into()),
            }),
            "repeat" => Act::Repeat(match arg {
                "off" => RepeatMode::Off,
                "all" => RepeatMode::All,
                "one" => RepeatMode::One,
                _ => return Err("repeat=off|all|one".into()),
            }),
            "sac" => Act::StopAfterCurrent(parse_bool(arg)?),
            "shuffle" => Act::Shuffle(parse_bool(arg)?),
            "viz" => Act::Viz(parse_bool(arg)?),
            "fault" => Act::Fault,
            "release" => Act::Release(num(arg, "release ms")?),
            "stats" => Act::Stats,
            "ping" => Act::Ping,
            "expect" => Act::Expect(match arg {
                "playing" => PlaybackStatus::Playing,
                "paused" => PlaybackStatus::Paused,
                "stopped" => PlaybackStatus::Stopped,
                _ => return Err("expect=playing|paused|stopped".into()),
            }),
            "expectout" => Act::ExpectOut(match arg {
                "open" => true,
                "none" => false,
                _ => return Err("expectout=open|none".into()),
            }),
            "storm" => {
                let f: Vec<&str> = arg.split(',').collect();
                if f.len() != 3 {
                    return Err("storm=<kind>,<count>,<ms>".into());
                }
                let (count, ms): (usize, f64) = (num(f[1], "storm count")?, num(f[2], "storm ms")?);
                const PRESETS: [&str; 5] = ["Rock", "off", "Bass Boost", "Vocal", "Flat"];
                const LEVELS: [CrossfeedLevel; 4] = [CrossfeedLevel::Light, CrossfeedLevel::Strong, CrossfeedLevel::Off, CrossfeedLevel::Medium];
                for k in 0..count {
                    let at = t + ms / 1000.0 * k as f64 / count.max(1) as f64;
                    let a = match f[0] {
                        "seek" => Act::Seek(10.0 + ((k * 37) % 100) as f64),
                        "next" => Act::Next,
                        "prev" => Act::Prev,
                        "nextprev" => [Act::Next, Act::Prev][k % 2].clone(),
                        "pauseplay" => [Act::Pause, Act::Play][k % 2].clone(),
                        "vol" => Act::Vol([1.0, 0.0, 0.5, 0.25, 0.75][k % 5]), // × the volume cap
                        "mute" => Act::Mute(k % 2 == 0),
                        "eq" => Act::Eq(PRESETS[k % PRESETS.len()].into()),
                        "hp" => Act::Hp(k % 2 == 0),
                        "xfeed" => Act::Xfeed(LEVELS[k % LEVELS.len()]),
                        k => return Err(format!("unknown storm kind '{k}'")),
                    };
                    out.push((at, a));
                }
                out.push((t + ms / 1000.0, Act::Ping));
                if matches!(f[0], "seek" | "next" | "prev" | "nextprev" | "pauseplay") {
                    out.push((t + ms / 1000.0, Act::Settle));
                }
                continue;
            }
            other => return Err(format!("unknown script command '{other}'")),
        };
        out.push((t, act));
    }
    out.sort_by(|a, b| a.0.total_cmp(&b.0));
    Ok(out)
}

fn parse() -> Result<Args, String> {
    let mut a = Args {
        files: Vec::new(),
        start: 0.0,
        end: None,
        tail: None,
        exclusive: false,
        device: None,
        volume: 1.0,
        seconds: None,
        null: false,
        null_rt: false,
        rate: None,
        peaks: false,
        list: false,
        viz_dump: None,
        hp_profile: None,
        hp_strength: 1.0,
        hp_bass: 1.0,
        crossfeed: CrossfeedLevel::Off,
        eq: None,
        rg: ReplayGainMode::Off,
        rg_preamp: 0.0,
        gapless: true,
        crossfade_ms: 0,
        fake_rg: false,
        fake_autoeq: false,
        same_album: false,
        pause_release_ms: None,
        script: Vec::new(),
        log: log::LevelFilter::Off,
    };
    let mut it = std::env::args().skip(1);
    while let Some(x) = it.next() {
        let mut val = |name: &str| it.next().ok_or(format!("{name} needs a value"));
        match x.as_str() {
            "--start" => a.start = num(&val("--start")?, "--start")?,
            "--end" => a.end = Some(num(&val("--end")?, "--end")?),
            "--range" => {
                let v = val("--range")?;
                let (s, e) = v.split_once(':').ok_or("--range needs start:end (end may be empty)")?;
                let f = a.files.last_mut().ok_or("--range must follow a file")?;
                f.start = num(s, "--range start")?;
                f.end = if e.trim().is_empty() { None } else { Some(num(e, "--range end")?) };
            }
            "--tail" => a.tail = Some(num(&val("--tail")?, "--tail")?),
            "--exclusive" => a.exclusive = true,
            "--device" => a.device = Some(val("--device")?),
            "--volume" => a.volume = num(&val("--volume")?, "--volume")?,
            "--seconds" => a.seconds = Some(num(&val("--seconds")?, "--seconds")?),
            "--rate" => a.rate = Some(num(&val("--rate")?, "--rate")?),
            "--null" => a.null = true,
            "--null-rt" => a.null_rt = true,
            "--peaks" => a.peaks = true,
            "--viz-dump" => a.viz_dump = Some(PathBuf::from(val("--viz-dump")?)),
            "--list-devices" => a.list = true,
            "--hp-profile" => a.hp_profile = Some(val("--hp-profile")?),
            "--hp-strength" => a.hp_strength = num(&val("--hp-strength")?, "--hp-strength")?,
            "--hp-bass" => a.hp_bass = num(&val("--hp-bass")?, "--hp-bass")?,
            "--crossfeed" => a.crossfeed = parse_xfeed(&val("--crossfeed")?)?,
            "--eq" => a.eq = Some(val("--eq")?),
            "--rg" => a.rg = parse_rg(&val("--rg")?)?,
            "--rg-preamp" => a.rg_preamp = num(&val("--rg-preamp")?, "--rg-preamp")?,
            "--gapless" => a.gapless = parse_bool(&val("--gapless")?)?,
            "--crossfade" => a.crossfade_ms = num(&val("--crossfade")?, "--crossfade")?,
            "--fake-rg" => a.fake_rg = true,
            "--fake-autoeq" => a.fake_autoeq = true,
            "--same-album" => a.same_album = true,
            "--pause-release" => a.pause_release_ms = Some(num(&val("--pause-release")?, "--pause-release")?),
            "--script" => a.script = parse_script(&val("--script")?)?,
            "--log" => {
                a.log = match val("--log")?.as_str() {
                    "debug" => log::LevelFilter::Debug,
                    "info" => log::LevelFilter::Info,
                    "warn" => log::LevelFilter::Warn,
                    _ => return Err("bad --log (warn|info|debug)".into()),
                }
            }
            "-h" | "--help" => return Err(String::new()),
            f if !f.starts_with("--") => a.files.push(Src { path: PathBuf::from(f), start: 0.0, end: None }),
            f => return Err(format!("unknown option {f}")),
        }
    }
    if let Some(f) = a.files.first_mut() {
        if a.start > 0.0 {
            f.start = a.start;
        }
        if a.end.is_some() {
            f.end = a.end;
        }
    }
    Ok(a)
}

const USAGE: &str = "usage: riff-play <file> [<file> …] [--start s] [--end s] [--range s:e] [--tail s] [--exclusive] [--device <substring>] [--volume 0..1] [--seconds N] [--null | --null-rt [--rate R]] [--peaks] [--hp-profile <file|dt770> [--hp-strength s] [--hp-bass b]] [--crossfeed light|medium|strong] [--eq <preset>] [--rg off|track|album|auto] [--rg-preamp dB] [--gapless 0|1] [--crossfade ms] [--fake-rg] [--fake-autoeq] [--same-album] [--pause-release ms] [--script \"t:cmd[=arg];…\"] [--log warn|info|debug]\n       riff-play --list-devices\n       riff-play --hp-profile <file|dt770> [--hp-strength s] [--hp-bass b] [--rate R]\n(script commands: see the head of src/bin/riff-play.rs)";

static T0: OnceLock<Instant> = OnceLock::new();

/// Seconds since the process started (every report line carries it).
fn now_s() -> f64 {
    T0.get_or_init(Instant::now).elapsed().as_secs_f64()
}

macro_rules! say {
    ($($t:tt)*) => { println!("[{:8.3}] {}", now_s(), format!($($t)*)) };
}

struct StderrLog;

impl log::Log for StderrLog {
    fn enabled(&self, _: &log::Metadata) -> bool {
        true
    }
    fn log(&self, r: &log::Record) {
        // stdout: one ordered transcript together with the tool's own lines
        println!("[{:8.3}] log {:<5} {}", now_s(), r.level(), r.args());
    }
    fn flush(&self) {}
}

/// `RIFF_PLAY_VOLUME_CAP`: every volume this tool sets is clamped to it (unattended runs).
fn volume_cap() -> f32 {
    std::env::var("RIFF_PLAY_VOLUME_CAP").ok().and_then(|v| v.parse::<f32>().ok()).filter(|v| v.is_finite()).map_or(1.0, |v| v.clamp(0.0, 1.0))
}

fn main() {
    now_s();
    let a = match parse() {
        Ok(a) => a,
        Err(e) => {
            if !e.is_empty() {
                eprintln!("{e}");
            }
            eprintln!("{USAGE}");
            std::process::exit(2);
        }
    };
    if a.log != log::LevelFilter::Off {
        static LOG: StderrLog = StderrLog;
        let _ = log::set_logger(&LOG);
        log::set_max_level(a.log);
    }
    // Unattended runs: the process ends after this long whatever happens (a hung engine with an
    // open device would otherwise keep playing).
    if let Some(max) = std::env::var("RIFF_PLAY_MAX_SECONDS").ok().and_then(|v| v.parse::<f64>().ok()).filter(|v| *v > 0.0) {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs_f64(max));
            println!("[{:8.3}] RIFF_PLAY_MAX_SECONDS ({max} s) reached — exiting", now_s());
            std::process::exit(3);
        });
    }
    if a.list {
        let t = Instant::now();
        let devs = list_output_devices();
        println!("{} output device(s) ({} ms):", devs.len(), t.elapsed().as_millis());
        for d in devs {
            println!(
                "  {} {}\n      id: {}\n      exclusive rates: {:?}",
                if d.is_default { "*" } else { " " },
                d.name,
                d.id,
                d.exclusive_rates
            );
        }
        return;
    }
    let hp = match a.hp_profile.as_deref().map(|p| hp_dump(p, &a)) {
        Some(Ok(eq)) => Some(eq),
        Some(Err(e)) => {
            eprintln!("error: {e:#}");
            std::process::exit(1);
        }
        None => None,
    };
    if a.files.is_empty() {
        if hp.is_some() {
            return; // dump only
        }
        eprintln!("{USAGE}");
        std::process::exit(2);
    }
    match run(&a, hp) {
        Ok(true) => {}
        Ok(false) => std::process::exit(1),
        Err(e) => {
            eprintln!("error: {e:#}");
            std::process::exit(1);
        }
    }
}

/// Load a headphone profile (file or bundled key) and print its effective correction curve.
fn hp_dump(p: &str, a: &Args) -> anyhow::Result<riff_engine::ParametricEq> {
    use riff_engine::dsp::headphone::{bundled_profile, correction, parse_apo, response_db, scaled_filters, HpParams, BUNDLED, DEFAULT_PROFILE};
    let key = if p.eq_ignore_ascii_case("dt770") { DEFAULT_PROFILE } else { p };
    let (name, eq) = match bundled_profile(key) {
        Some(b) => (format!("{} ({}, bundled)", b.name, b.source), b.eq),
        None if std::path::Path::new(p).is_file() => (p.to_string(), parse_apo(&std::fs::read_to_string(p)?)?),
        None => anyhow::bail!(
            "{p}: not a file and not a bundled profile ({})",
            BUNDLED.iter().map(|b| b.key).collect::<Vec<_>>().join(", ")
        ),
    };
    let fs = a.rate.unwrap_or(48000) as f64;
    let filters = scaled_filters(&eq, a.hp_strength, a.hp_bass);
    println!("headphone profile: {name}");
    println!("  profile preamp {:+.1} dB, {} filters (strength {:.0}%, bass {:.0}%):", eq.preamp_db, eq.filters.len(), a.hp_strength * 100.0, a.hp_bass * 100.0);
    for (f, s) in eq.filters.iter().zip(&filters) {
        println!("    {:<9?} {:>7.0} Hz  Q {:>4.2}  {:+5.1} dB → {:+5.2} dB", f.kind, f.freq_hz, f.q, f.gain_db, s.gain_db);
    }
    let corr = correction(&HpParams::from_filters(&filters, fs), None, fs);
    println!("  max boost {:+.2} dB → automatic headroom {:+.2} dB (at {fs} Hz)", corr.peak_db, corr.headroom_db);
    let freqs: Vec<f64> = (0..31).map(|i| 20.0 * 2f64.powf(i as f64 / 3.0)).filter(|f| *f <= 20500.0).collect();
    let r = response_db(&filters, &freqs, fs);
    println!("  effective curve (incl. headroom):");
    for (f, db) in freqs.iter().zip(r) {
        let net = db + corr.headroom_db as f64;
        let bar = "#".repeat(((net + 15.0).max(0.0) * 2.0) as usize);
        println!("    {:>6.0} Hz {:+6.2} dB  {bar}", f, net);
    }
    Ok(eq)
}

fn eq_state(name: &str) -> anyhow::Result<EqState> {
    if name.eq_ignore_ascii_case("off") {
        return Ok(EqState::default());
    }
    let (n, bands) = riff_engine::dsp::EQ_PRESETS
        .iter()
        .find(|(n, _)| n.eq_ignore_ascii_case(name))
        .ok_or_else(|| anyhow::anyhow!("unknown EQ preset '{name}' ({})", riff_engine::dsp::EQ_PRESETS.iter().map(|p| p.0).collect::<Vec<_>>().join(", ")))?;
    Ok(EqState { enabled: true, preamp: 0.0, bands: bands.to_vec(), preset: (*n).into() })
}

fn out_line(s: &PlayerState) -> String {
    match &s.output {
        Some(o) => format!("{} | {:?} | {} Hz | {} bit | bitPerfect={}", o.device_name, o.mode, o.sample_rate, o.bit_depth, o.bit_perfect),
        None => "none".into(),
    }
}

/// Would this source be bit-perfect on the open device with every DSP stage at unity? (The
/// engine's flag also needs volume 1.0 — which an unattended whisper-level run cannot use.)
fn format_exact(info: &SourceInfo, s: &PlayerState) -> Option<bool> {
    let o = s.output.as_ref()?;
    Some(o.mode == OutputMode::Exclusive && info.exact && info.sample_rate == o.sample_rate && info.bits.is_none_or(|b| b <= o.bit_depth.min(24)))
}

/// CPU time (user + kernel) this process has used so far, seconds.
fn process_cpu_secs() -> f64 {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::Foundation::FILETIME;
        use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
        let (mut c, mut e, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        if GetProcessTimes(GetCurrentProcess(), &mut c, &mut e, &mut k, &mut u).is_ok() {
            let t = |f: FILETIME| ((f.dwHighDateTime as u64) << 32 | f.dwLowDateTime as u64) as f64 / 1e7;
            return t(k) + t(u);
        }
    }
    0.0
}

fn print_stats(player: &Player) {
    let r = player.render_stats();
    let (ev, fr) = player.underruns();
    let ms = |frames: u32| if r.sample_rate > 0 { frames as f64 * 1000.0 / r.sample_rate as f64 } else { 0.0 };
    say!(
        "stats: underruns {ev} ({fr} frames) | callbacks {} p50 {:.0} µs p99 {:.0} µs max {:.0} µs | max wake-up gap {:.1} ms, late {} | buffer {} fr ({:.1} ms), period {} fr ({:.1} ms), device latency {:.1} ms",
        r.callbacks,
        r.p50_us,
        r.p99_us,
        r.max_us,
        r.max_gap_ms,
        r.late_wakeups,
        r.buffer_frames,
        ms(r.buffer_frames),
        r.period_frames,
        ms(r.period_frames),
        ms(r.latency_frames),
    );
}

/// A command waiting for its effect to show up in the player state.
struct Watch {
    label: String,
    sent: Instant,
    /// The state reflects the command.
    ack: Box<dyn Fn(&PlayerState) -> bool>,
    acked: Option<Duration>,
    /// Also wait for audio to flow (position advancing).
    audio: bool,
    /// Missing the 3 s deadline is a failure (`expect`), not just a note.
    strict: bool,
}

/// Observes `Player::state()` every tick: command latencies, position drift, silent gaps,
/// track-boundary gaps.
struct Monitor {
    watches: Vec<Watch>,
    superseded: u32,
    failed: bool,
    /// (time, position, track, duration) of the last sample at which the position advanced.
    last_adv: Option<(f64, f64, Option<TrackId>, f64)>,
    last: Option<(f64, f64, Option<TrackId>, PlaybackStatus)>,
    /// Steady playback segment: (t0, pos0, min err, max err, samples, last err).
    seg: Option<(f64, f64, f64, f64, u32, f64)>,
    worst_drift_ms: f64,
    /// No drift bookkeeping before this time (a command just went out).
    quiet_until: f64,
    /// Playing but the position stands still since …
    stall_since: Option<f64>,
    /// Time of the last transport command (boundaries / silences right after one are its doing).
    last_transport: f64,
    first_audio: bool,
    out_sig: String,
    status_sig: String,
    underruns: (u64, u64),
}

impl Monitor {
    fn new() -> Monitor {
        Monitor {
            watches: Vec::new(),
            superseded: 0,
            failed: false,
            last_adv: None,
            last: None,
            seg: None,
            worst_drift_ms: 0.0,
            quiet_until: 0.0,
            stall_since: None,
            last_transport: f64::NEG_INFINITY,
            first_audio: false,
            out_sig: String::new(),
            status_sig: String::new(),
            underruns: (0, 0),
        }
    }

    fn end_segment(&mut self, t: f64) {
        if let Some((t0, _, lo, hi, n, last)) = self.seg.take() {
            if n >= 100 {
                let len = t - t0;
                // Long segments: where the error ended up — the device clock against the system
                // clock (a USB DAC runs on its own crystal), as a rate.
                let trend = if len >= 20.0 { format!(", at the end {:+.1} ms ({:+.0} ppm)", last * 1000.0, last / len * 1e6) } else { String::new() };
                say!("  steady {len:.2} s: position vs wall clock {:+.1} … {:+.1} ms{trend}", lo * 1000.0, hi * 1000.0);
                self.worst_drift_ms = self.worst_drift_ms.max(lo.abs().max(hi.abs()) * 1000.0);
            }
        }
    }

    /// A command went out at time `t`: pending transport watches are superseded when `transport`.
    fn command(&mut self, t: f64, transport: bool) {
        self.end_segment(t);
        self.quiet_until = t + 0.25;
        if transport {
            self.last_transport = t;
            let before = self.watches.len();
            self.watches.retain(|w| w.strict);
            self.superseded += (before - self.watches.len()) as u32;
        }
    }

    fn watch(&mut self, label: impl Into<String>, audio: bool, strict: bool, ack: impl Fn(&PlayerState) -> bool + 'static) {
        self.watches.push(Watch { label: label.into(), sent: Instant::now(), ack: Box::new(ack), acked: None, audio, strict });
    }

    fn update(&mut self, t: f64, s: &PlayerState, infos: &[SourceInfo], underruns: (u64, u64)) {
        if underruns != self.underruns {
            say!("  UNDERRUN: {} event(s), {} frames of silence so far (track {:?} @ {:.2} s)", underruns.0, underruns.1, s.track_id, s.position);
            self.underruns = underruns;
        }
        // state / output changes
        let status_sig = format!("{:?} track {:?}{}{}", s.status, s.track_id, if s.loading { " (loading)" } else { "" }, s.last_error.as_ref().map_or(String::new(), |e| format!(" error[{:?}]: {e}", s.last_error_kind)));
        if status_sig != self.status_sig {
            say!("state: {status_sig} @ {:.3} s", s.position);
            self.status_sig = status_sig;
        }
        let out_sig = out_line(s);
        if out_sig != self.out_sig {
            let exact = s.track_id.and_then(|id| infos.get(id as usize - 1)).and_then(|i| format_exact(i, s));
            say!("output: {out_sig}{}", exact.map_or(String::new(), |e| format!(" | format bit-exact for this source: {e}")));
            self.out_sig = out_sig;
        }
        let playing = s.status == PlaybackStatus::Playing && !s.loading;
        let advanced = self.last.is_some_and(|(_, p, tr, st)| st == PlaybackStatus::Playing && tr == s.track_id && s.position > p && s.position - p <= 0.25) && playing;
        // command watches
        let mut k = 0;
        while k < self.watches.len() {
            let w = &mut self.watches[k];
            let mut fresh = false;
            if w.acked.is_none() && (w.ack)(s) {
                w.acked = Some(w.sent.elapsed());
                fresh = true; // (a position jump in this very sample is the command, not audio)
            }
            let done = match (w.acked, w.audio) {
                (Some(a), false) => {
                    say!("  ↳ {}: state after {:.1} ms", w.label, a.as_secs_f64() * 1000.0);
                    true
                }
                (Some(a), true) if advanced && !fresh => {
                    say!("  ↳ {}: state after {:.1} ms, audio after {:.0} ms", w.label, a.as_secs_f64() * 1000.0, w.sent.elapsed().as_secs_f64() * 1000.0);
                    true
                }
                _ if w.sent.elapsed() > Duration::from_secs(3) => {
                    say!("  ↳ {}: NOT reached within 3 s{} (state: {:?}, loading {}, pos {:.2})", w.label, if w.strict { " — FAIL" } else { "" }, s.status, s.loading, s.position);
                    if w.strict || w.acked.is_none() {
                        self.failed = true;
                    }
                    true
                }
                _ => false,
            };
            if done {
                self.watches.remove(k);
            } else {
                k += 1;
            }
        }
        // silent gaps while "playing"
        let natural = t - self.last_transport > 1.0;
        if playing && !advanced {
            self.stall_since.get_or_insert(t);
        }
        if advanced {
            if !self.first_audio {
                self.first_audio = true;
                say!("first audio at {:.3} s of track {:?}", s.position, s.track_id);
            }
            if let Some(since) = self.stall_since.take() {
                let ms = (t - since) * 1000.0;
                if ms >= 25.0 && natural {
                    say!("  silence: position stood still for {ms:.0} ms (track {:?} @ {:.2} s)", s.track_id, s.position);
                }
            }
            // natural track boundary: gap between the end of one track and the start of the next
            if let Some((ta, pa, tra, dura)) = self.last_adv {
                if tra != s.track_id && natural && dura > 0.0 {
                    let gap = (t - ta) - ((dura - pa) + s.position);
                    say!("  boundary {:?} → {:?}: gap {:+.0} ms (negative = overlap / crossfade)", tra, s.track_id, gap * 1000.0);
                }
            }
            self.last_adv = Some((t, s.position, s.track_id, s.duration));
        } else if !playing {
            self.stall_since = None;
        }
        // drift of the reported position against the wall clock
        let same_track = self.last.is_some_and(|(_, _, tr, _)| tr == s.track_id);
        if advanced && same_track && t >= self.quiet_until {
            match self.seg.as_mut() {
                None => self.seg = Some((t, s.position, 0.0, 0.0, 1, 0.0)),
                Some((t0, p0, lo, hi, n, last)) => {
                    let e = (s.position - *p0) - (t - *t0);
                    if e.abs() > 0.2 {
                        self.end_segment(t); // a jump (seek / boundary), not drift
                    } else {
                        *lo = lo.min(e);
                        *hi = hi.max(e);
                        *n += 1;
                        *last = e;
                    }
                }
            }
        } else if !playing || !same_track {
            self.end_segment(t);
        }
        self.last = Some((t, s.position, s.track_id, s.status));
    }
}

fn run(a: &Args, hp: Option<ParametricEq>) -> anyhow::Result<bool> {
    let file = a.files[0].path.clone();
    // Source info + decode-only speed.
    let t = Instant::now();
    let mut d = open_decoder(&file, a.files[0].start, a.files[0].end)?;
    let open_ms = t.elapsed().as_secs_f64() * 1000.0;
    let info = d.info().clone();
    let describe = |i: &SourceInfo, open_ms: f64| {
        format!(
            "{} {} Hz {} ch {} bit, lossless={} exact={} duration={:.2}s (open {:.1} ms)",
            i.codec,
            i.sample_rate,
            i.channels,
            i.bits.map_or("-".to_string(), |b| b.to_string()),
            i.lossless,
            i.exact,
            i.duration.unwrap_or(0.0),
            open_ms
        )
    };
    println!("source: {}", describe(&info, open_ms));

    if a.peaks {
        let t = Instant::now();
        let p = compute_peaks(&file, a.files[0].start, a.files[0].end, 1024)?;
        let ms = t.elapsed().as_secs_f64() * 1000.0;
        let line: String = p
            .chunks(16)
            .map(|c| {
                let m = c.iter().fold(0f32, |x, &y| x.max(y));
                [' ', '.', ':', '-', '=', '+', '*', '#', '%', '@'][((m * 9.0).round() as usize).min(9)]
            })
            .collect();
        println!("peaks: {} values in {:.1} ms\n[{line}]", p.len(), ms);
        return Ok(true);
    }

    if let Some(out) = &a.viz_dump {
        viz_dump(d, out)?;
        return Ok(true);
    }

    if a.null {
        let t = Instant::now();
        let mut buf = Vec::with_capacity(1 << 16);
        let mut frames = 0usize;
        loop {
            buf.clear();
            if !d.read(&mut buf)? {
                break;
            }
            frames += buf.len() / info.channels;
        }
        let el = t.elapsed().as_secs_f64();
        let audio = frames as f64 / info.sample_rate as f64;
        println!("decode only: {audio:.2}s audio in {:.3}s → {:.0}x realtime", el, audio / el.max(1e-9));
    }
    drop(d);

    // The context: one track per file (ids 1..=n).
    let mut infos = vec![info.clone()];
    for (k, f) in a.files.iter().enumerate().skip(1) {
        let t = Instant::now();
        let d = open_decoder(&f.path, f.start, f.end)?;
        println!("source {}: {}", k + 1, describe(d.info(), t.elapsed().as_secs_f64() * 1000.0));
        infos.push(d.info().clone());
    }
    let sources: Vec<TrackSource> = a
        .files
        .iter()
        .zip(&infos)
        .enumerate()
        .map(|(k, (f, i))| {
            let mut auto = AutoEq::default();
            if a.fake_autoeq {
                // alternating tilt: odd tracks warm, even tracks bright
                let sign = if k % 2 == 0 { 1.0 } else { -1.0 };
                for (b, g) in auto.bands_db.iter_mut().zip([3.0, 2.5, 1.5, 0.5, 0.0, 0.0, -0.5, -1.5, -2.0, -2.5]) {
                    *b = sign * g;
                }
            }
            TrackSource {
                path: f.path.clone(),
                cue_start: (f.start > 0.0 || f.end.is_some()).then_some(f.start),
                cue_end: f.end,
                duration: i.duration.unwrap_or(0.0),
                rg_track_gain: a.fake_rg.then_some(-3.0 - 2.0 * k as f32),
                rg_album_gain: a.fake_rg.then_some(-6.0),
                rg_track_peak: a.fake_rg.then_some(0.95),
                rg_album_peak: a.fake_rg.then_some(0.98),
                album_id: a.same_album.then_some(1),
                auto_eq: a.fake_autoeq.then_some(auto),
            }
        })
        .collect();
    let ids: Vec<TrackId> = (1..=sources.len() as TrackId).collect();

    let device_id = match &a.device {
        Some(sub) => {
            let s = sub.to_lowercase();
            let d = list_output_devices().into_iter().find(|d| d.name.to_lowercase().contains(&s));
            match d {
                Some(d) => {
                    println!("device: {}", d.name);
                    Some(d.id)
                }
                None => anyhow::bail!("no output device matching '{sub}'"),
            }
        }
        None => None,
    };
    let backend = if a.null {
        OutputBackend::Null(NullConfig { speed: 0.0, rate: a.rate, ..Default::default() })
    } else if a.null_rt {
        OutputBackend::Null(NullConfig { speed: 1.0, rate: a.rate, ..Default::default() })
    } else {
        OutputBackend::Wasapi
    };
    let mut audio = AudioSettings {
        device_id,
        mode: if a.exclusive { OutputMode::Exclusive } else { OutputMode::Shared },
        replay_gain: a.rg,
        rg_preamp: a.rg_preamp,
        gapless: a.gapless,
        crossfade_ms: a.crossfade_ms,
        ..Default::default()
    };
    let eq = match &a.eq {
        Some(name) => eq_state(name)?,
        None => EqState::default(),
    };
    let errors = Arc::new(AtomicU32::new(0));
    let errors2 = errors.clone();
    let scripted = !a.script.is_empty();
    let sink: EventSink = Arc::new(move |e| match e {
        PlayerEvent::Error(m) => {
            errors2.fetch_add(1, Ordering::Relaxed);
            println!("[{:8.3}] event Error: {m}", now_s());
        }
        PlayerEvent::TrackStarted(t) => println!("[{:8.3}] event TrackStarted({t})", now_s()),
        PlayerEvent::ContextEnding { token } => println!("[{:8.3}] event ContextEnding({token})", now_s()),
        _ => {}
    });
    let srcs = sources.clone();
    let player = Player::new(
        Arc::new(move |id: TrackId| srcs.get((id as usize).wrapping_sub(1)).cloned()),
        sink,
        PlayerOptions { backend, audio: audio.clone(), eq },
    );
    let cap = volume_cap();
    let volume = a.volume.clamp(0.0, 1.0).min(cap);
    if cap < 1.0 {
        println!("volume cap {cap} (RIFF_PLAY_VOLUME_CAP): playing at volume {volume}");
    }
    player.set_volume(volume);
    // The headphone profile for `--hp-profile` and for `hp=on` in a script.
    let hp_profile: Option<ParametricEq> = hp.clone().or_else(|| {
        use riff_engine::dsp::headphone::{bundled_profile, DEFAULT_PROFILE};
        bundled_profile(DEFAULT_PROFILE).map(|p| p.eq)
    });
    if hp.is_some() {
        player.set_headphone_strength(a.hp_strength, a.hp_bass);
        player.set_headphone_eq(hp);
    }
    player.set_crossfeed(a.crossfeed);
    if let Some(ms) = a.pause_release_ms {
        player.debug_tune(None, Some(Duration::from_millis(ms)), None);
    }
    let ctx = PlayContext { source_id: "cli".into(), source_name: "cli".into(), track_ids: ids.clone(), index: 0 };
    let t0 = Instant::now();
    match a.tail {
        Some(tail) => {
            // Start near the end of the first track: a restored session, then `play`.
            let pos = (sources[0].duration - tail).max(0.0);
            player.restore(PlayerState { track_id: Some(1), position: pos, volume, context: Some(ctx), ..Default::default() });
            player.play();
        }
        None => player.play_context(ctx),
    }
    player.sync();
    let s = player.state();
    let mut mon = Monitor::new();
    say!("started in {:.0} ms", t0.elapsed().as_secs_f64() * 1000.0);
    mon.update(0.0, &s, &infos, player.underruns());
    if s.output.is_none() {
        println!("output: none ({:?} / {:?})", s.last_error_kind, s.last_error);
    }
    let limit = a.seconds;
    let script_end = a.script.last().map_or(0.0, |(t, _)| *t);
    let mut next_act = 0usize;
    let mut last_print = Instant::now();
    let t_play = Instant::now();
    let cpu0 = process_cpu_secs();
    if scripted {
        // The observer must not be the slow part on a busy machine.
        #[cfg(windows)]
        unsafe {
            use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_HIGHEST};
            let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        }
    }
    loop {
        std::thread::sleep(Duration::from_millis(if scripted { 2 } else { 20 }));
        let now = t_play.elapsed().as_secs_f64();
        while next_act < a.script.len() && a.script[next_act].0 <= now {
            let act = a.script[next_act].1.clone();
            next_act += 1;
            exec(&act, now, &player, &mut mon, &mut audio, hp_profile.as_ref(), volume)?;
        }
        let s = player.state();
        mon.update(now, &s, &infos, player.underruns());
        if limit.is_some_and(|l| now >= l) {
            break;
        }
        if scripted {
            // no time limit: the script, then until playback ends (or the last watch is answered)
            if limit.is_none() && now > script_end + 0.5 && s.status != PlaybackStatus::Playing && mon.watches.is_empty() {
                break;
            }
        } else {
            if s.status != PlaybackStatus::Playing {
                break;
            }
            if !a.null && last_print.elapsed() > Duration::from_secs(1) {
                println!("  position {:.2}s", s.position);
                last_print = Instant::now();
            }
        }
    }
    let el = t0.elapsed().as_secs_f64();
    let played = t_play.elapsed().as_secs_f64();
    if !a.null {
        // decoder + resampler + DSP + output + this tool's 2 ms observer loop
        say!("cpu: {:.2} % of one core over {played:.1} s (whole process)", (process_cpu_secs() - cpu0) / played.max(1e-3) * 100.0);
    }
    mon.end_segment(t_play.elapsed().as_secs_f64());
    let pos = player.position();
    let last = player.state();
    print_stats(&player);
    player.stop();
    player.sync();
    if a.null {
        let audio = info.duration.unwrap_or(pos);
        println!("pipeline (decode+DSP → null): {audio:.2}s audio in {el:.3}s → {:.0}x realtime", audio / el.max(1e-9));
    } else {
        // (meaningless for `--null`: the unpaced sink always outruns the decoder)
        let (events, frames) = player.underruns();
        println!("played {el:.2}s (heard position {pos:.2}s, track {:?}, {:?}), underruns: {events} ({frames} frames of silence)", last.track_id, last.status);
    }
    if scripted {
        let unanswered = mon.watches.len();
        println!(
            "summary: errors {} | worst position drift {:.1} ms | superseded commands {} | unanswered {} | {}",
            errors.load(Ordering::Relaxed),
            mon.worst_drift_ms,
            mon.superseded,
            unanswered,
            if mon.failed { "FAILED" } else { "ok" }
        );
    }
    player.shutdown();
    Ok(!mon.failed)
}

/// Run one scripted action and register what to watch for.
fn exec(act: &Act, now: f64, player: &Player, mon: &mut Monitor, audio: &mut AudioSettings, hp: Option<&ParametricEq>, volume: f32) -> anyhow::Result<()> {
    let before = player.state();
    let transport = matches!(act, Act::Pause | Act::Play | Act::Toggle | Act::Stop | Act::Next | Act::Prev | Act::Seek(_) | Act::Mode(_) | Act::Fault);
    if !matches!(act, Act::Stats | Act::Ping | Act::Expect(_) | Act::ExpectOut(_) | Act::Settle) {
        mon.command(now, transport);
        say!("> {act:?}");
    }
    match act {
        Act::Pause => {
            player.pause();
            mon.watch("pause", false, false, |s| s.status == PlaybackStatus::Paused);
        }
        Act::Play => {
            player.play();
            mon.watch("play", true, false, |s| s.status == PlaybackStatus::Playing);
        }
        Act::Toggle => {
            player.toggle_play();
            let was = before.status;
            mon.watch("toggle", false, false, move |s| s.status != was);
        }
        Act::Stop => {
            player.stop();
            mon.watch("stop", false, false, |s| s.status == PlaybackStatus::Stopped);
        }
        Act::Next | Act::Prev => {
            let name = if matches!(act, Act::Next) { "next" } else { "prev" };
            if matches!(act, Act::Next) {
                player.next()
            } else {
                player.prev()
            }
            let (was, pos) = (before.track_id, before.position);
            // (prev > 3 s into a track restarts it; next past the end stops)
            mon.watch(name, true, false, move |s| s.track_id != was || s.position < pos || s.status != PlaybackStatus::Playing);
        }
        Act::Seek(t) => {
            player.seek(*t);
            let t = *t;
            let dur = before.duration;
            mon.watch(format!("seek={t}"), before.status == PlaybackStatus::Playing, false, move |s| {
                let target = if dur > 0.0 { t.min(dur - 0.05) } else { t };
                (s.position - target).abs() < 0.5 || s.position >= target
            });
        }
        Act::Vol(v) => player.set_volume((v.clamp(0.0, 1.0) * volume).min(volume)),
        Act::Mute(m) => player.set_muted(*m),
        Act::Eq(name) => player.set_eq(eq_state(name)?),
        Act::Hp(on) => player.set_headphone_eq(if *on { hp.cloned() } else { None }),
        Act::HpStrength(s, b) => player.set_headphone_strength(*s, *b),
        Act::Xfeed(l) => player.set_crossfeed(*l),
        Act::AutoEq(on) => player.set_auto_eq_enabled(*on),
        Act::AutoEqStrength(s) => player.set_auto_eq_strength(*s),
        Act::Rg(m) => {
            audio.replay_gain = *m;
            player.set_audio_settings(audio.clone());
        }
        Act::RgPreamp(db) => {
            audio.rg_preamp = *db;
            player.set_audio_settings(audio.clone());
        }
        Act::Gapless(g) => {
            audio.gapless = *g;
            player.set_audio_settings(audio.clone());
        }
        Act::Crossfade(ms) => {
            audio.crossfade_ms = *ms;
            player.set_audio_settings(audio.clone());
        }
        Act::Mode(m) => {
            audio.mode = *m;
            player.set_audio_settings(audio.clone());
            let m = *m;
            mon.watch(format!("mode={m:?}"), before.status == PlaybackStatus::Playing, false, move |s| s.output.as_ref().is_some_and(|o| o.mode == m));
        }
        Act::Repeat(r) => player.set_repeat(*r),
        Act::StopAfterCurrent(on) => player.set_stop_after_current(*on),
        Act::Shuffle(on) => player.set_shuffle(*on),
        Act::Viz(on) => player.set_viz_enabled(*on),
        Act::Fault => {
            player.debug_inject_device_fault();
            mon.watch("fault → paused with an error", false, false, |s| s.status == PlaybackStatus::Paused && s.last_error.is_some());
        }
        Act::Release(ms) => player.debug_tune(None, Some(Duration::from_millis(*ms)), None),
        Act::Stats => print_stats(player),
        Act::Ping => {
            let t = Instant::now();
            let ok = player.is_responsive(Duration::from_secs(2));
            say!("ping: engine answered in {:.2} ms{}", t.elapsed().as_secs_f64() * 1000.0, if ok { "" } else { " — NO ANSWER (FAIL)" });
            if !ok {
                mon.failed = true;
            }
        }
        Act::Expect(st) => {
            let st = *st;
            mon.watch(format!("expect={st:?}"), false, true, move |s| s.status == st && !s.loading);
        }
        Act::ExpectOut(open) => {
            let open = *open;
            mon.watch(format!("expectout={}", if open { "open" } else { "none" }), false, true, move |s| s.output.is_some() == open);
        }
        Act::Settle => {
            let st = before.status;
            mon.watch("settled after the storm", st == PlaybackStatus::Playing, false, move |s| !s.loading);
        }
    }
    Ok(())
}

/// Offline visualizer analysis: decode → Analyzer at 60 Hz → CSV + summary stats.
fn viz_dump(mut d: Box<dyn riff_engine::Decoder>, out: &std::path::Path) -> anyhow::Result<()> {
    use riff_engine::viz::{Analyzer, BANDS};
    use std::io::Write;
    let info = d.info().clone();
    let ch = info.channels.max(1);
    let rate = info.sample_rate;
    let mut an = Analyzer::new(rate);
    let mut w = std::io::BufWriter::new(std::fs::File::create(out)?);
    write!(w, "t")?;
    for i in 0..BANDS {
        write!(w, ",b{i}")?;
    }
    writeln!(w, ",peakL,peakR,rmsL,rmsR,onset,onsetLow")?;
    let mut frames: Vec<riff_core::VizFrame> = Vec::new();
    let mut buf = Vec::with_capacity(1 << 16);
    let mut n = 0u64; // frames pushed
    let mut next_emit = 0f64;
    let step = rate as f64 / 60.0;
    let t = Instant::now();
    loop {
        buf.clear();
        if !d.read(&mut buf)? {
            break;
        }
        for f in buf.chunks_exact(ch) {
            let (l, r) = if ch == 1 { (f[0], f[0]) } else { (f[0], f[1]) };
            an.push(l, r);
            n += 1;
            if n as f64 >= next_emit + step {
                next_emit += step;
                let fr = an.frame(0);
                // `t` = the moment the app would show this frame: its windows end LOOKAHEAD_S past the heard point.
                write!(w, "{:.4}", n as f64 / rate as f64 - riff_engine::viz::LOOKAHEAD_S as f64)?;
                for b in &fr.bands {
                    write!(w, ",{b:.4}")?;
                }
                writeln!(w, ",{:.4},{:.4},{:.4},{:.4},{:.4},{:.4}", fr.peak_l, fr.peak_r, fr.rms_l, fr.rms_r, fr.onset, fr.onset_low)?;
                frames.push(fr);
            }
        }
    }
    w.flush()?;
    let el = t.elapsed().as_secs_f64();
    println!("viz-dump: {} frames ({:.1}s audio) in {:.2}s → {}", frames.len(), n as f64 / rate as f64, el, out.display());
    // Skip the first second (history warm-up).
    let fs = if frames.len() > 120 { &frames[60..] } else { &frames[..] };
    if fs.is_empty() {
        return Ok(());
    }
    let pct = |v: &mut Vec<f32>, p: f32| -> f32 {
        v.sort_by(|a, b| a.partial_cmp(b).unwrap());
        v[((v.len() - 1) as f32 * p).round() as usize]
    };
    let stats = |v: &[f32]| -> (f32, f32, f32, f32) {
        let m = v.iter().sum::<f32>() / v.len() as f32;
        let sd = (v.iter().map(|x| (x - m) * (x - m)).sum::<f32>() / v.len() as f32).sqrt();
        let mut s = v.to_vec();
        let p10 = pct(&mut s, 0.1);
        let p90 = pct(&mut s, 0.9);
        (m, p10, p90, sd)
    };
    println!("{:<14} {:>6} {:>6} {:>6} {:>6}", "bands", "mean", "p10", "p90", "std");
    let groups = [(0, 6, "31-80 Hz"), (6, 12, "95-250 Hz"), (12, 18, "300-800 Hz"), (18, 24, "1-2.5 kHz"), (24, 30, "3-8 kHz"), (30, 36, "9-16 kHz")];
    let mut all = (0f32, 0f32, 0f32, 0f32);
    for &(a, b, name) in &groups {
        let mut acc = (0f32, 0f32, 0f32, 0f32);
        for i in a..b {
            let v: Vec<f32> = fs.iter().map(|f| f.bands[i]).collect();
            let s = stats(&v);
            acc = (acc.0 + s.0, acc.1 + s.1, acc.2 + s.2, acc.3 + s.3);
        }
        let k = (b - a) as f32;
        println!("{:<14} {:>6.3} {:>6.3} {:>6.3} {:>6.3}", name, acc.0 / k, acc.1 / k, acc.2 / k, acc.3 / k);
        all = (all.0 + acc.0, all.1 + acc.1, all.2 + acc.2, all.3 + acc.3);
    }
    let k = BANDS as f32;
    println!("{:<14} {:>6.3} {:>6.3} {:>6.3} {:>6.3}", "ALL", all.0 / k, all.1 / k, all.2 / k, all.3 / k);
    let rms: Vec<f32> = fs.iter().map(|f| 0.5 * (f.rms_l + f.rms_r)).collect();
    let peak: Vec<f32> = fs.iter().map(|f| f.peak_l.max(f.peak_r)).collect();
    let (rm, r10, r90, rsd) = stats(&rms);
    // Motion at ~100 ms scale: std of 6-frame window means.
    let win: Vec<f32> = rms.chunks(6).map(|c| c.iter().sum::<f32>() / c.len() as f32).collect();
    let (_, _, _, wsd) = stats(&win);
    let (pm, p10, p90, _) = stats(&peak);
    let hot = peak.iter().filter(|&&p| p > 0.95).count() as f32 / peak.len() as f32;
    println!("VU rms: mean {rm:.3} p10 {r10:.3} p90 {r90:.3} std {rsd:.3} std(100ms) {wsd:.3}");
    println!("VU peak: mean {pm:.3} p10 {p10:.3} p90 {p90:.3} frames>0.95 {:.1}%", hot * 100.0);
    Ok(())
}
