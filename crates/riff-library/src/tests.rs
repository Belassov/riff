//! Integration tests of `Library` on temp dirs with generated WAV files.

use super::*;
use crate::testutil::{write_wav, write_wav_tagged};

fn lib_in(dir: &Path) -> Library {
    Library::open(LibraryPaths::in_dir(&dir.join("data"))).unwrap()
}

fn root_of(dir: &Path) -> String {
    dir.join("music").to_string_lossy().into_owned()
}

fn by_title<'a>(s: &'a LibrarySnapshot, t: &str) -> &'a Track {
    s.tracks.iter().find(|x| x.title == t).unwrap_or_else(|| panic!("no track {t}"))
}

#[test]
fn incremental_scan_keeps_ids_and_detects_changes() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    write_wav_tagged(&m.join("A - Album1").join("01.wav"), 44100, 0.5, &[(b"INAM", "One"), (b"IART", "Art A"), (b"IPRD", "Album1"), (b"ITRK", "1")]);
    write_wav_tagged(&m.join("A - Album1").join("02.wav"), 44100, 0.5, &[(b"INAM", "Two"), (b"IART", "Art A"), (b"IPRD", "Album1"), (b"ITRK", "2")]);
    write_wav(&m.join("Loose Folder").join("untagged song.wav"), 48000, 0.3);
    let lib = lib_in(tmp.path());
    let roots = vec![root_of(tmp.path())];
    lib.set_roots(&roots).unwrap();

    let r1 = lib.rescan(false, |_| {}).unwrap();
    assert_eq!(r1.audio_files, 3);
    assert_eq!(r1.added, 3);
    let s1 = lib.snapshot().unwrap();
    assert_eq!(s1.tracks.len(), 3);
    assert_eq!(s1.albums.len(), 2);
    assert_eq!(s1.roots, roots);
    let one = by_title(&s1, "One").clone();
    assert_eq!(one.artist, "Art A");
    assert_eq!(one.album, "Album1");
    assert_eq!(one.track_no, Some(1));
    assert_eq!(one.codec, "WAV");
    // fallbacks: title ← file name, album ← folder name
    let loose = by_title(&s1, "untagged song");
    assert_eq!(loose.album, "Loose Folder");
    assert_eq!(loose.sample_rate, 48000);
    let al = s1.albums.iter().find(|a| a.title == "Album1").unwrap();
    assert_eq!(al.track_ids, vec![one.id, by_title(&s1, "Two").id]);
    assert_eq!(al.artist, "Art A");

    // stats survive rescans
    lib.record_play(one.id).unwrap();
    lib.set_loved(one.id, true).unwrap();
    assert_eq!(lib.track(one.id).unwrap().unwrap().play_count, 1);

    // no-change rescan: nothing read
    let r2 = lib.rescan(false, |_| {}).unwrap();
    assert_eq!(r2.read_files, 0);
    assert_eq!(r2.unchanged, 3);

    // modify one, add one, delete one
    std::thread::sleep(std::time::Duration::from_millis(20));
    write_wav_tagged(&m.join("A - Album1").join("02.wav"), 44100, 0.7, &[(b"INAM", "Two v2"), (b"IART", "Art A"), (b"IPRD", "Album1"), (b"ITRK", "2")]);
    write_wav_tagged(&m.join("A - Album1").join("03.wav"), 44100, 0.2, &[(b"IPRD", "Album1")]);
    std::fs::remove_file(m.join("Loose Folder").join("untagged song.wav")).unwrap();
    let r3 = lib.rescan(false, |_| {}).unwrap();
    assert_eq!(r3.read_files, 2);
    assert_eq!(r3.added, 1);
    assert_eq!(r3.updated, 1);
    assert_eq!(r3.removed, 1);
    let s3 = lib.snapshot().unwrap();
    assert_eq!(s3.tracks.len(), 3);
    let two = by_title(&s3, "Two v2");
    assert_eq!(two.id, by_title(&s1, "Two").id, "id stable across rescans");
    let one3 = by_title(&s3, "One");
    assert_eq!(one3.id, one.id);
    assert!(one3.loved);
    assert_eq!(one3.play_count, 1);
    assert_eq!(s3.albums.len(), 1);

    // deleting a precious (loved) file marks it missing instead of deleting
    std::fs::remove_file(m.join("A - Album1").join("01.wav")).unwrap();
    let r4 = lib.rescan(false, |_| {}).unwrap();
    assert_eq!(r4.marked_missing, 1);
    let t = lib.track(one.id).unwrap().unwrap();
    assert!(t.missing);
    assert!(!lib.snapshot().unwrap().albums[0].track_ids.contains(&one.id));
    // it comes back with the same id
    write_wav_tagged(&m.join("A - Album1").join("01.wav"), 44100, 0.5, &[(b"INAM", "One"), (b"IART", "Art A"), (b"IPRD", "Album1"), (b"ITRK", "1")]);
    lib.rescan(false, |_| {}).unwrap();
    let t = lib.track(one.id).unwrap().unwrap();
    assert!(!t.missing);

    // offline root: nothing is removed
    let r5 = lib.scan(&[tmp.path().join("nope").to_string_lossy().into_owned(), root_of(tmp.path())], false, |_| {}).unwrap();
    assert_eq!(r5.removed, 0);

    // full rescan rereads everything but keeps ids
    let r6 = lib.rescan(true, |_| {}).unwrap();
    assert_eq!(r6.read_files, 3);
    assert_eq!(by_title(&lib.snapshot().unwrap(), "One").id, one.id);
}

