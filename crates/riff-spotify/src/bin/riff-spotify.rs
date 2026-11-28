//! riff-spotify — command-line harness for the Spotify integration (uses `$RIFF_DATA_DIR` or
//! `<repo>/data` in dev, the same store as the app).
//!
//! ```text
//! riff-spotify status
//! riff-spotify login [--own]          browser login (keymaster, or the configured own Client ID)
//! riff-spotify logout
//! riff-spotify client-id <id|->       set / clear the own Client ID
//! riff-spotify me
//! riff-spotify playlists
//! riff-spotify list <saved|playlist:<id>|album:<id>|artist:<id>> [--force]
//! riff-spotify search <query>
//! riff-spotify play <spotify:track:…> [--seconds N] [--seek S] [--null] [--device <substring>]
//! ```
//! `play --null` decodes through the registered engine scheme (decode speed, seek accuracy check),
//! then plays N seconds through the real `Player` into the null sink (or WASAPI without `--null`).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use riff_core::{AudioSettings, PlayContext, PlaybackStatus, ReplayGainMode};
use riff_engine::{EventSink, NullConfig, OutputBackend, Player, PlayerEvent, PlayerOptions, TrackSource};
use riff_spotify::Spotify;

fn data_dir() -> PathBuf {
    if std::env::var_os("RIFF_DATA_DIR").is_none() {
        std::env::set_var("RIFF_DATA_DIR", concat!(env!("CARGO_MANIFEST_DIR"), "/../../data"));
    }
    riff_core::paths::data_dir()
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if std::env::var_os("RUST_LOG").is_some() {
        eprintln!("(RUST_LOG ignored: no logger in this CLI)");
    }
    if let Err(e) = run(&args) {
        eprintln!("error: {e:#}");
        std::process::exit(1);
    }
}

fn flag(args: &[String], name: &str) -> bool {
    args.iter().any(|a| a == name)
}

fn opt<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).map(String::as_str)
}

fn run(args: &[String]) -> anyhow::Result<()> {
    let dir = data_dir();
    let sp = Spotify::init(&dir);
    // The app keeps Spotify inert until the UI switches it on; the CLI is an explicit use. This
    // does not touch the app's persisted switch.
    sp.activate();
    let cmd = args.first().map(String::as_str).unwrap_or("status");
    match cmd {
        "status" => println!("{}", serde_json::to_string_pretty(&sp.status())?),
        "login" => {
            println!("Opening the browser… (waiting up to 5 min)");
            let st = sp.login(flag(args, "--own"))?;
            println!("logged in as {}", st.user.map(|u| u.name).unwrap_or_default());
        }
        "logout" => {
            sp.logout();
            println!("logged out");
        }
        "client-id" => {
            let v = args.get(1).map(String::as_str).filter(|s| *s != "-");
            sp.set_client_id(v.map(str::to_string))?;
            println!("client id: {:?}", sp.status().client_id);
        }
        "me" => println!("{}", serde_json::to_string_pretty(&sp.status().user)?),
        "playlists" => {
            let t = Instant::now();
            let p = sp.playlists(flag(args, "--force"))?;
            for x in &p {
                println!("{:>5}  {:<40} {}  [{}]", x.total, x.name, x.owner, x.id);
            }
            println!("{} playlists in {} ms", p.len(), t.elapsed().as_millis());
        }
        "list" => {
            let key = args.get(1).map(String::as_str).unwrap_or("saved");
            let t = Instant::now();
            let l = sp.list(key, flag(args, "--force"))?;
            for tr in l.tracks.iter().take(30) {
                println!("{:>6}  {} — {}  ({:.0}s)", tr.id, tr.artist, tr.title, tr.duration);
            }
            println!("{} tracks in {} ms (refreshing={})", l.track_ids.len(), t.elapsed().as_millis(), l.refreshing);
        }
        "search" => {
            let q = args[1..].join(" ");
            let r = sp.search(&q)?;
            for t in &r.tracks {
                println!("track   {} — {}  [{}]", t.artist, t.title, t.path);
            }
            for a in &r.albums {
                println!("album   {} — {}  [{}]", a.artist, a.name, a.id);
            }
            for a in &r.artists {
                println!("artist  {}  [{}]", a.name, a.id);
            }
            for p in &r.playlists {
                println!("list    {}  [{}]", p.name, p.id);
            }
        }
        "play" => play(&sp, args)?,
        _ => anyhow::bail!("unknown command {cmd}"),
    }
    sp.flush();
    Ok(())
}

