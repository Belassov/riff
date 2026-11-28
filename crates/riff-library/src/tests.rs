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
    // something huge that merely has the extension is refused before it is read
    let huge = tmp.path().join("movie.m3u8");
    std::fs::File::create(&huge).unwrap().set_len(crate::playlists::MAX_PLAYLIST_FILE_BYTES + 1).unwrap();
    let before = lib.playlists().unwrap().len();
    assert!(lib.import_m3u(&huge, None, None).unwrap_err().to_string().contains("not a playlist"));
    assert_eq!(lib.playlists().unwrap().len(), before);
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

/// Rewrite a cleanly closed database in the layout of a shipped build (`version` ≤ 3): the frozen
/// migration SQL creates the old schema and every row is copied over, ids included. What that
/// build did not have (`plays`, AUTOINCREMENT, the `dirty` flag …) is not in it.
fn rewrite_as_shipped_schema(db: &Path, version: usize) {
    let old = db.with_extension("old-schema");
    let out = Connection::open(&old).unwrap();
    for sql in crate::db::shipped_schema(version) {
        out.execute_batch(sql).unwrap();
    }
    out.execute("ATTACH DATABASE ?1 AS cur", [db.to_string_lossy()]).unwrap();
    for t in ["tracks", "albums", "playlists", "playlist_items", "waveforms", "settings", "album_eq", "eq_overrides"] {
        let cols: Vec<String> = {
            let mut st = out.prepare(&format!("SELECT name FROM main.pragma_table_info('{t}')")).unwrap();
            let v = st.query_map([], |r| r.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap();
            v
        };
        let cols = cols.join(", ");
        out.execute_batch(&format!("INSERT INTO main.{t} ({cols}) SELECT {cols} FROM cur.{t}")).unwrap();
    }
    out.execute_batch(&format!(
        "DELETE FROM main.settings WHERE key IN ('dirty', 'auto_eq_curves_ver', 'history_enabled');
         DETACH DATABASE cur;
         PRAGMA user_version = {version};"
    ))
    .unwrap();
    drop(out);
    for ext in ["", "-wal", "-shm"] {
        let mut p = db.as_os_str().to_owned();
        p.push(ext);
        let _ = std::fs::remove_file(PathBuf::from(p));
    }
    std::fs::rename(&old, db).unwrap();
}

/// The upgrade path through the whole `Library` (not just `db::open`): a library that a shipped
/// build (schema v3) scanned and used — real rows, play counts, ♥, a playlist with a duplicate
/// entry, a waveform — opened by this build. A backup is made first, nothing changes for the
/// user, the first scan finds nothing to do, the new history works, new tracks get fresh ids,
/// and the second open is a no-op.
#[test]
fn library_written_by_the_shipped_schema_upgrades_without_losing_anything() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    for (album, n) in [("Alpha", 3), ("Beta", 2)] {
        for i in 1..=n {
            let (title, no) = (format!("{album}-{i}"), i.to_string());
            write_wav_tagged(&m.join(album).join(format!("{i}.wav")), 44100, 0.4, &[(b"INAM", &title), (b"IART", "Artist"), (b"IPRD", album), (b"ITRK", &no)]);
        }
    }
    let db = tmp.path().join("data").join("library.sqlite");
    type Facts = (Vec<(TrackId, String, u32, bool, i64)>, Vec<(String, String, Vec<TrackId>)>);
    let facts = |lib: &Library| -> Facts {
        let s = lib.snapshot().unwrap();
        let mut tracks: Vec<_> = s.tracks.iter().map(|t| (t.id, t.path.clone(), t.play_count, t.loved, t.album_id)).collect();
        tracks.sort();
        let playlists = lib.playlists().unwrap().into_iter().map(|p| (p.id, p.name, p.track_ids)).collect();
        (tracks, playlists)
    };

    // a library as the user had it
    let (before, a, max_id) = {
        let lib = lib_in(tmp.path());
        lib.set_roots(&[root_of(tmp.path())]).unwrap();
        assert_eq!(lib.rescan(false, |_| {}).unwrap().added, 5);
        let s = lib.snapshot().unwrap();
        let (a, b, c) = (by_title(&s, "Alpha-1").id, by_title(&s, "Alpha-3").id, by_title(&s, "Beta-2").id);
        lib.record_play(a).unwrap();
        lib.record_play(a).unwrap();
        lib.record_play(c).unwrap();
        lib.set_loved(b, true).unwrap();
        lib.create_playlist("Мой плейлист", &[c, a, b, a]).unwrap();
        lib.put_waveform(a, &[0.25, 0.5, 1.0]).unwrap();
        (facts(&lib), a, s.tracks.iter().map(|t| t.id).max().unwrap())
    };
    rewrite_as_shipped_schema(&db, 3);
    {
        let c = Connection::open(&db).unwrap();
        assert_eq!(c.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0)).unwrap(), 3);
        assert_eq!(c.query_row("SELECT COUNT(*) FROM sqlite_master WHERE name IN ('plays', 'sqlite_sequence')", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
    }

    // first open by this build
    let lib = lib_in(tmp.path());
    let rep = lib.open_report().clone();
    assert_eq!(rep.version_before, 3);
    let backup = rep.backup.expect("a backup is made before migrating");
    {
        let b = Connection::open(&backup).unwrap();
        assert_eq!(b.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0)).unwrap(), 3, "the backup is the database as it was");
        assert_eq!(b.query_row("SELECT COUNT(*) FROM tracks", [], |r| r.get::<_, i64>(0)).unwrap(), 5);
        assert_eq!(b.query_row("SELECT COUNT(*) FROM playlist_items", [], |r| r.get::<_, i64>(0)).unwrap(), 4);
    }
    assert_eq!(facts(&lib), before, "ids, paths, play counts, ♥, albums and playlists are what they were");
    assert_eq!(lib.get_waveform(a).unwrap(), Some(vec![0.25, 0.5, 1.0]));
    let r = lib.rescan(false, |_| {}).unwrap();
    assert_eq!((r.audio_files, r.unchanged, r.added, r.updated, r.removed, r.marked_missing), (5, 5, 0, 0, 0, 0), "the first scan after the upgrade has nothing to do");
    assert_eq!(facts(&lib), before);
    // what the upgrade added works on the migrated database
    lib.add_play(a, crate::util::now_ms(), 12.0, true).unwrap();
    assert_eq!(lib.history_stats(riff_core::StatsRange::All).unwrap().plays, 1);
    write_wav_tagged(&m.join("Alpha").join("4.wav"), 44100, 0.4, &[(b"INAM", "Alpha-4"), (b"IART", "Artist"), (b"IPRD", "Alpha"), (b"ITRK", "4")]);
    assert_eq!(lib.rescan(false, |_| {}).unwrap().added, 1);
    let new_id = by_title(&lib.snapshot().unwrap(), "Alpha-4").id;
    assert!(new_id > max_id, "a new track gets an id above every old one ({new_id} vs {max_id})");
    drop(lib);

    // second open: nothing to migrate, no second backup, clean shutdown remembered
    let lib = lib_in(tmp.path());
    let rep = lib.open_report();
    assert_eq!((rep.version_before, rep.backup.clone(), rep.was_dirty), (crate::db::SCHEMA_VERSION, None, false));
    assert_eq!(crate::db::list_backups(&db), vec![backup]);
    assert_eq!(lib.snapshot().unwrap().tracks.len(), 6);
    assert_eq!(lib.history_stats(riff_core::StatsRange::All).unwrap().plays, 1);
}