const CUE: &str = "PERFORMER \"Cue Artist\"\nTITLE \"Cue Album\"\nREM DATE 1999\nREM GENRE Rock\nFILE \"image.wav\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"First\"\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    TITLE \"Second\"\n    PERFORMER \"Guest\"\n    INDEX 00 00:00:50\n    INDEX 01 00:01:00\n  TRACK 03 AUDIO\n    TITLE \"Third\"\n    INDEX 01 00:02:00\n";

#[test]
fn cue_image_becomes_virtual_tracks() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music").join("Cue Album");
    // cue says image.wav, the real file is image.wv? we use a wav named differently by case.
    write_wav(&m.join("Image.WAV"), 44100, 3.0);
    std::fs::write(m.join("album.cue"), CUE).unwrap();
    // split-files cue next to normal files is ignored
    let s = tmp.path().join("music").join("Split");
    write_wav(&s.join("01 a.wav"), 44100, 0.2);
    write_wav(&s.join("02 b.wav"), 44100, 0.2);
    std::fs::write(s.join("split.cue"), "FILE \"01 a.wav\" WAVE\n TRACK 01 AUDIO\n  INDEX 01 00:00:00\nFILE \"02 b.wav\" WAVE\n TRACK 02 AUDIO\n  INDEX 01 00:00:00\n").unwrap();

    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    let r = lib.rescan(false, |_| {}).unwrap();
    assert_eq!(r.cue_images, 1);
    assert_eq!(r.cue_tracks, 3);
    let snap = lib.snapshot().unwrap();
    assert_eq!(snap.tracks.len(), 5, "3 virtual + 2 split, image hidden");
    let first = by_title(&snap, "First");
    let second = by_title(&snap, "Second");
    let third = by_title(&snap, "Third");
    assert_eq!(first.cue_start, Some(0.0));
    assert_eq!(first.cue_end, Some(1.0));
    assert!((first.duration - 1.0).abs() < 1e-6);
    assert_eq!(second.artist, "Guest");
    assert_eq!(second.album_artist, "Cue Artist");
    assert_eq!(third.cue_end, None);
    assert!((third.duration - 1.0).abs() < 0.05, "{}", third.duration);
    assert_eq!(first.year, Some(1999));
    assert_eq!(first.genre, "Rock");
    assert_eq!(first.album, "Cue Album");
    let album = snap.albums.iter().find(|a| a.title == "Cue Album").unwrap();
    assert_eq!(album.track_ids, vec![first.id, second.id, third.id]);
    assert_eq!(album.artist, "Cue Artist");
    let src = lib.resolve_source(second.id).unwrap().unwrap();
    assert_eq!(src.cue_start, Some(1.0));
    assert!(src.path.to_string_lossy().ends_with("Image.WAV"));

    // unchanged rescan keeps virtual ids; editing the cue rereads
    let r2 = lib.rescan(false, |_| {}).unwrap();
    assert_eq!(r2.read_files, 0);
    std::thread::sleep(std::time::Duration::from_millis(20));
    std::fs::write(m.join("album.cue"), CUE.replace("\"Third\"", "\"Third (edit)\"")).unwrap();
    let r3 = lib.rescan(false, |_| {}).unwrap();
    assert_eq!(r3.read_files, 1);
    let snap = lib.snapshot().unwrap();
    assert_eq!(by_title(&snap, "Third (edit)").id, third.id);

    // removing the cue turns the image back into one normal track
    std::fs::remove_file(m.join("album.cue")).unwrap();
    lib.rescan(false, |_| {}).unwrap();
    let snap = lib.snapshot().unwrap();
    assert_eq!(snap.tracks.len(), 3);
    assert!(snap.tracks.iter().any(|t| t.title == "Image" && t.cue_start.is_none()));
}