fn play(_sp: &Arc<Spotify>, args: &[String]) -> anyhow::Result<()> {
    let uri = args.get(1).ok_or_else(|| anyhow::anyhow!("play needs a spotify:track: uri"))?.clone();
    let seconds: f64 = opt(args, "--seconds").and_then(|s| s.parse().ok()).unwrap_or(5.0);
    let seek: f64 = opt(args, "--seek").and_then(|s| s.parse().ok()).unwrap_or(60.0);
    let null = flag(args, "--null");

    // 1) Decoder directly (through the engine's scheme registry, like the app does).
    let t = Instant::now();
    let mut d = riff_engine::open_decoder(Path::new(&uri), 0.0, None)?;
    let info = d.info().clone();
    println!(
        "source: {} {} Hz {} ch, duration {:.2}s (open {} ms)",
        info.codec,
        info.sample_rate,
        info.channels,
        info.duration.unwrap_or(0.0),
        t.elapsed().as_millis()
    );
    let t = Instant::now();
    let mut buf = Vec::new();
    let want = (seconds * info.sample_rate as f64) as usize * info.channels;
    while buf.len() < want && d.read(&mut buf)? {}
    let peak = buf.iter().fold(0f32, |m, &s| m.max(s.abs()));
    println!("decoded {:.2}s in {} ms, peak {:.3}", buf.len() as f64 / info.channels as f64 / info.sample_rate as f64, t.elapsed().as_millis(), peak);
    if info.duration.unwrap_or(0.0) > seek + 1.0 {
        let t = Instant::now();
        d.seek(seek)?;
        let mut a = Vec::new();
        d.read(&mut a)?;
        println!("seek to {seek}s: {} ms, first block {} frames", t.elapsed().as_millis(), a.len() / info.channels);
        // Accuracy: a fresh decoder opened at `seek` must produce the same samples.
        let mut d2 = riff_engine::open_decoder(Path::new(&uri), seek, None)?;
        let mut b = Vec::new();
        while b.len() < a.len() && d2.read(&mut b)? {}
        let n = a.len().min(b.len());
        let diff = (0..n).map(|i| (a[i] - b[i]).abs()).fold(0f32, f32::max);
        println!("seek accuracy: max diff {diff:.6} over {} samples", n);
    }
    drop(d);

    // 2) Through the real Player (null sink or WASAPI).
    let id = -1_000_000; // any negative id; resolver below maps it to the uri
    let src = TrackSource { path: PathBuf::from(&uri), duration: info.duration.unwrap_or(0.0), ..Default::default() };
    let resolver = Arc::new(move |tid: i64| (tid == id).then(|| src.clone()));
    let sink: EventSink = Arc::new(|e| {
        if let PlayerEvent::Error(m) = e {
            eprintln!("engine error: {m}");
        }
    });
    let backend = if null { OutputBackend::Null(NullConfig { speed: 1.0, ..Default::default() }) } else { OutputBackend::Wasapi };
    let audio = AudioSettings { replay_gain: ReplayGainMode::Off, device_id: device(args)?, ..Default::default() };
    let p = Player::new(resolver, sink, PlayerOptions { backend, eq: Default::default(), audio });
    p.play_context(PlayContext { source_id: "cli".into(), source_name: "cli".into(), track_ids: vec![id], index: 0 });
    let t0 = Instant::now();
    while t0.elapsed().as_secs_f64() < seconds + 3.0 {
        std::thread::sleep(Duration::from_millis(500));
        let s = p.state();
        println!("  {:?} pos {:.2}s{}", s.status, p.position(), s.output.as_ref().map(|o| format!(" via {} {} Hz {:?}", o.device_name, o.sample_rate, o.mode)).unwrap_or_default());
        if s.status == PlaybackStatus::Playing && p.position() >= seconds {
            break;
        }
        if let Some(e) = s.last_error {
            anyhow::bail!("engine: {e}");
        }
    }
    p.stop();
    Ok(())
}

fn device(args: &[String]) -> anyhow::Result<Option<String>> {
    let Some(sub) = opt(args, "--device") else { return Ok(None) };
    let s = sub.to_lowercase();
    riff_engine::list_output_devices()
        .into_iter()
        .find(|d| d.name.to_lowercase().contains(&s))
        .map(|d| Some(d.id))
        .ok_or_else(|| anyhow::anyhow!("no device matching {sub}"))
}
