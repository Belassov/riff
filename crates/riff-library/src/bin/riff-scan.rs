//! Dev CLI for the library backend (no UI).
//!
//! ```text
//! riff-scan <root|-> [--full] [--db <path>] [--import-f2k <f2k root>] [--cover <key> <size>]
//!           [--cover-bench <n>] [--warm <size>] [--find <text>] [--track <id>] [--no-scan]
//! riff-scan --probe <audio file>
//! ```
//! - `<root>` replaces the stored roots and scans; `-` keeps the stored roots.
//! - `--db` puts db/covers/custom_covers next to the given db file; default = RIFF_DATA_DIR / exe dir.
//! - `--cover-bench n`: thumbnails (256 px) for the first n albums with art, timing miss vs hit.
//! - `--warm size`: build custom-cover masters + thumbnails of every album at `size`.
//! - `--find text`: print tracks whose title/artist/album/path contains text.
//! - `--track id`: print one track + its details (raw tags).
//! - `--analyze-spectra n` (feature `engine`): measure every pending track spectrum, n albums in
//!   parallel (background priority). `--autoeq <filter>` (repeatable, `*` = all): recompute the
//!   Auto-EQ curves and print albums whose "artist — title" contains the filter.
//!   `cargo run --release -p riff-library --features engine --bin riff-scan -- - --no-scan --analyze-spectra 4 --autoeq metallica`
//! - `--tools`: library tools report — history stats per range (with timing), duplicate groups,
//!   missing files, smart playlists. `--fake-history n` first writes n synthetic plays
//!   (benchmarking — only ever on a COPY of a database).

use riff_library::{Library, LibraryPaths};
use std::path::PathBuf;
use std::time::Instant;

fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() || args[0] == "--help" || args[0] == "-h" {
        eprintln!("usage: riff-scan <root|-> [--full] [--db <path>] [--import-f2k <path>] [--cover <key> <size>] [--cover-bench <n>] [--warm <size>] [--find <text>] [--track <id>] [--no-scan] [--analyze-spectra <n>] [--autoeq <filter>]... | --probe <file>");
        std::process::exit(2);
    }
    if args[0] == "--probe" {
        // riff-scan --probe <file>: print what the tag reader sees (debugging)
        let p = PathBuf::from(&args[1]);
        let t = Instant::now();
        let (info, status) = riff_library::tags::read_file_status(&p, true);
        println!("{info:#?}
read in {:.2} ms ({status:?})", t.elapsed().as_secs_f64() * 1e3);
        println!("{:#?}", riff_library::tags::read_raw_tags(&p));
        return Ok(());
    }
    let root = args[0].clone();
    let mut full = false;
    let mut no_scan = false;
    let mut db: Option<PathBuf> = None;
    let mut f2k: Option<PathBuf> = None;
    let mut cover: Option<(String, u32)> = None;
    let mut bench: Option<usize> = None;
    let mut find: Option<String> = None;
    let mut track: Option<i64> = None;
    let mut warm_size: Option<u32> = None;
    let mut spectra_workers: Option<usize> = None;
    let mut autoeq: Vec<String> = Vec::new();
    let mut tools = false;
    let mut fake_history: Option<usize> = None;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--full" => full = true,
            "--no-scan" => no_scan = true,
            "--db" => {
                i += 1;
                db = Some(PathBuf::from(&args[i]));
            }
            "--import-f2k" => {
                i += 1;
                f2k = Some(PathBuf::from(&args[i]));
            }
            "--cover" => {
                cover = Some((args[i + 1].clone(), args[i + 2].parse()?));
                i += 2;
            }
            "--cover-bench" => {
                i += 1;
                bench = Some(args[i].parse()?);
            }
            "--find" => {
                i += 1;
                find = Some(args[i].to_lowercase());
            }
            "--warm" => {
                i += 1;
                warm_size = Some(args[i].parse()?);
            }
            "--track" => {
                i += 1;
                track = Some(args[i].parse()?);
            }
            "--analyze-spectra" => {
                i += 1;
                spectra_workers = Some(args[i].parse()?);
            }
            "--autoeq" => {
                i += 1;
                autoeq.push(args[i].to_lowercase());
            }
            "--tools" => tools = true,
            "--fake-history" => {
                i += 1;
                fake_history = Some(args[i].parse()?);
            }
            a => anyhow::bail!("unknown argument {a}"),
        }
        i += 1;
    }
    let paths = match &db {
        Some(p) => {
            let dir = p.parent().map(|d| d.to_path_buf()).unwrap_or_else(|| PathBuf::from("."));
            LibraryPaths { db: p.clone(), covers_cache: dir.join("covers"), custom_covers: dir.join("custom_covers") }
        }
        None => LibraryPaths::default(),
    };
    println!("db: {}", paths.db.display());
    let t = Instant::now();
    let lib = Library::open(paths)?;
    println!("open: {} ms", t.elapsed().as_millis());
    let rep = lib.open_report();
    println!(
        "  schema v{} → v{}, backup before migration: {}, previous shutdown clean: {}{}, wal {} KB",
        rep.version_before,
        riff_library::db::SCHEMA_VERSION,
        rep.backup.as_ref().map(|p| p.display().to_string()).unwrap_or_else(|| "none".into()),
        !rep.was_dirty,
        if rep.checked { " (quick_check ok)" } else { "" },
        lib.wal_size() / 1024
    );
    if root != "-" {
        lib.set_roots(std::slice::from_ref(&root))?;
    }

    if !no_scan {
        let last = std::sync::Mutex::new(Instant::now());
        let rep = lib.rescan(full, |p| {
            let mut l = last.lock().unwrap();
            if l.elapsed().as_millis() > 1000 {
                *l = Instant::now();
                eprintln!("  {:?} {}/{}", p.phase, p.done, p.total);
            }
        })?;
        println!("scan report:\n{}", serde_json::to_string_pretty(&rep)?);
    }

    // snapshot timing: cold (build) + warm (cached)
    let t = Instant::now();
    let snap = lib.snapshot()?;
    let cold = t.elapsed();
    let t = Instant::now();
    let _ = lib.snapshot()?;
    let warm = t.elapsed();
    let t = Instant::now();
    let json = serde_json::to_vec(&*snap)?;
    let ser = t.elapsed();
    let in_lib: usize = snap.albums.iter().map(|a| a.track_ids.len()).sum();
    println!(
        "snapshot: {} tracks ({} in albums), {} albums, cold {:.1} ms, warm {:.3} ms, json {} KB in {:.1} ms",
        snap.tracks.len(),
        in_lib,
        snap.albums.len(),
        cold.as_secs_f64() * 1e3,
        warm.as_secs_f64() * 1e3,
        json.len() / 1024,
        ser.as_secs_f64() * 1e3
    );
    let mut codecs: std::collections::BTreeMap<String, usize> = Default::default();
    for t in &snap.tracks {
        *codecs.entry(t.codec.clone()).or_default() += 1;
    }
    println!("codecs: {codecs:?}");
    println!(
        "cue virtual tracks: {}, missing: {}, with cover: {}, albums with cover: {}",
        snap.tracks.iter().filter(|t| t.cue_start.is_some()).count(),
        snap.tracks.iter().filter(|t| t.missing).count(),
        snap.tracks.iter().filter(|t| t.cover_key.is_some()).count(),
        snap.albums.iter().filter(|a| a.cover_key.is_some()).count()
    );

    if let Some(root) = f2k {
        let t = Instant::now();
        let rep = lib.import_f2k(&root)?;
        println!("f2k import ({} ms):", t.elapsed().as_millis());
        println!(
            "  skipped={} playlists={} entries={} matched={} album_covers={} artist_covers={}",
            rep.skipped,
            rep.playlists.len(),
            rep.entries_total,
            rep.matched_total,
            rep.album_covers,
            rep.artist_covers
        );
        for p in &rep.playlists {
            println!("  {:<36} eq={:<12} {}/{}", p.name, p.eq_preset.clone().unwrap_or_default(), p.matched, p.entries);
            for nf in p.not_found.iter().take(3) {
                println!("      not found: {nf}");
            }
        }
        let snap = lib.snapshot()?;
        println!("albums with cover after import: {}", snap.albums.iter().filter(|a| a.cover_key.is_some()).count());
    }

    if let Some((key, size)) = cover {
        for round in 0..2 {
            let t = Instant::now();
            let r = lib.cover_bytes(&key, size);
            println!(
                "cover {key} @{size} round {round}: {:?} in {:.2} ms",
                r.as_ref().map(|x| (x.0.clone(), x.1.len())),
                t.elapsed().as_secs_f64() * 1e3
            );
        }
    }

    if let Some(size) = warm_size {
        let ms = lib.prepare_custom_masters();
        let t = Instant::now();
        let n = lib.warm_covers(size, |_| {})?;
        println!("warm: custom masters {ms} ms, {n} thumbnails @{size} in {} ms", t.elapsed().as_millis());
    }

    if let Some(n) = bench {
        let snap = lib.snapshot()?;
        let keys: Vec<String> = snap.albums.iter().filter_map(|a| a.cover_key.clone()).take(n).collect();
        let mut slow: Vec<(f64, String)> = Vec::new();
        let mut miss = Vec::new();
        let mut hit = Vec::new();
        let mut fails = 0;
        for k in &keys {
            let t = Instant::now();
            if lib.cover_bytes(k, 256).is_none() {
                fails += 1;
            }
            let ms = t.elapsed().as_secs_f64() * 1e3;
            miss.push(ms);
            slow.push((ms, k.clone()));
            let t = Instant::now();
            let _ = lib.cover_bytes(k, 256);
            hit.push(t.elapsed().as_secs_f64() * 1e3);
        }
        let stats = |v: &mut Vec<f64>| {
            v.sort_by(|a, b| a.partial_cmp(b).unwrap());
            if v.is_empty() {
                return (0.0, 0.0, 0.0);
            }
            (v[v.len() / 2], v[(v.len() * 9 / 10).min(v.len() - 1)], *v.last().unwrap())
        };
        let (mut nc, mut nf, mut ne) = (0, 0, 0);
        for k in &keys {
            match lib.cover_source(k) {
                Some(riff_library::covers::ArtSource::Custom(_)) => nc += 1,
                Some(riff_library::covers::ArtSource::File(_)) => nf += 1,
                Some(riff_library::covers::ArtSource::Embedded(_)) => ne += 1,
                None => {}
            }
        }
        println!("cover sources: custom {nc}, folder file {nf}, embedded {ne}");
        slow.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap());
        for (ms, k) in slow.iter().take(5) {
            println!("  slow {ms:.1} ms {k} {:?}", lib.cover_source(k));
        }
        let (m50, m90, mmax) = stats(&mut miss);
        let (h50, h90, hmax) = stats(&mut hit);
        println!(
            "cover bench {} albums @256 (first call; may be a cache hit if run before): p50 {m50:.1} ms p90 {m90:.1} ms max {mmax:.1} ms; hit p50 {h50:.2} p90 {h90:.2} max {hmax:.2} ms; failed {fails}",
            keys.len()
        );
    }

    if let Some(n) = fake_history {
        // DEV ONLY (use on a copy of the database): n synthetic plays spread over ~400 days
        let snap = lib.snapshot()?;
        let ids: Vec<(i64, f64)> = snap.tracks.iter().filter(|t| !t.missing).map(|t| (t.id, t.duration)).collect();
        if !ids.is_empty() {
            let now = riff_core::now_ms();
            let mut seed = 0x2545_f491_4f6c_dd1du64;
            let mut next = || {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                seed
            };
            let t = Instant::now();
            for _ in 0..n {
                // squared pick → a few favourites, long tail
                let r = (next() % 10_000) as f64 / 10_000.0;
                let (id, dur) = ids[((r * r) * ids.len() as f64) as usize % ids.len()];
                lib.add_play(id, now - (next() % (400 * 86_400_000)) as i64, dur * 0.9, next() % 5 != 0)?;
            }
            println!("fake history: {n} plays written in {} ms", t.elapsed().as_millis());
        }
    }

    if tools {
        use riff_core::StatsRange;
        println!("history: {} plays", lib.history_count()?);
        for range in [StatsRange::Week, StatsRange::Month, StatsRange::Year, StatsRange::All] {
            let t = Instant::now();
            let s = lib.history_stats(range)?;
            let ms = t.elapsed().as_secs_f64() * 1e3;
            println!(
                "  {range:?}: {} plays, {:.1} h, {} tracks / {} artists / {} albums, new {}/{}/{}, streak {} (best {}), top: {} | {} | {}  [{ms:.2} ms]",
                s.plays,
                s.seconds / 3600.0,
                s.tracks,
                s.artists,
                s.albums,
                s.new_tracks,
                s.new_albums,
                s.new_artists,
                s.streak,
                s.best_streak,
                s.top_artists.first().map(|e| e.title.as_str()).unwrap_or("-"),
                s.top_albums.first().map(|e| e.title.as_str()).unwrap_or("-"),
                s.top_tracks.first().map(|e| e.title.as_str()).unwrap_or("-"),
            );
        }
        let snap = lib.snapshot()?;
        let by_id: std::collections::HashMap<i64, &riff_core::Track> = snap.tracks.iter().map(|t| (t.id, t)).collect();
        for same_album in [false, true] {
            let t = Instant::now();
            let groups = lib.find_duplicates(same_album)?;
            let ms = t.elapsed().as_secs_f64() * 1e3;
            let copies: usize = groups.iter().map(|g| g.tracks.len() - 1).sum();
            let bytes: u64 = groups.iter().flat_map(|g| g.tracks.iter().skip(1)).map(|t| t.file_size).sum();
            println!("duplicates (same album: {same_album}): {} groups, {copies} extra copies, {} MB  [{ms:.1} ms]", groups.len(), bytes / (1 << 20));
            for g in groups.iter().take(if same_album { 3 } else { 6 }) {
                for (k, d) in g.tracks.iter().enumerate() {
                    if let Some(t) = by_id.get(&d.id) {
                        println!(
                            "  {} {} — {} [{}] {} {:?}bit/{}Hz {:?}kbps {:.0}s {} MB  {}",
                            if k == 0 { "*" } else { " " },
                            t.artist,
                            t.title,
                            t.album,
                            t.codec,
                            t.bit_depth,
                            t.sample_rate,
                            t.bitrate,
                            t.duration,
                            d.file_size / (1 << 20),
                            t.path
                        );
                    }
                }
            }
        }
        println!("missing files: {}", snap.tracks.iter().filter(|t| t.missing).count());
        let smart: Vec<String> = lib.playlists()?.into_iter().filter(|p| p.rule.as_deref().is_some_and(riff_library::playlists::is_smart_rule)).map(|p| p.name).collect();
        println!("smart playlists: {smart:?}");
    }

    if let Some(q) = find {
        for t in lib.snapshot()?.tracks.iter().filter(|t| {
            t.title.to_lowercase().contains(&q) || t.artist.to_lowercase().contains(&q) || t.album.to_lowercase().contains(&q) || t.path.to_lowercase().contains(&q)
        }).take(40)
        {
            println!(
                "#{} {} — {} [{}] {} {}Hz {:?}bit {}ch {:?}kbps {:.1}s cue={:?}..{:?} rg={:?}/{:?} cover={:?}\n    {}",
                t.id, t.artist, t.title, t.album, t.codec, t.sample_rate, t.bit_depth, t.channels, t.bitrate, t.duration,
                t.cue_start, t.cue_end, t.rg_track_gain, t.rg_album_gain, t.cover_key, t.path
            );
        }
    }

    if let Some(id) = track {
        let d = lib.track_details(id)?;
        println!("{}", serde_json::to_string_pretty(&d)?);
        println!("source: {:?}", lib.resolve_source(id)?);
    }

    if let Some(n) = spectra_workers {
        analyze_spectra(&lib, n)?;
    }
    if !autoeq.is_empty() {
        print_autoeq(&lib, &autoeq)?;
    }
    Ok(())
}