#[test]
fn playlists_crud_and_m3u_roundtrip() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music").join("Alb");
    write_wav(&m.join("a.wav"), 44100, 0.2);
    write_wav(&m.join("b.wav"), 44100, 0.2);
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    lib.rescan(false, |_| {}).unwrap();

    // auto playlists exist once
    let pls = lib.playlists().unwrap();
    let ids: Vec<&str> = pls.iter().map(|p| p.id.as_str()).collect();
    assert_eq!(ids, vec!["all", "hires", "recent", "most", "loved"]);
    assert_eq!(pls[3].rule.as_deref(), Some("most-played"));
    assert_eq!(pls[0].kind, riff_core::PlaylistKind::Auto);
    drop(lib);
    let lib = lib_in(tmp.path());
    assert_eq!(lib.playlists().unwrap().len(), 5);

    let snap = lib.snapshot().unwrap();
    let a = by_title(&snap, "a").id;
    let b = by_title(&snap, "b").id;
    let p = lib.create_playlist("Mine", &[b, a]).unwrap();
    assert_eq!(p.id.len(), 8);
    lib.rename_playlist(&p.id, "Renamed").unwrap();
    lib.set_playlist_eq_preset(&p.id, Some("Rock")).unwrap();
    lib.set_playlist_tracks(&p.id, &[a, b, a]).unwrap();
    lib.set_playlist_order(&[p.id.clone(), "all".into()]).unwrap();
    let pls = lib.playlists().unwrap();
    assert_eq!(pls[0].id, p.id);
    assert_eq!(pls[1].id, "all");
    assert_eq!(pls[0].name, "Renamed");
    assert_eq!(pls[0].eq_preset.as_deref(), Some("Rock"));
    assert_eq!(pls[0].track_ids, vec![a, b, a]);
    assert!(lib.set_playlist_tracks("all", &[a]).is_err());

    // export → import
    let out = tmp.path().join("out.m3u8");
    lib.export_playlist(&p.id, &out).unwrap();
    let text = std::fs::read_to_string(&out).unwrap();
    assert!(text.contains("#EXTINF:0,a") || text.contains("#EXTINF:0, - a") || text.contains("a.wav"));
    let imported = lib.import_playlist_files(std::slice::from_ref(&out)).unwrap();
    assert_eq!(imported[0].name, "Renamed");
    assert_eq!(imported[0].track_ids, vec![a, b, a]);

    // relative paths + a file outside the roots (gets indexed, in_library = false)
    let outside = tmp.path().join("elsewhere").join("x.wav");
    write_wav(&outside, 44100, 0.2);
    let lst = tmp.path().join("music").join("rel.m3u");
    std::fs::write(&lst, "#EXTM3U\nAlb\\b.wav\n../elsewhere/x.wav\nmissing.wav\n").unwrap();
    let (pl, st) = lib.import_m3u(&lst, None, None).unwrap();
    assert_eq!(pl.name, "rel");
    assert_eq!(st.entries, 3);
    assert_eq!(st.matched, 2);
    assert_eq!(st.indexed, 1);
    assert_eq!(st.not_found.len(), 1);
    assert_eq!(pl.track_ids.len(), 2);
    assert_eq!(pl.track_ids[0], b);
    let snap = lib.snapshot().unwrap();
    let x = by_title(&snap, "x");
    assert!(!snap.albums.iter().any(|al| al.track_ids.contains(&x.id)), "out-of-library track not in albums");
    // outside track survives rescans (referenced by a playlist)
    lib.rescan(false, |_| {}).unwrap();
    assert!(lib.track(x.id).unwrap().is_some());

    lib.delete_playlist(&p.id).unwrap();
    assert!(lib.playlists().unwrap().iter().all(|q| q.id != p.id));
    assert!(lib.delete_playlist(&p.id).is_err());
}