/// App exit while everything is busy: full rescans in a loop, play counts, ♥, history rows and
/// playlist edits from several threads. `cancel_scan` + `shutdown` (what the glue's exit path
/// calls) must return quickly — no waiting for the scan, no deadlock with the writers — writes
/// that land after it must be safe, and after a reopen every acknowledged write is there.
#[test]
fn shutdown_under_load_is_quick_and_loses_no_acknowledged_write() {
    use std::sync::atomic::AtomicUsize;
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    for i in 0..40 {
        let title = format!("T{i}");
        write_wav_tagged(&m.join(format!("Album {}", i / 8)).join(format!("{i}.wav")), 44100, 0.1, &[(b"INAM", &title), (b"IART", "A"), (b"IPRD", "Alb")]);
    }
    let lib = Arc::new(lib_in(tmp.path()));
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    lib.rescan(false, |_| {}).unwrap();
    let ids: Vec<TrackId> = lib.snapshot().unwrap().tracks.iter().map(|t| t.id).collect();
    let pl = lib.create_playlist("load", &ids[..3]).unwrap();

    let stop = Arc::new(AtomicBool::new(false));
    let (plays, history, edits) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let mut threads = Vec::new();
    {
        // the scanner: full rescans back to back (cancelled ones write nothing)
        let (lib, stop) = (lib.clone(), stop.clone());
        threads.push(std::thread::spawn(move || {
            while !stop.load(Ordering::SeqCst) {
                match lib.rescan(true, |_| {}) {
                    Ok(_) => {}
                    Err(e) => assert!(e.downcast_ref::<ScanCancelled>().is_some(), "{e:#}"),
                }
            }
        }));
    }
    for w in 0..3usize {
        let (lib, stop, ids, pl) = (lib.clone(), stop.clone(), ids.clone(), pl.id.clone());
        let (plays, history, edits) = (plays.clone(), history.clone(), edits.clone());
        threads.push(std::thread::spawn(move || {
            let mut i = w;
            while !stop.load(Ordering::SeqCst) {
                let id = ids[i % ids.len()];
                match w {
                    0 => {
                        lib.record_play(id).unwrap();
                        plays.fetch_add(1, Ordering::SeqCst);
                    }
                    1 => {
                        lib.add_play(id, crate::util::now_ms(), 30.0, true).unwrap();
                        history.fetch_add(1, Ordering::SeqCst);
                    }
                    _ => {
                        lib.set_loved(id, i % 2 == 0).unwrap();
                        lib.set_playlist_tracks(&pl, &ids[..(i % 7) + 1]).unwrap();
                        edits.store((i % 7) + 1, Ordering::SeqCst);
                    }
                }
                let _ = lib.snapshot().unwrap(); // the UI and the engine's resolver keep reading
                i += 1;
            }
        }));
    }
    std::thread::sleep(std::time::Duration::from_millis(300));

    // the exit path
    let t = std::time::Instant::now();
    lib.cancel_scan();
    lib.shutdown();
    let took = t.elapsed();
    assert!(took < std::time::Duration::from_secs(2), "shutdown took {took:?}");
    // the process is still alive for a moment: late writes must neither panic nor corrupt anything
    std::thread::sleep(std::time::Duration::from_millis(100));
    stop.store(true, Ordering::SeqCst);
    for t in threads {
        t.join().expect("no thread panicked");
    }
    let (plays, history, last_len) = (plays.load(Ordering::SeqCst), history.load(Ordering::SeqCst), edits.load(Ordering::SeqCst));
    assert!(plays > 0 && history > 0 && last_len > 0, "the writers really ran ({plays}, {history}, {last_len})");
    drop(lib); // (the process would simply end here)

    let lib = lib_in(tmp.path());
    {
        let c = lib.reader();
        crate::db::quick_check(&c).unwrap();
    }
    let s = lib.snapshot().unwrap();
    assert_eq!(s.tracks.len(), 40, "the cancelled / repeated full rescans removed nothing");
    assert_eq!(s.tracks.iter().map(|t| t.play_count as usize).sum::<usize>(), plays, "every counted play is on disk");
    assert_eq!(lib.history_stats(riff_core::StatsRange::All).unwrap().plays as usize, history, "every history row is on disk");
    assert_eq!(lib.playlists().unwrap().into_iter().find(|p| p.id == pl.id).unwrap().track_ids, ids[..last_len].to_vec(), "the last playlist edit is on disk");
}