#[cfg(feature = "engine")]
fn analyze_spectra(lib: &Library, workers: usize) -> anyhow::Result<()> {
    use rayon::prelude::*;
    use riff_library::TrackSpectrum;
    assert_eq!(riff_engine::SPECTRUM_VERSION, riff_library::autoeq::SPECTRUM_VERSION);
    let albums = lib.analysis_pending_albums()?;
    let jobs: Vec<_> = albums.into_iter().filter_map(|a| lib.analysis_job(a).ok().flatten()).collect();
    let jobs: Vec<_> = jobs.into_iter().filter(|j| j.tracks.iter().any(|t| t.spectrum)).collect();
    let total: usize = jobs.iter().map(|j| j.tracks.iter().filter(|t| t.spectrum).count()).sum();
    println!("spectra: {} albums, {total} tracks pending", jobs.len());
    let t0 = Instant::now();
    let done = std::sync::atomic::AtomicUsize::new(0);
    let pool = rayon::ThreadPoolBuilder::new().num_threads(workers.max(1)).build()?;
    pool.install(|| {
        jobs.par_iter().for_each(|job| {
            let tracks: Vec<_> = job.tracks.iter().filter(|t| t.spectrum).collect();
            let items: Vec<riff_engine::AnalysisItem> = tracks
                .iter()
                .map(|t| riff_engine::AnalysisItem {
                    path: t.path.clone(),
                    start: t.cue_start.unwrap_or(0.0),
                    end: t.cue_end,
                    loudness: false,
                    spectrum: true,
                })
                .collect();
            // RIFF_FG=1: normal priority (background mode starves while the machine is busy)
            let opts = riff_engine::AnalyzeOpts { threads: 1, background: std::env::var_os("RIFF_FG").is_none() };
            let spectra = match riff_engine::analyze_album_full_with(&items, &opts) {
                Ok(a) => a.spectra,
                Err(e) => {
                    eprintln!("  album {} failed: {e:#}", job.album_id);
                    vec![None; items.len()]
                }
            };
            let res: Vec<_> = tracks
                .iter()
                .zip(spectra)
                .map(|(t, s)| (t.id, s.map(|s| TrackSpectrum { bands_db: s.bands_db, secs: s.secs })))
                .collect();
            if let Err(e) = lib.put_spectra(&res) {
                eprintln!("  store album {}: {e:#}", job.album_id);
            }
            let d = done.fetch_add(res.len(), std::sync::atomic::Ordering::Relaxed) + res.len();
            let el = t0.elapsed().as_secs_f64();
            eprintln!("  {d}/{total} tracks, {el:.0} s ({:.2} s/track)", el / d as f64);
        })
    });
    println!("spectra done in {:.0} s", t0.elapsed().as_secs_f64());
    Ok(())
}

