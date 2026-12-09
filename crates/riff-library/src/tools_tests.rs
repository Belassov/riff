//! Integration tests of the library tools (history/stats, duplicates, missing files, smart playlists).

use crate::history::DAY_MS;
use crate::testutil::write_wav_tagged;
use crate::{Library, LibraryPaths};
use riff_core::{LibrarySnapshot, PlaylistKind, StatsRange, Track};
use std::path::Path;

fn lib_in(dir: &Path) -> Library {
    Library::open(LibraryPaths::in_dir(&dir.join("data"))).unwrap()
}

fn by_title<'a>(s: &'a LibrarySnapshot, t: &str) -> &'a Track {
    s.tracks.iter().find(|x| x.title == t).unwrap_or_else(|| panic!("no track {t}"))
}

fn song(dir: &Path, album: &str, file: &str, title: &str, artist: &str, secs: f64) {
    write_wav_tagged(&dir.join("music").join(album).join(file), 44100, secs, &[(b"INAM", title), (b"IART", artist), (b"IPRD", album)]);
}

fn scanned(dir: &Path) -> Library {
    let lib = lib_in(dir);
    lib.set_roots(&[dir.join("music").to_string_lossy().into_owned()]).unwrap();
    lib.rescan(false, |_| {}).unwrap();
    lib
}

#[test]
fn history_stats_ranges_tops_and_clear() {
    let tmp = tempfile::tempdir().unwrap();
    song(tmp.path(), "Alb A", "1.wav", "A1", "Artist A", 0.3);
    song(tmp.path(), "Alb A", "2.wav", "A2", "Artist A", 0.3);
    song(tmp.path(), "Alb B", "1.wav", "B1", "Artist B", 0.3);
    let lib = scanned(tmp.path());
    let snap = lib.snapshot().unwrap();
    let (a1, a2, b1) = (by_title(&snap, "A1").id, by_title(&snap, "A2").id, by_title(&snap, "B1").id);

    // empty history
    let s = lib.history_stats(StatsRange::All).unwrap();
    assert_eq!((s.plays, s.total_plays, s.streak), (0, 0, 0));
    assert_eq!(s.heat.len(), 168);

    let now = crate::util::now_ms();
    // today: A1 ×2, A2 ×1; yesterday: B1; 100 days ago: B1 (first B play), 400 days ago: A1
    lib.add_play(a1, now, 200.0, true).unwrap();
    lib.add_play(a1, now - 120_000, 100.0, false).unwrap();
    lib.add_play(a2, now - 180_000, 50.0, true).unwrap();
    lib.add_play(b1, now - DAY_MS, 300.0, true).unwrap();
    lib.add_play(b1, now - 100 * DAY_MS, 10.0, true).unwrap();
    lib.add_play(a1, now - 400 * DAY_MS, 1.0, true).unwrap();
    assert_eq!(lib.history_count().unwrap(), 6);

    let w = lib.history_stats(StatsRange::Week).unwrap();
    assert_eq!(w.plays, 4);
    assert!((w.seconds - 650.0).abs() < 1e-6);
    assert_eq!((w.tracks, w.artists, w.albums), (3, 2, 2));
    assert_eq!(w.total_plays, 6);
    assert_eq!(w.first_play_at, Some(now - 400 * DAY_MS));
    // tops: most plays first, ties by time
    assert_eq!(w.top_tracks.iter().map(|e| e.title.as_str()).collect::<Vec<_>>(), vec!["A1", "B1", "A2"]);
    assert_eq!(w.top_tracks[0].track_id, Some(a1));
    assert_eq!((w.top_tracks[0].plays, w.top_tracks[0].subtitle.as_str()), (2, "Artist A"));
    assert_eq!(w.top_artists.iter().map(|e| (e.title.as_str(), e.plays)).collect::<Vec<_>>(), vec![("Artist A", 3), ("Artist B", 1)]);
    assert_eq!(w.top_albums[0].title, "Alb A");
    assert_eq!(w.top_albums[0].album_id, Some(by_title(&snap, "A1").album_id));
    assert_eq!(w.top_artists[0].album_id, w.top_albums[0].album_id);
    // every listened second lands in exactly one weekday × hour cell
    assert!((w.heat.iter().sum::<f64>() - w.seconds).abs() < 1e-6);
    // WAV = lossless, 16/44.1 → not hi-res
    assert!((w.lossless_seconds - 650.0).abs() < 1e-6 && w.hires_seconds == 0.0 && w.lossy_seconds == 0.0);
    assert_eq!(w.codecs.len(), 1);
    assert_eq!(w.codecs[0].codec, "WAV");
    // new in the window: A2 only (A1 and B1 were heard before)
    assert_eq!((w.new_tracks, w.new_albums, w.new_artists), (1, 0, 0));
    assert!(w.new_album_list.is_empty());
    // listened today and yesterday
    assert_eq!(w.streak, 2);
    assert_eq!(w.best_streak, 2);

    let y = lib.history_stats(StatsRange::Year).unwrap();
    assert_eq!(y.plays, 5);
    // B1's first play (100 days ago) is inside the year → artist B and album B are new
    assert_eq!((y.new_tracks, y.new_albums, y.new_artists), (2, 1, 1));
    assert_eq!(y.new_album_list[0].title, "Alb B");
    let all = lib.history_stats(StatsRange::All).unwrap();
    assert_eq!((all.plays, all.new_tracks, all.from), (6, 0, None));

    // cached until the history changes
    let again = lib.history_stats(StatsRange::Week).unwrap();
    assert!(std::sync::Arc::ptr_eq(&w, &again));
    lib.add_play(a2, now, 30.0, true).unwrap();
    assert_eq!(lib.history_stats(StatsRange::Week).unwrap().plays, 5);

    // survives reopen; clear empties everything but keeps play counts
    lib.record_play(a1).unwrap();
    drop(lib);
    let lib = lib_in(tmp.path());
    assert_eq!(lib.history_stats(StatsRange::All).unwrap().plays, 7);
    assert_eq!(lib.clear_history().unwrap(), 7);
    let s = lib.history_stats(StatsRange::All).unwrap();
    assert_eq!((s.plays, s.total_plays, s.first_play_at), (0, 0, None));
    assert_eq!(lib.track(a1).unwrap().unwrap().play_count, 1);
}