#[test]
fn import_paths_returns_ids_in_order() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music").join("Alb");
    write_wav(&m.join("1.wav"), 44100, 0.1);
    write_wav(&m.join("2.wav"), 44100, 0.1);
    let drop_dir = tmp.path().join("drop");
    write_wav(&drop_dir.join("b.wav"), 44100, 0.1);
    write_wav(&drop_dir.join("a.wav"), 44100, 0.1);
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    lib.rescan(false, |_| {}).unwrap();
    let known = lib.snapshot().unwrap().tracks.iter().find(|t| t.title == "2").unwrap().id;
    let ids = lib.import_paths(&[m.join("2.wav"), drop_dir.clone()]).unwrap();
    assert_eq!(ids.len(), 3);
    assert_eq!(ids[0], known);
    let snap = lib.snapshot().unwrap();
    let t = |id: TrackId| snap.tracks.iter().find(|t| t.id == id).unwrap().title.clone();
    assert_eq!(t(ids[1]), "a");
    assert_eq!(t(ids[2]), "b");
    // second import does not duplicate
    assert_eq!(lib.import_paths(std::slice::from_ref(&drop_dir)).unwrap(), ids[1..].to_vec());
}

#[test]
fn waveforms_settings_details_covers() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music").join("Alb");
    write_wav_tagged(&m.join("1.wav"), 44100, 0.1, &[(b"INAM", "T"), (b"IGNR", "Jazz")]);
    // folder cover
    let mut img = image::RgbImage::new(600, 600);
    for p in img.pixels_mut() {
        *p = image::Rgb([200, 30, 30]);
    }
    img.save(m.join("cover.jpg")).unwrap();
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    lib.rescan(false, |_| {}).unwrap();
    let snap = lib.snapshot().unwrap();
    let t = &snap.tracks[0];
    lib.put_waveform(t.id, &[0.0, 0.5, 1.0]).unwrap();
    assert_eq!(lib.get_waveform(t.id).unwrap(), Some(vec![0.0, 0.5, 1.0]));
    assert_eq!(lib.get_waveform(9999).unwrap(), None);
    lib.set_setting("k", Some("v")).unwrap();
    assert_eq!(lib.get_setting("k").unwrap().as_deref(), Some("v"));
    let d = lib.track_details(t.id).unwrap();
    assert!(d.file_size > 0);
    assert!(d.tags.values().flatten().any(|v| v == "Jazz"), "{:?}", d.tags);

    let key = t.cover_key.clone().expect("cover key");
    let (mime, bytes) = lib.cover_bytes(&key, 100).unwrap();
    assert_eq!(mime, "image/jpeg");
    let im = image::load_from_memory(&bytes).unwrap();
    assert_eq!(im.width(), 128);
    // cache hit is identical
    assert_eq!(lib.cover_bytes(&key, 128).unwrap().1, bytes);
    assert!(lib.cover_bytes("a99999-0", 128).is_none());
}

