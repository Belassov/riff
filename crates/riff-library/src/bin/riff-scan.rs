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

use riff_library::{Library, LibraryPaths};
use std::path::PathBuf;
use std::time::Instant;

fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() || args[0] == "--help" || args[0] == "-h" {
        eprintln!("usage: riff-scan <root|-> [--full] [--db <path>] [--import-f2k <path>] [--cover <key> <size>] [--cover-bench <n>] [--warm <size>] [--find <text>] [--track <id>] [--no-scan] | --probe <file>");
        std::process::exit(2);
    }
    if args[0] == "--probe" {
        // riff-scan --probe <file>: print what the tag reader sees (debugging)
        let p = PathBuf::from(&args[1]);
        let t = Instant::now();
        let info = riff_library::tags::read_file(&p, true);
        println!("{info:#?}
read in {:.2} ms", t.elapsed().as_secs_f64() * 1e3);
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
    Ok(())
}