/// Files the tag reader could not parse sat in the library with duration 0 (0.1.0 had no ffmpeg
/// fallback). The first scan of a build that has one reads exactly those rows again — once: what
/// still has no duration afterwards is left alone until the file changes. Ids, play counts and
/// everything else about the rows stay.
#[test]
fn rows_left_at_duration_zero_are_read_again_exactly_once() {
    use crate::tags::{FileInfo, ReadStatus};
    use std::sync::atomic::AtomicUsize;
    if crate::ffprobe::ffmpeg_path().is_none() {
        eprintln!("skipped: no ffmpeg on this machine (the retry only runs when the fallback can)");
        return;
    }
    /// The real reader, except: `odd.wav` has no duration / tags until `fixed` (= the old reader
    /// vs. the one with the fallback), `dead.wav` never has.
    #[derive(Default)]
    struct Io {
        fixed: AtomicBool,
        reads: AtomicUsize,
    }
    impl crate::scan::ScanIo for Io {
        fn read_tags(&self, path: &Path, read_art: bool) -> (FileInfo, ReadStatus) {
            self.reads.fetch_add(1, Ordering::SeqCst);
            let (info, status) = crate::tags::read_file_status(path, read_art);
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if name == "dead.wav" || (name == "odd.wav" && !self.fixed.load(Ordering::SeqCst)) {
                return (FileInfo { codec: "WAV".into(), lossless: true, channels: 2, ..Default::default() }, ReadStatus::Unparsed);
            }
            (info, status)
        }
    }
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music").join("Album");
    for (file, title) in [("good.wav", "Good"), ("odd.wav", "Odd"), ("dead.wav", "Dead")] {
        write_wav_tagged(&m.join(file), 44100, 0.5, &[(b"INAM", title), (b"IART", "Artist"), (b"IPRD", "Album")]);
    }
    let lib = lib_in(tmp.path());
    let io = Arc::new(Io::default());
    lib.set_scan_io(io.clone());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    lib.rescan(false, |_| {}).unwrap();
    assert_eq!(io.reads.load(Ordering::SeqCst), 3);
    let s = lib.snapshot().unwrap();
    let odd = by_title(&s, "odd").clone(); // no tags → the file name
    assert_eq!((odd.duration, by_title(&s, "dead").duration, by_title(&s, "Good").duration > 0.0), (0.0, 0.0, true));
    lib.record_play(odd.id).unwrap();
    // … which is how the previous version left the database
    lib.set_setting("ffprobe_retry", None).unwrap();

    // the build with the fallback: both zero rows are read again, nothing else
    io.fixed.store(true, Ordering::SeqCst);
    let r = lib.rescan(false, |_| {}).unwrap();
    assert_eq!((io.reads.load(Ordering::SeqCst), r.unchanged, r.added, r.removed), (5, 1, 0, 0));
    let s = lib.snapshot().unwrap();
    let fixed = by_title(&s, "Odd");
    assert_eq!((fixed.id, fixed.play_count, fixed.artist.as_str()), (odd.id, 1, "Artist"), "same row, now with its tags");
    assert!(fixed.duration > 0.4);
    assert_eq!(by_title(&s, "dead").duration, 0.0);

    // later scans: the file that still has no duration is not read again and again
    for _ in 0..2 {
        let r = lib.rescan(false, |_| {}).unwrap();
        assert_eq!((io.reads.load(Ordering::SeqCst), r.unchanged), (5, 3));
    }
    // … until it changes
    std::thread::sleep(std::time::Duration::from_millis(20));
    write_wav_tagged(&m.join("dead.wav"), 44100, 0.7, &[(b"INAM", "Dead")]);
    lib.rescan(false, |_| {}).unwrap();
    assert_eq!(io.reads.load(Ordering::SeqCst), 6);
}