#[test]
fn duplicates_and_missing_cleanup() {
    let tmp = tempfile::tempdir().unwrap();
    song(tmp.path(), "Album", "1.wav", "Same Song", "Band", 0.5);
    song(tmp.path(), "Best Of", "7.wav", "same song!", "BAND", 0.6);
    song(tmp.path(), "Album", "2.wav", "Other", "Band", 0.5);
    let lib = scanned(tmp.path());
    let snap = lib.snapshot().unwrap();
    let (one, two) = (by_title(&snap, "Same Song").id, by_title(&snap, "same song!").id);

    let groups = lib.find_duplicates(false).unwrap();
    assert_eq!(groups.len(), 1);
    let mut ids: Vec<_> = groups[0].tracks.iter().map(|t| t.id).collect();
    ids.sort();
    let mut want = vec![one, two];
    want.sort();
    assert_eq!(ids, want);
    assert!(groups[0].tracks.iter().all(|t| t.file_size > 44));
    // equal quality → the bigger file first
    assert_eq!(groups[0].tracks[0].id, two);
    assert!(lib.find_duplicates(true).unwrap().is_empty(), "different albums");

    // a file with history / playlist membership disappears → marked missing, then removed on request
    let pl = lib.create_playlist("P", &[one, two]).unwrap();
    lib.record_play(two).unwrap();
    lib.add_play(two, crate::util::now_ms(), 40.0, true).unwrap();
    std::fs::remove_file(tmp.path().join("music").join("Best Of").join("7.wav")).unwrap();
    lib.rescan(false, |_| {}).unwrap();
    assert!(lib.track(two).unwrap().unwrap().missing);
    assert!(lib.find_duplicates(false).unwrap().is_empty(), "missing files are not duplicates");

    // present tracks and unknown ids are never removed
    assert_eq!(lib.remove_missing_tracks(&[one, 999_999]).unwrap(), 0);
    assert!(lib.track(one).unwrap().is_some());
    assert_eq!(lib.remove_missing_tracks(&[two, one]).unwrap(), 1);
    assert!(lib.track(two).unwrap().is_none());
    assert_eq!(lib.playlists().unwrap().iter().find(|p| p.id == pl.id).unwrap().track_ids, vec![one]);
    // the listened time stays in the totals, but not in the top lists
    let s = lib.history_stats(StatsRange::All).unwrap();
    assert_eq!((s.plays, s.tracks), (1, 0));
    assert!(s.top_tracks.is_empty());
    // the file on disk of the remaining copy was not touched
    assert!(tmp.path().join("music").join("Album").join("1.wav").is_file());
}