#[test]
fn reads_do_not_block_during_scan() {
    let tmp = tempfile::tempdir().unwrap();
    for i in 0..40 {
        write_wav(&tmp.path().join("music").join(format!("A{}", i % 4)).join(format!("{i:02}.wav")), 8000, 0.05);
    }
    let lib = Arc::new(lib_in(tmp.path()));
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    let l2 = lib.clone();
    let h = std::thread::spawn(move || l2.rescan(true, |_| {}).unwrap());
    for _ in 0..50 {
        let _ = lib.snapshot().unwrap();
        let _ = lib.playlists().unwrap();
    }
    let rep = h.join().unwrap();
    assert_eq!(rep.audio_files, 40);
    assert_eq!(lib.snapshot().unwrap().tracks.len(), 40);
}

#[test]
fn watcher_reports_new_files() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("music");
    std::fs::create_dir_all(&root).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let _w = watch::watch_roots(&[root.to_string_lossy().into_owned()], std::time::Duration::from_millis(200), move |p| {
        let _ = tx.send(p);
    })
    .unwrap();
    std::thread::sleep(std::time::Duration::from_millis(100));
    write_wav(&root.join("new.wav"), 8000, 0.05);
    let got = rx.recv_timeout(std::time::Duration::from_secs(10)).expect("watcher event");
    assert!(got.is_empty() || got.iter().any(|p| p.to_string_lossy().contains("new.wav")), "{got:?}");
}

#[test]
fn library_is_send_sync() {
    fn assert_ss<T: Send + Sync>() {}
    assert_ss::<Library>();
}

#[test]
fn moved_files_keep_id_stats_and_playlists() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    write_wav_tagged(&m.join("Old").join("01.wav"), 44100, 0.5, &[(b"INAM", "Song"), (b"IART", "A"), (b"IPRD", "Alb")]);
    write_wav(&m.join("Old").join("02.wav"), 44100, 0.25);
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    lib.rescan(false, |_| {}).unwrap();
    let song = by_title(&lib.snapshot().unwrap(), "Song").clone();
    lib.record_play(song.id).unwrap();
    lib.set_loved(song.id, true).unwrap();
    let pl = lib.create_playlist("P", &[song.id]).unwrap();

    // move + rename into another folder
    std::fs::create_dir_all(m.join("New")).unwrap();
    std::fs::rename(m.join("Old").join("01.wav"), m.join("New").join("01 - Song.wav")).unwrap();
    let r = lib.rescan(false, |_| {}).unwrap();
    assert_eq!(r.moved, 1);
    assert_eq!(r.removed, 0);
    assert!(r.changed());
    let t = lib.track(song.id).unwrap().expect("same id after move");
    assert!(t.path.ends_with("01 - Song.wav"), "{}", t.path);
    assert_eq!(t.play_count, 1);
    assert!(t.loved && !t.missing);
    assert_eq!(lib.snapshot().unwrap().tracks.len(), 2);
    let p = lib.playlists().unwrap().into_iter().find(|p| p.id == pl.id).unwrap();
    assert_eq!(p.track_ids, vec![song.id]);

    // nothing changed → report says so (the glue then skips the 2.7 MB library:changed event)
    let r = lib.rescan(false, |_| {}).unwrap();
    assert!(!r.changed(), "{r:?}");

    // two identical copies appearing at once are ambiguous → no relink, old row goes missing
    std::fs::copy(m.join("New").join("01 - Song.wav"), m.join("New").join("copy1.wav")).unwrap();
    std::fs::rename(m.join("New").join("01 - Song.wav"), m.join("New").join("copy2.wav")).unwrap();
    let r = lib.rescan(false, |_| {}).unwrap();
    assert_eq!(r.moved, 0);
    assert!(lib.track(song.id).unwrap().unwrap().missing);
}

