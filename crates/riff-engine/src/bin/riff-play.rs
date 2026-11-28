//! riff-play — command-line harness for the engine.
//!
//! ```text
//! riff-play <file> [--start s] [--end s] [--exclusive] [--device <substring>] [--volume 0..1]
//!                  [--seconds N] [--null [--rate R]] [--peaks] [--viz-dump out.csv]
//! riff-play --list-devices
//! ```
//! `--viz-dump out.csv` decodes offline, feeds the visualizer `Analyzer` exactly like the viz thread does
//! (60 Hz frames) and writes `t,b0..b35,peakL,peakR,rmsL,rmsR` rows, then prints distribution stats.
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
    viz_dump: Option<PathBuf>,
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
        viz_dump: None,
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
            "--viz-dump" => a.viz_dump = Some(PathBuf::from(val("--viz-dump")?)),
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

    if let Some(out) = &a.viz_dump {
        return viz_dump(d, out);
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
        OutputBackend::Null(NullConfig { speed: 0.0, rate: a.rate, ..Default::default() })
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
    writeln!(w, ",peakL,peakR,rmsL,rmsR")?;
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
                write!(w, "{:.4}", n as f64 / rate as f64)?;
                for b in &fr.bands {
                    write!(w, ",{b:.4}")?;
                }
                writeln!(w, ",{:.4},{:.4},{:.4},{:.4}", fr.peak_l, fr.peak_r, fr.rms_l, fr.rms_r)?;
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