#[test]
fn smart_playlists_store_rules_and_export_ids() {
    let tmp = tempfile::tempdir().unwrap();
    song(tmp.path(), "Album", "1.wav", "One", "Band", 0.3);
    song(tmp.path(), "Album", "2.wav", "Two", "Band", 0.3);
    let lib = scanned(tmp.path());
    let snap = lib.snapshot().unwrap();
    let (one, two) = (by_title(&snap, "One").id, by_title(&snap, "Two").id);

    let rule = r#"smart:{"v":1,"match":"all","conditions":[{"field":"playCount","op":"is","value":0}]}"#;
    let p = lib.create_smart_playlist("Недослушанное", rule).unwrap();
    assert_eq!(p.kind, PlaylistKind::Auto);
    let listed = lib.playlists().unwrap();
    let got = listed.iter().find(|x| x.id == p.id).unwrap();
    assert_eq!(got.rule.as_deref(), Some(rule));
    assert_eq!(got.name, "Недослушанное");
    assert!(got.track_ids.is_empty());
    assert_eq!(listed.last().unwrap().id, p.id, "appended to the sidebar");

    // invalid rules are refused; built-in / normal playlists cannot get a smart rule
    assert!(lib.create_smart_playlist("x", "all").is_err());
    assert!(lib.create_smart_playlist("x", "smart:not json").is_err());
    assert!(lib.create_smart_playlist("x", "smart:[1]").is_err());
    let rule2 = r#"smart:{"v":1,"match":"any","conditions":[]}"#;
    assert!(lib.set_playlist_rule("all", rule2).is_err());
    let normal = lib.create_playlist("N", &[one]).unwrap();
    assert!(lib.set_playlist_rule(&normal.id, rule2).is_err());
    assert!(lib.set_playlist_rule("nope", rule2).is_err());
    lib.set_playlist_rule(&p.id, rule2).unwrap();
    assert_eq!(lib.playlists().unwrap().iter().find(|x| x.id == p.id).unwrap().rule.as_deref(), Some(rule2));
    assert!(lib.set_playlist_tracks(&p.id, &[one]).is_err(), "contents are computed");

    // atomic rename + rule update
    assert!(lib.update_smart_playlist("all", "X", rule2).is_err());
    assert!(lib.update_smart_playlist(&normal.id, "X", rule2).is_err());
    lib.update_smart_playlist(&p.id, "Недослушанное", rule2).unwrap();

    // export: the UI passes the resolved ids (the plain export refuses smart rules)
    let out = tmp.path().join("smart.m3u8");
    assert!(lib.export_playlist(&p.id, &out).is_err());
    lib.export_playlist_ids(&p.id, &out, &[two, 424_242, one]).unwrap();
    let text = std::fs::read_to_string(&out).unwrap();
    assert!(text.contains("#PLAYLIST:Недослушанное"));
    let (two_at, one_at) = (text.find("2.wav").unwrap(), text.find("1.wav").unwrap());
    assert!(two_at < one_at, "order as passed");
    let imported = lib.import_playlist_files(std::slice::from_ref(&out)).unwrap();
    assert_eq!(imported[0].track_ids, vec![two, one]);

    // rename / delete work like for any playlist
    lib.rename_playlist(&p.id, "Новое имя").unwrap();
    lib.delete_playlist(&p.id).unwrap();
    assert!(lib.playlists().unwrap().iter().all(|x| x.id != p.id));
}