#[test]
fn custom_cover_keys_follow_the_setting() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music").join("Alb");
    write_wav_tagged(&m.join("1.wav"), 44100, 0.1, &[(b"INAM", "T"), (b"IART", "Art"), (b"IPRD", "Alb")]);
    let mut img = image::RgbImage::new(300, 300);
    img.pixels_mut().for_each(|p| *p = image::Rgb([10, 200, 10]));
    img.save(m.join("cover.jpg")).unwrap();
    let lib = lib_in(tmp.path());
    let cc = lib.paths().custom_covers.join("album_covers");
    std::fs::create_dir_all(&cc).unwrap();
    let mut red = image::RgbaImage::new(200, 200);
    red.pixels_mut().for_each(|p| *p = image::Rgba([250, 0, 0, 255]));
    red.save(cc.join("art__alb.png")).unwrap();
    std::fs::write(cc.join("index.json"), r#"{"byKey":{"art|alb":"art__alb.png"}}"#).unwrap();
    lib.reload_custom_covers();
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    lib.rescan(false, |_| {}).unwrap();

    let key_on = lib.snapshot().unwrap().albums[0].cover_key.clone().unwrap();
    assert!(store::is_custom_cover_key(&key_on), "{key_on}");
    let px = |key: &str| {
        let b = lib.cover_bytes(key, 64).unwrap().1;
        image::load_from_memory(&b).unwrap().to_rgb8().get_pixel(10, 10).0
    };
    assert!(px(&key_on)[0] > 200, "custom (red) cover served");

    lib.set_setting("custom_covers", Some("0")).unwrap();
    let snap = lib.snapshot().unwrap();
    let key_off = snap.albums[0].cover_key.clone().unwrap();
    assert_ne!(key_on, key_off, "URL must change when the source changes");
    assert!(!store::is_custom_cover_key(&key_off));
    assert_eq!(snap.tracks[0].cover_key.as_deref(), Some(key_off.as_str()));
    assert!(px(&key_off)[1] > 150, "folder (green) cover served");
    // an old custom URL still maps to the custom image (never to a wrong one)
    assert!(px(&key_on)[0] > 200);

    // stale thumbnails are pruned; current ones stay
    std::fs::write(lib.paths().covers_cache.join("a999-deadbeef-256.jpg"), b"x").unwrap();
    // a leftover temp file (old: a fresh one may be a thumbnail that is being written right now)
    let tmp_file = lib.paths().covers_cache.join("a1-00000000-64.tmp123");
    std::fs::write(&tmp_file, b"x").unwrap();
    let old = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
    std::fs::OpenOptions::new().write(true).open(&tmp_file).unwrap().set_modified(old).unwrap();
    let (n, _) = lib.prune_cover_cache().unwrap();
    assert_eq!(n, 2);
    assert!(lib.cover_bytes(&key_off, 64).is_some());
}

