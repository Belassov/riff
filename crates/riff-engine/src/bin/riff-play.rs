//! riff-play — command-line harness for the engine.
//!
//! ```text
//! riff-play <file> [--start s] [--end s] [--exclusive] [--device <substring>] [--volume 0..1]
//!                  [--seconds N] [--null [--rate R]] [--peaks]
//! riff-play --list-devices
//! ```
//! `--null`  decode + DSP into a null sink as fast as possible; prints decode-only and pipeline speed.
//! `--peaks` prints waveform (1024 peaks) compute time.
//! Otherwise plays through WASAPI (shared by default) and prints the actual OutputInfo.

use riff_engine::{
    compute_peaks, list_output_devices, open_decoder, EventSink, NullConfig, OutputBackend, Player, PlayerEvent,
    PlayerOptions, TrackSource,
};
use riff_core::{AudioSettings, OutputMode, PlayContext, PlaybackStatus, ReplayGainMode};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

struct Args {
    file: Option<PathBuf>,
    start: f64,
    end: Option<f64>,
    exclusive: bool,
    device: Option<String>,
    volume: f32,
    seconds: Option<f64>,
    null: bool,
    rate: Option<u32>,
    peaks: bool,
    list: bool,
}

fn parse() -> Result<Args, String> {
    let mut a = Args {
        file: None,
        start: 0.0,
        end: None,
        exclusive: false,
        device: None,
        volume: 1.0,
        seconds: None,
        null: false,
        rate: None,
        peaks: false,
        list: false,
    };
    let mut it = std::env::args().skip(1);
    while let Some(x) = it.next() {
        let mut val = |name: &str| it.next().ok_or(format!("{name} needs a value"));
        match x.as_str() {
            "--start" => a.start = val("--start")?.parse().map_err(|_| "bad --start")?,
            "--end" => a.end = Some(val("--end")?.parse().map_err(|_| "bad --end")?),
            "--exclusive" => a.exclusive = true,
            "--device" => a.device = Some(val("--device")?),
            "--volume" => a.volume = val("--volume")?.parse().map_err(|_| "bad --volume")?,
            "--seconds" => a.seconds = Some(val("--seconds")?.parse().map_err(|_| "bad --seconds")?),
            "--rate" => a.rate = Some(val("--rate")?.parse().map_err(|_| "bad --rate")?),
            "--null" => a.null = true,
            "--peaks" => a.peaks = true,
            "--list-devices" => a.list = true,
            "-h" | "--help" => return Err(String::new()),
            f if !f.starts_with("--") => a.file = Some(PathBuf::from(f)),
            f => return Err(format!("unknown option {f}")),
        }
    }
    Ok(a)
}

const USAGE: &str = "usage: riff-play <file> [--start s] [--end s] [--exclusive] [--device <substring>] [--volume 0..1] [--seconds N] [--null [--rate R]] [--peaks]\n       riff-play --list-devices";

fn main() {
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
    let Some(file) = a.file.clone() else {
        eprintln!("{USAGE}");
        std::process::exit(2);
    };
    if let Err(e) = run(&a, file) {
        eprintln!("error: {e:#}");
        std::process::exit(1);
    }
}

fn run(a: &Args, file: PathBuf) -> anyhow::Result<()> {
    // Source info + decode-only speed.
    let t = Instant::now();
    let mut d = open_decoder(&file, a.start, a.end)?;
    let open_ms = t.elapsed().as_secs_f64() * 1000.0;
    let info = d.info().clone();
    println!(
        "source: {} {} Hz {} ch {} bit, lossless={} exact={} duration={:.2}s (open {:.1} ms)",
        info.codec,
        info.sample_rate,
        info.channels,
        info.bits.map_or("-".to_string(), |b| b.to_string()),
        info.lossless,
        info.exact,
        info.duration.unwrap_or(0.0),
        open_ms
    );

    if a.peaks {
        let t = Instant::now();
        let p = compute_peaks(&file, a.start, a.end, 1024)?;
        let ms = t.elapsed().as_secs_f64() * 1000.0;
        let line: String = p
            .chunks(16)
            .map(|c| {
                let m = c.iter().fold(0f32, |x, &y| x.max(y));
                [' ', '.', ':', '-', '=', '+', '*', '#', '%', '@'][((m * 9.0).round() as usize).min(9)]
            })
            .collect();
        println!("peaks: {} values in {:.1} ms\n[{line}]", p.len(), ms);
        return Ok(());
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

    let src = TrackSource {
        path: file.clone(),
        cue_start: (a.start > 0.0).then_some(a.start),
        cue_end: a.end,
        duration: info.duration.unwrap_or(0.0),
        ..Default::default()
    };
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
        OutputBackend::Null(NullConfig { speed: 0.0, rate: a.rate, capture: None })
    } else {
        OutputBackend::Wasapi
    };
    let audio = AudioSettings {
        device_id,
        mode: if a.exclusive { OutputMode::Exclusive } else { OutputMode::Shared },
        replay_gain: ReplayGainMode::Off,
        ..Default::default()
    };
    let sink: EventSink = Arc::new(|e| match e {
        PlayerEvent::Error(m) => eprintln!("[error] {m}"),
        PlayerEvent::TrackStarted(t) => eprintln!("[started] track {t}"),
        _ => {}
    });
    let player = Player::new(
        Arc::new(move |_id| Some(src.clone())),
        sink,
        PlayerOptions { backend, audio, ..Default::default() },
    );
    player.set_volume(a.volume.clamp(0.0, 1.0));
    let t0 = Instant::now();
    player.play_context(PlayContext { source_id: "cli".into(), source_name: "cli".into(), track_ids: vec![1], index: 0 });
    player.sync();
    let s = player.state();
    match &s.output {
        Some(o) => println!(
            "output: {} | {:?} | {} Hz | {} bit | bitPerfect={}",
            o.device_name, o.mode, o.sample_rate, o.bit_depth, o.bit_perfect
        ),
        None => println!("output: none ({:?})", s.last_error),
    }
    let limit = a.seconds.map(Duration::from_secs_f64);
    let mut last_print = Instant::now();
    loop {
        std::thread::sleep(Duration::from_millis(20));
        let s = player.state();
        if s.status != PlaybackStatus::Playing {
            break;
        }
        if limit.is_some_and(|l| t0.elapsed() >= l) {
            break;
        }
        if !a.null && last_print.elapsed() > Duration::from_secs(1) {
            println!("  position {:.2}s", s.position);
            last_print = Instant::now();
        }
    }
    let el = t0.elapsed().as_secs_f64();
    let pos = player.position();
    player.stop();
    player.sync();
    if a.null {
        let audio = info.duration.unwrap_or(pos);
        println!("pipeline (decode+DSP → null): {audio:.2}s audio in {el:.3}s → {:.0}x realtime", audio / el.max(1e-9));
    } else {
        println!("played {el:.2}s (heard position {pos:.2}s)");
    }
    Ok(())
}