#[test]
fn duplicate_freeze_and_unfreeze_playlists() {
    let tmp = tempfile::tempdir().unwrap();
    song(tmp.path(), "Album", "1.wav", "One", "Band", 0.3);
    song(tmp.path(), "Album", "2.wav", "Two", "Band", 0.3);
    let lib = scanned(tmp.path());
    let snap = lib.snapshot().unwrap();
    let (one, two) = (by_title(&snap, "One").id, by_title(&snap, "Two").id);
    let ids = |l: &Library| l.playlists().unwrap().into_iter().map(|p| p.id).collect::<Vec<_>>();

    // duplicate a normal playlist: items + Auto-EQ preset, placed right below the original
    let a = lib.create_playlist("A", &[two, one]).unwrap();
    lib.set_playlist_eq_preset(&a.id, Some("Rock")).unwrap();
    let last = lib.create_playlist("Last", &[]).unwrap();
    let copy = lib.duplicate_playlist(&a.id, "A (copy)").unwrap();
    let order = ids(&lib);
    let at = order.iter().position(|x| *x == a.id).unwrap();
    assert_eq!(order[at + 1], copy.id, "the copy sits right below the original");
    assert_eq!(order.last(), Some(&last.id));
    let got = lib.playlists().unwrap().into_iter().find(|p| p.id == copy.id).unwrap();
    assert_eq!((got.name.as_str(), got.kind, got.track_ids.clone(), got.eq_preset.as_deref()), ("A (copy)", PlaylistKind::Normal, vec![two, one], Some("Rock")));
    // independent of the original
    lib.set_playlist_tracks(&copy.id, &[one]).unwrap();
    assert_eq!(lib.playlists().unwrap().into_iter().find(|p| p.id == a.id).unwrap().track_ids, vec![two, one]);

    // duplicate a smart playlist: the rule is copied; built-in ones are refused
    let rule = r#"smart:{"v":1,"match":"all","conditions":[]}"#;
    let s = lib.create_smart_playlist("S", rule).unwrap();
    let s2 = lib.duplicate_playlist(&s.id, "S2").unwrap();
    assert_eq!((s2.kind, s2.rule.as_deref()), (PlaylistKind::Auto, Some(rule)));
    assert!(lib.duplicate_playlist("all", "x").is_err());
    assert!(lib.duplicate_playlist("nope", "x").is_err());

    // freeze: same id / place, normal, the given items; the old rule comes back for the undo
    let before = ids(&lib);
    assert_eq!(lib.freeze_playlist(&s.id, &[one]).unwrap(), rule);
    assert_eq!(ids(&lib), before);
    let f = lib.playlists().unwrap().into_iter().find(|p| p.id == s.id).unwrap();
    assert_eq!((f.kind, f.rule.clone(), f.track_ids.clone(), f.name.as_str()), (PlaylistKind::Normal, None, vec![one], "S"));
    assert!(lib.freeze_playlist(&s.id, &[one]).is_err(), "already normal");
    assert!(lib.freeze_playlist("loved", &[one]).is_err(), "built-in");
    // unfreeze: back to the smart rule, no stored items
    lib.unfreeze_playlist(&s.id, rule).unwrap();
    let u = lib.playlists().unwrap().into_iter().find(|p| p.id == s.id).unwrap();
    assert_eq!((u.kind, u.rule.as_deref(), u.track_ids.len()), (PlaylistKind::Auto, Some(rule), 0));
    assert!(lib.unfreeze_playlist(&s.id, rule).is_err(), "already smart");
    assert!(lib.unfreeze_playlist(&a.id, "all").is_err(), "only smart rules");
}