#[test]
fn computed_loudness_fills_missing_replaygain() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music").join("Alb");
    write_wav_tagged(&m.join("1.wav"), 44100, 1.0, &[(b"INAM", "One"), (b"IPRD", "Alb"), (b"IART", "A")]);
    write_wav_tagged(&m.join("2.wav"), 44100, 3.0, &[(b"INAM", "Two"), (b"IPRD", "Alb"), (b"IART", "A")]);
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    lib.rescan(false, |_| {}).unwrap();
    let snap = lib.snapshot().unwrap();
    let (one, two) = (by_title(&snap, "One").id, by_title(&snap, "Two").id);
    assert_eq!(lib.loudness_status().unwrap(), (0, 2));
    let albums = lib.loudness_pending_albums().unwrap();
    assert_eq!(albums.len(), 1);
    let job = lib.loudness_job(albums[0]).unwrap().unwrap();
    assert_eq!(job.tracks.iter().map(|t| t.id).collect::<Vec<_>>(), vec![one, two]);

    let changed = lib
        .put_loudness(
            job.album_id,
            &[(one, Some(TrackLoudness { lufs: -8.0, peak: 0.9 })), (two, Some(TrackLoudness { lufs: -14.0, peak: 1.0 }))],
            None,
        )
        .unwrap();
    assert_eq!(changed.len(), 2);
    let t1 = lib.track(one).unwrap().unwrap();
    assert_eq!(t1.rg_track_gain, Some(-10.0));
    assert_eq!(t1.rg_track_peak, Some(0.9));
    let ag = t1.rg_album_gain.unwrap();
    assert!(ag < -4.0 && ag > -10.0, "album gain between the tracks: {ag}");
    assert_eq!(t1.rg_album_peak, Some(1.0));
    assert_eq!(lib.resolve_source(two).unwrap().unwrap().rg_album_gain, Some(ag));
    assert_eq!(lib.loudness_status().unwrap(), (2, 2));
    assert!(lib.loudness_pending_albums().unwrap().is_empty());
    // survives a reopen (snapshot from DB uses COALESCE)
    drop(lib);
    let lib = lib_in(tmp.path());
    assert_eq!(lib.track(one).unwrap().unwrap().rg_track_gain, Some(-10.0));

    // a changed file becomes pending again; failed analysis is not retried
    std::thread::sleep(std::time::Duration::from_millis(20));
    write_wav_tagged(&m.join("1.wav"), 44100, 1.5, &[(b"INAM", "One"), (b"IPRD", "Alb"), (b"IART", "A")]);
    lib.rescan(false, |_| {}).unwrap();
    let job = lib.loudness_job(albums[0]).unwrap().unwrap();
    assert_eq!(job.tracks.len(), 1);
    lib.put_loudness(job.album_id, &[(one, None)], None).unwrap();
    // a measured album value is used when the results cover the whole album
    lib.reset_loudness().unwrap();
    let full = [(one, Some(TrackLoudness { lufs: -8.0, peak: 0.9 })), (two, Some(TrackLoudness { lufs: -14.0, peak: 1.0 }))];
    lib.put_loudness(job.album_id, &full, Some(TrackLoudness { lufs: -11.0, peak: 1.0 })).unwrap();
    assert_eq!(lib.track(two).unwrap().unwrap().rg_album_gain, Some(-7.0));
    assert!(lib.loudness_job(albums[0]).unwrap().is_none());
    lib.reset_loudness().unwrap();
    assert_eq!(lib.loudness_status().unwrap(), (0, 2));
}