#[cfg(not(feature = "engine"))]
fn analyze_spectra(_: &Library, _: usize) -> anyhow::Result<()> {
    anyhow::bail!("--analyze-spectra needs `--features engine`")
}

fn print_autoeq(lib: &Library, filters: &[String]) -> anyhow::Result<()> {
    let t = Instant::now();
    let n = lib.recompute_auto_eq()?;
    println!("auto-eq: {n} album curves in {:.1} ms", t.elapsed().as_secs_f64() * 1e3);
    let snap = lib.snapshot()?;
    let fmt = |v: &[f32]| v.iter().map(|x| format!("{x:+5.1}")).collect::<Vec<_>>().join(" ");
    println!("{:<58} {:<12}   31    62   125   250   500    1k    2k    4k    8k   16k | pre", "album", "cluster");
    let mut maxes = Vec::new();
    for a in &snap.albums {
        let name = format!("{} — {}", a.artist, a.title);
        let info = lib.album_auto_eq(a.id, 1.0)?;
        if let Some(c) = &info.auto {
            maxes.push(c.bands_db.iter().fold(0f32, |m, v| m.max(v.abs())));
        }
        if !filters.iter().any(|f| f == "*" || name.to_lowercase().contains(f.as_str())) {
            continue;
        }
        let (cl, mismatch) = lib.album_eq_debug(a.id)?;
        let cl = cl.map(|c| c.label()).unwrap_or_else(|| "—".into());
        let short: String = name.chars().take(57).collect();
        match &info.auto {
            Some(c) => {
                println!("{short:<58} {:<12} {} | {:+.1}", cl.chars().take(12).collect::<String>(), fmt(&c.bands_db), c.preamp_db);
                println!("{:<58} {:<12} {}   dev (rms {mismatch:.1})", "", "", fmt(&info.deviation_db));
                println!("{:<58} {} · {}", "", info.reasons.join(", "), info.reference);
            }
            None => println!("{short:<58} (no curve: {}/{} tracks analysed)", info.tracks_analyzed, info.tracks_total),
        }
    }
    if !maxes.is_empty() {
        maxes.sort_by(|a, b| a.total_cmp(b));
        let q = |p: f64| maxes[((maxes.len() - 1) as f64 * p) as usize];
        let flat = maxes.iter().filter(|m| **m == 0.0).count();
        println!(
            "max |band| over {} albums: flat {flat}, p25 {:.1}, median {:.1}, p75 {:.1}, p90 {:.1}, max {:.1} dB",
            maxes.len(),
            q(0.25),
            q(0.5),
            q(0.75),
            q(0.9),
            q(1.0)
        );
    }
    Ok(())
}