#[test]
fn auto_eq_pass_curves_and_overrides() {
    use crate::autoeq::{centers, TrackSpectrum, BANDS};
    use riff_core::{AutoEqCurve, AutoEqOverride};
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    // three albums, two tracks each
    for a in ["Alb1", "Alb2", "Boomy"] {
        for t in ["1", "2"] {
            write_wav_tagged(&m.join(a).join(format!("{t}.wav")), 44100, 1.0, &[(b"INAM", &format!("{a}-{t}")), (b"IPRD", a), (b"IART", "X")]);
        }
    }
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    lib.rescan(false, |_| {}).unwrap();
    assert_eq!(lib.spectrum_status().unwrap(), (0, 6));
    let albums = lib.analysis_pending_albums().unwrap();
    assert_eq!(albums.len(), 3);
    let job = lib.analysis_job(albums[0]).unwrap().unwrap();
    assert!(job.tracks.iter().all(|t| t.loudness && t.spectrum));

    let c = centers();
    let flat: [f32; BANDS] = std::array::from_fn(|i| -20.0 - if c[i] > 5000.0 { 4.0 * (c[i] / 5000.0).log2() as f32 } else { 0.0 });
    let boomy: [f32; BANDS] = std::array::from_fn(|i| flat[i] + if c[i] < 160.0 { 6.0 } else { 0.0 });
    let snap = lib.snapshot().unwrap();
    let mut boomy_album = 0;
    for t in &snap.tracks {
        let s = if t.album == "Boomy" { boomy_album = t.album_id; boomy } else { flat };
        lib.put_spectra(&[(t.id, Some(TrackSpectrum { bands_db: s, secs: 60.0 }))]).unwrap();
    }
    assert_eq!(lib.spectrum_status().unwrap(), (6, 6));
    // loudness still pending (no RG tags) → the jobs only ask for loudness now
    let job = lib.analysis_job(albums[0]).unwrap().unwrap();
    assert!(job.tracks.iter().all(|t| t.loudness && !t.spectrum));

    assert!(lib.auto_eq_curves_stale().unwrap(), "spectra but no curves yet");
    assert_eq!(lib.recompute_auto_eq().unwrap(), 3);
    assert!(!lib.auto_eq_curves_stale().unwrap());
    let boomy_track = snap.tracks.iter().find(|t| t.album == "Boomy").unwrap();
    let flat_track = snap.tracks.iter().find(|t| t.album == "Alb1").unwrap();
    // reference = median → the two flat albums are balanced, the boomy one gets a bass cut
    assert_eq!(lib.auto_eq_for(flat_track.id, Some(flat_track.album_id)), None);
    let Some(AutoEqPick::Auto(cv)) = lib.auto_eq_for(boomy_track.id, Some(boomy_album)) else { panic!("no curve") };
    assert!(cv.bands_db[1] < -2.0, "{cv:?}");
    let info = lib.album_auto_eq(boomy_album, 0.5).unwrap();
    assert_eq!((info.tracks_analyzed, info.tracks_total), (2, 2));
    assert!(info.reasons.iter().any(|r| r.starts_with("гулкий низ")), "{info:?}");
    assert!((info.effective.as_ref().unwrap().bands_db[1] - cv.bands_db[1] * 0.5).abs() < 0.11);
    assert!(info.reference.starts_with("вся библиотека"), "{}", info.reference);

    // overrides: album off, album curve, track curve wins
    lib.set_album_auto_eq_override(boomy_album, Some(&AutoEqOverride::Off)).unwrap();
    assert_eq!(lib.auto_eq_for(boomy_track.id, Some(boomy_album)), None);
    let mine = AutoEqOverride::Curve { bands_db: vec![1.0; 10], preamp_db: -1.0 };
    lib.set_album_auto_eq_override(boomy_album, Some(&mine)).unwrap();
    assert_eq!(
        lib.auto_eq_for(boomy_track.id, Some(boomy_album)),
        Some(AutoEqPick::User(AutoEqCurve { bands_db: vec![1.0; 10], preamp_db: -1.0 }))
    );
    lib.set_track_auto_eq_override(boomy_track.id, Some(&AutoEqOverride::Off)).unwrap();
    assert_eq!(lib.auto_eq_for(boomy_track.id, Some(boomy_album)), None);
    lib.set_track_auto_eq_override(boomy_track.id, None).unwrap();
    lib.set_album_auto_eq_override(boomy_album, None).unwrap();
    assert!(matches!(lib.auto_eq_for(boomy_track.id, Some(boomy_album)), Some(AutoEqPick::Auto(_))));
    // survives reopen
    drop(lib);
    let lib = lib_in(tmp.path());
    assert!(matches!(lib.auto_eq_for(boomy_track.id, Some(boomy_album)), Some(AutoEqPick::Auto(_))));
    // a changed file needs a new spectrum
    std::thread::sleep(std::time::Duration::from_millis(20));
    write_wav_tagged(&m.join("Boomy").join("1.wav"), 44100, 1.5, &[(b"INAM", "Boomy-1"), (b"IPRD", "Boomy"), (b"IART", "X")]);
    lib.rescan(false, |_| {}).unwrap();
    assert_eq!(lib.spectrum_status().unwrap(), (5, 6));
    lib.reset_spectra().unwrap();
    assert_eq!(lib.spectrum_status().unwrap(), (0, 6));
}
