//! Tests of the round-2 audit fixes: data-safety of the scanner (unreadable cue sheets, I/O
//! errors, cancelled scans), id stability, moved-file detection, cover-cache pruning, analysis
//! writes, and the hard guarantee that nothing is ever written into a library root.

use super::*;
use crate::scan::ScanIo;
use crate::tags::{FileInfo, ReadStatus};
use crate::testutil::{write_wav, write_wav_tagged};
use riff_core::AutoEqOverride;
use std::time::Duration;

fn lib_in(dir: &Path) -> Library {
    Library::open(LibraryPaths::in_dir(&dir.join("data"))).unwrap()
}

fn root_of(dir: &Path) -> String {
    dir.join("music").to_string_lossy().into_owned()
}

fn by_title<'a>(s: &'a LibrarySnapshot, t: &str) -> &'a Track {
    s.tracks.iter().find(|x| x.title == t).unwrap_or_else(|| panic!("no track {t}"))
}

fn scan(lib: &Library) -> ScanReport {
    lib.rescan(false, |_| {}).unwrap()
}

fn playlist(lib: &Library, id: &str) -> Vec<TrackId> {
    lib.playlists().unwrap().into_iter().find(|p| p.id == id).unwrap().track_ids
}

fn sql_i64(lib: &Library, sql: &str) -> i64 {
    lib.reader().query_row(sql, [], |r| r.get(0)).unwrap()
}

/// Fault injection for the scanner's file-system access.
#[derive(Default)]
struct Faults {
    dirs: Mutex<Vec<PathBuf>>,
    cues: Mutex<Vec<PathBuf>>,
    tags: Mutex<Vec<PathBuf>>,
    reads: AtomicU64,
    on_read: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

impl Faults {
    fn clear(&self) {
        self.dirs.lock().clear();
        self.cues.lock().clear();
        self.tags.lock().clear();
        *self.on_read.lock() = None;
    }
}

fn injected() -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::PermissionDenied, "injected fault")
}

impl ScanIo for Faults {
    fn dir_error(&self, dir: &Path) -> Option<std::io::Error> {
        self.dirs.lock().iter().any(|d| d == dir).then(injected)
    }
    fn read_cue(&self, path: &Path) -> std::io::Result<Vec<u8>> {
        if self.cues.lock().iter().any(|c| c == path) {
            return Err(injected());
        }
        std::fs::read(path)
    }
    fn read_tags(&self, path: &Path, read_art: bool) -> (FileInfo, ReadStatus) {
        self.reads.fetch_add(1, Ordering::SeqCst);
        if let Some(f) = self.on_read.lock().as_ref() {
            f();
        }
        if self.tags.lock().iter().any(|t| t == path) {
            return (FileInfo { codec: "WAV".into(), lossless: true, channels: 2, ..Default::default() }, ReadStatus::Transient);
        }
        crate::tags::read_file_status(path, read_art)
    }
}

fn with_faults(lib: &Library) -> Arc<Faults> {
    let f = Arc::new(Faults::default());
    lib.set_scan_io(f.clone());
    f
}

// ------------------------------------------------------------------------------------------------
// 1. CUE sheets: unreadable ≠ deleted; every deletion respects precious rows
// ------------------------------------------------------------------------------------------------

const CUE3: &str = "PERFORMER \"Cue Artist\"\nTITLE \"Cue Album\"\nFILE \"image.wav\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"First\"\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    TITLE \"Second\"\n    INDEX 01 00:01:00\n  TRACK 03 AUDIO\n    TITLE \"Third\"\n    INDEX 01 00:02:00\n";

struct CueLib {
    _tmp: tempfile::TempDir,
    dir: PathBuf,
    lib: Library,
    ids: [TrackId; 3],
    pl: String,
}

/// An image with three virtual tracks: First is in a playlist, Second has a play + ♥, Third has
/// nothing to lose.
fn cue_lib() -> CueLib {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("music").join("Cue Album");
    write_wav(&dir.join("image.wav"), 44100, 3.0);
    std::fs::write(dir.join("album.cue"), CUE3).unwrap();
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    let r = scan(&lib);
    assert_eq!((r.cue_tracks, r.added), (3, 3));
    let s = lib.snapshot().unwrap();
    let ids = [by_title(&s, "First").id, by_title(&s, "Second").id, by_title(&s, "Third").id];
    let pl = lib.create_playlist("P", &[ids[0], ids[1], ids[2]]).unwrap().id;
    lib.set_playlist_tracks(&pl, &[ids[0]]).unwrap();
    lib.record_play(ids[1]).unwrap();
    lib.set_loved(ids[1], true).unwrap();
    CueLib { _tmp: tmp, dir, lib, ids, pl }
}

fn assert_cue_intact(c: &CueLib, what: &str) {
    let s = c.lib.snapshot().unwrap();
    assert_eq!(s.tracks.len(), 3, "{what}");
    for (id, title) in c.ids.iter().zip(["First", "Second", "Third"]) {
        let t = s.tracks.iter().find(|t| t.id == *id).unwrap_or_else(|| panic!("{what}: {title} lost its id"));
        assert_eq!(t.title, title, "{what}");
        assert!(!t.missing, "{what}");
    }
    let second = s.tracks.iter().find(|t| t.id == c.ids[1]).unwrap();
    assert_eq!((second.play_count, second.loved), (1, true), "{what}");
    assert_eq!(playlist(&c.lib, &c.pl), vec![c.ids[0]], "{what}");
    assert_eq!(s.albums.len(), 1, "{what}");
    assert_eq!(s.albums[0].track_ids, c.ids.to_vec(), "{what}");
}

/// The auditor's repro: the cue is held open without sharing while a scan runs. It used to
/// delete all three tracks, the playlist entry, the play count and the ♥.
#[test]
#[cfg(windows)]
fn locked_cue_sheet_does_not_delete_its_tracks() {
    use std::os::windows::fs::OpenOptionsExt;
    let c = cue_lib();
    let lock = std::fs::OpenOptions::new().read(true).share_mode(0).open(c.dir.join("album.cue")).unwrap();
    assert!(std::fs::read(c.dir.join("album.cue")).is_err(), "the sheet really is unreadable now");
    for full in [false, true] {
        let r = c.lib.rescan(full, |_| {}).unwrap();
        assert_eq!((r.removed, r.added, r.retired, r.marked_missing, r.held), (0, 0, 0, 0, 1), "{r:?}");
        assert_cue_intact(&c, "while locked");
    }
    drop(lock);
    let r = scan(&c.lib);
    assert_eq!((r.removed, r.added, r.held), (0, 0, 0), "{r:?}");
    assert_cue_intact(&c, "after unlock");
}

/// Same through the injected reader, plus a sheet caught half-saved (empty file).
#[test]
fn unreadable_or_empty_cue_sheet_keeps_everything() {
    let c = cue_lib();
    let f = with_faults(&c.lib);
    f.cues.lock().push(c.dir.join("album.cue"));
    let r = scan(&c.lib);
    assert_eq!((r.removed, r.added, r.held), (0, 0, 1), "{r:?}");
    assert!(!r.changed(), "nothing for the UI to refresh: {r:?}");
    assert_cue_intact(&c, "read error");
    f.clear();
    // an editor truncated the file and has not written it back yet
    std::thread::sleep(Duration::from_millis(20));
    std::fs::write(c.dir.join("album.cue"), b"").unwrap();
    let r = scan(&c.lib);
    assert_eq!((r.removed, r.added, r.held), (0, 0, 1), "{r:?}");
    assert_cue_intact(&c, "empty sheet");
    std::fs::write(c.dir.join("album.cue"), b"\xff\xfe garbage \x00\x01").unwrap();
    assert_eq!(scan(&c.lib).held, 1);
    assert_cue_intact(&c, "garbage sheet");
    // the sheet is back
    std::fs::write(c.dir.join("album.cue"), CUE3).unwrap();
    let r = scan(&c.lib);
    assert_eq!((r.removed, r.added, r.held), (0, 0, 0), "{r:?}");
    assert_cue_intact(&c, "restored");
    // a folder that cannot be listed hides the sheet AND the image: untouched as well
    f.dirs.lock().push(c.dir.clone());
    let r = scan(&c.lib);
    assert_eq!((r.removed, r.marked_missing, r.walk_errors), (0, 0, 1), "{r:?}");
    assert_cue_intact(&c, "folder not listable");
}

/// The sheet is renamed away for one scan (the scanner cannot tell this from a deletion): the
/// image becomes a plain file, but nothing the user made is lost, and everything is back with
/// the same ids when the sheet returns.
#[test]
fn cue_sheet_renamed_away_and_back_keeps_ids_stats_and_playlists() {
    let c = cue_lib();
    c.lib.set_track_auto_eq_override(c.ids[2], Some(&AutoEqOverride::Off)).unwrap(); // Third is precious now too
    std::fs::rename(c.dir.join("album.cue"), c.dir.join("album.cue.bak")).unwrap();
    let r = scan(&c.lib);
    assert_eq!((r.added, r.removed, r.retired, r.marked_missing), (1, 0, 3, 0), "{r:?}");
    let s = c.lib.snapshot().unwrap();
    assert_eq!(s.tracks.len(), 4, "whole image + three kept virtual tracks");
    for id in c.ids {
        let t = s.tracks.iter().find(|t| t.id == id).expect("virtual track kept");
        assert!(!t.missing, "the image file is still there");
        assert!(c.lib.resolve_source(id).unwrap().is_some(), "still playable from a playlist");
    }
    let second = s.tracks.iter().find(|t| t.id == c.ids[1]).unwrap();
    assert_eq!((second.play_count, second.loved), (1, true));
    assert_eq!(playlist(&c.lib, &c.pl), vec![c.ids[0]]);
    // out of the library view: the album now lists only the whole image
    assert_eq!(s.albums.iter().map(|a| a.track_ids.len()).sum::<usize>(), 1);
    // steady state: the kept rows do not make the image look "changed" on every scan
    let r = scan(&c.lib);
    assert_eq!((r.read_files, r.removed, r.retired), (0, 0, 0), "{r:?}");
    assert!(!r.changed());

    std::fs::rename(c.dir.join("album.cue.bak"), c.dir.join("album.cue")).unwrap();
    let r = scan(&c.lib);
    assert_eq!(r.added, 0, "the three rows are revived, not re-created: {r:?}");
    assert_eq!(r.removed, 1, "the whole-image row had nothing to lose");
    assert_cue_intact(&c, "sheet back");
    assert!(c.lib.auto_eq_for(c.ids[2], None).is_none(), "override still attached (Off)");
    assert_eq!(sql_i64(&c.lib, "SELECT COUNT(*) FROM eq_overrides"), 1);
}

/// A sheet edited to fewer tracks: rows without anything to lose go, the others stay resolvable.
#[test]
fn cue_edited_to_fewer_tracks_keeps_precious_rows() {
    // four tracks: First (playlist), Second (play + ♥), Third (nothing), Fourth (nothing)
    let c = cue_lib();
    let four = format!("{CUE3}  TRACK 04 AUDIO\n    TITLE \"Fourth\"\n    INDEX 01 00:02:30\n");
    std::thread::sleep(Duration::from_millis(20));
    std::fs::write(c.dir.join("album.cue"), &four).unwrap();
    assert_eq!(scan(&c.lib).added, 1);
    let fourth = by_title(&c.lib.snapshot().unwrap(), "Fourth").id;
    c.lib.set_playlist_tracks(&c.pl, &[c.ids[0], fourth]).unwrap(); // Fourth is in a playlist now

    // the sheet is cut down to its first two tracks
    std::thread::sleep(Duration::from_millis(20));
    let two = "PERFORMER \"Cue Artist\"\nTITLE \"Cue Album\"\nFILE \"image.wav\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"First\"\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    TITLE \"Second\"\n    INDEX 01 00:01:00\n";
    std::fs::write(c.dir.join("album.cue"), two).unwrap();
    let r = scan(&c.lib);
    assert_eq!((r.removed, r.retired, r.marked_missing), (1, 1, 0), "Third deleted, Fourth kept: {r:?}");
    let s = c.lib.snapshot().unwrap();
    assert_eq!((by_title(&s, "First").id, by_title(&s, "Second").id), (c.ids[0], c.ids[1]));
    assert_eq!((by_title(&s, "Second").play_count, by_title(&s, "Second").loved), (1, true));
    assert!(s.tracks.iter().all(|t| t.id != c.ids[2]), "Third had nothing to lose");
    // Fourth is referenced by a playlist: the row stays, still pointing at its audio, playable,
    // but it is no longer part of the album
    let kept = s.tracks.iter().find(|t| t.id == fourth).expect("Fourth survives: a playlist refers to it");
    assert_eq!((kept.title.as_str(), kept.missing), ("Fourth", false));
    assert!((kept.cue_start.unwrap() - 2.4).abs() < 1e-9, "{:?}", kept.cue_start);
    assert!(c.lib.resolve_source(fourth).unwrap().is_some());
    assert_eq!(playlist(&c.lib, &c.pl), vec![c.ids[0], fourth]);
    assert_eq!(s.albums[0].track_ids, vec![c.ids[0], c.ids[1]]);
    // steady state: nothing is re-read or re-decided
    let r = scan(&c.lib);
    assert_eq!((r.read_files, r.removed, r.retired), (0, 0, 0), "{r:?}");
    assert!(!r.changed());
    // once the playlist lets go of it, the leftover row is cleaned up
    c.lib.set_playlist_tracks(&c.pl, &[c.ids[0]]).unwrap();
    let r = scan(&c.lib);
    assert_eq!(r.removed, 1, "{r:?}");
    assert!(c.lib.track(fourth).unwrap().is_none());
    // the full sheet returns: new rows get NEW ids (never the deleted ones)
    std::thread::sleep(Duration::from_millis(20));
    std::fs::write(c.dir.join("album.cue"), &four).unwrap();
    scan(&c.lib);
    let s = c.lib.snapshot().unwrap();
    assert_eq!(s.albums[0].track_ids.len(), 4);
    assert!(by_title(&s, "Third").id > fourth && by_title(&s, "Fourth").id > fourth);
    assert_eq!(by_title(&s, "Second").play_count, 1);
}

/// Removing a track in the middle renumbers the later ones. Ids must follow the audio, not the
/// TRACK number — otherwise the playlist entry of "Third" would silently play something else.
#[test]
fn cue_renumbering_moves_ids_with_the_audio() {
    let c = cue_lib();
    c.lib.set_playlist_tracks(&c.pl, &[c.ids[2]]).unwrap(); // the playlist holds Third
    std::thread::sleep(Duration::from_millis(20));
    // First removed; Second and Third become TRACK 01 / 02 at their old positions
    let edited = "PERFORMER \"Cue Artist\"\nTITLE \"Cue Album\"\nFILE \"image.wav\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"Second\"\n    INDEX 01 00:01:00\n  TRACK 02 AUDIO\n    TITLE \"Third\"\n    INDEX 01 00:02:00\n";
    std::fs::write(c.dir.join("album.cue"), edited).unwrap();
    let r = scan(&c.lib);
    let s = c.lib.snapshot().unwrap();
    let (second, third) = (by_title(&s, "Second"), by_title(&s, "Third"));
    assert_eq!((second.id, third.id), (c.ids[1], c.ids[2]), "ids followed the audio: {r:?}");
    assert_eq!((second.cue_start, third.cue_start), (Some(1.0), Some(2.0)));
    assert_eq!((second.play_count, second.loved), (1, true));
    assert_eq!(playlist(&c.lib, &c.pl), vec![c.ids[2]]);
    assert_eq!(c.lib.track(c.ids[2]).unwrap().unwrap().title, "Third", "the playlist still plays Third");
    assert!(s.tracks.iter().all(|t| t.id != c.ids[0]), "First is gone (nothing to lose)");
    assert_eq!(s.albums[0].track_ids, vec![c.ids[1], c.ids[2]]);
    assert_eq!(sql_i64(&c.lib, "SELECT COUNT(*) FROM tracks WHERE cue_index < 0"), 0);
    let r = scan(&c.lib);
    assert!(!r.changed(), "{r:?}");
}

// ------------------------------------------------------------------------------------------------
// 2. Scan robustness: walk errors, transient read errors, cancel
// ------------------------------------------------------------------------------------------------

#[test]
fn a_directory_that_fails_to_list_is_not_treated_as_deleted() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    write_wav_tagged(&m.join("A").join("1.wav"), 44100, 0.3, &[(b"INAM", "Kept"), (b"IART", "X"), (b"IPRD", "A")]);
    write_wav_tagged(&m.join("A").join("Deep").join("2.wav"), 44100, 0.3, &[(b"INAM", "Deep"), (b"IART", "X"), (b"IPRD", "D")]);
    write_wav_tagged(&m.join("B").join("3.wav"), 44100, 0.3, &[(b"INAM", "Other"), (b"IART", "X"), (b"IPRD", "B")]);
    std::fs::write(m.join("A").join("cover.jpg"), vec![7u8; 2048]).unwrap();
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    scan(&lib);
    let s0 = lib.snapshot().unwrap();
    let (kept, deep, other) = (by_title(&s0, "Kept").clone(), by_title(&s0, "Deep").clone(), by_title(&s0, "Other").clone());
    lib.set_loved(kept.id, true).unwrap(); // one precious, one not
    let cover_a = kept.cover_key.clone().expect("folder cover");

    let f = with_faults(&lib);
    f.dirs.lock().push(m.join("A"));
    // … and a file really is deleted elsewhere in the same scan
    std::fs::remove_file(m.join("B").join("3.wav")).unwrap();
    let r = scan(&lib);
    assert_eq!(r.walk_errors, 1);
    assert_eq!((r.removed, r.marked_missing), (1, 0), "only the really deleted file goes: {r:?}");
    let s = lib.snapshot().unwrap();
    for t in [&kept, &deep] {
        let now = s.tracks.iter().find(|x| x.id == t.id).unwrap_or_else(|| panic!("{} was deleted", t.title));
        assert!(!now.missing, "{} marked missing", t.title);
        assert_eq!(now.album_id, t.album_id);
    }
    assert!(s.tracks.iter().all(|t| t.id != other.id));
    assert_eq!(by_title(&s, "Kept").cover_key.as_ref(), Some(&cover_a), "the cover of the unlisted folder stays");
    // the root itself failing: nothing at all is touched
    f.clear();
    f.dirs.lock().push(m.clone());
    let r = scan(&lib);
    assert_eq!((r.removed, r.marked_missing, r.audio_files), (0, 0, 0), "{r:?}");
    assert_eq!(lib.snapshot().unwrap().tracks.len(), 2);
    // back to normal: a real deletion is seen again
    f.clear();
    std::fs::remove_file(m.join("A").join("Deep").join("2.wav")).unwrap();
    let r = scan(&lib);
    assert_eq!(r.removed, 1, "{r:?}");
}

#[test]
fn a_failed_read_is_not_stored_as_metadata_and_is_retried() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music").join("Album");
    let one = m.join("01.wav");
    write_wav_tagged(&one, 44100, 0.5, &[(b"INAM", "Real Title"), (b"IART", "Real Artist"), (b"IPRD", "Real Album")]);
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    scan(&lib);
    let id = by_title(&lib.snapshot().unwrap(), "Real Title").id;
    let f = with_faults(&lib);

    // (a) a known file cannot be read during a full rescan: its good tags stay
    f.tags.lock().push(one.clone());
    let r = lib.rescan(true, |_| {}).unwrap();
    assert_eq!((r.read_errors, r.updated, r.removed), (1, 0, 0), "{r:?}");
    let t = lib.track(id).unwrap().unwrap();
    assert_eq!((t.title.as_str(), t.artist.as_str(), t.album.as_str()), ("Real Title", "Real Artist", "Real Album"));
    assert!((t.duration - 0.5).abs() < 0.05);

    // (b) it changed on disk and cannot be read: still the old data, and the change is not
    // forgotten — the next scan (reader healthy again) picks it up
    std::thread::sleep(Duration::from_millis(20));
    write_wav_tagged(&one, 44100, 0.8, &[(b"INAM", "New Title"), (b"IART", "Real Artist"), (b"IPRD", "Real Album")]);
    let r = scan(&lib);
    assert_eq!((r.read_errors, r.updated), (1, 0), "{r:?}");
    assert_eq!(lib.track(id).unwrap().unwrap().title, "Real Title");
    f.clear();
    let r = scan(&lib);
    assert_eq!((r.read_errors, r.read_files, r.updated), (0, 1, 1), "{r:?}");
    assert_eq!(lib.track(id).unwrap().unwrap().title, "New Title");

    // (c) a NEW file that cannot be read: indexed as a placeholder and read again next time
    let two = m.join("02.wav");
    write_wav_tagged(&two, 44100, 0.4, &[(b"INAM", "Second Song"), (b"IART", "Real Artist"), (b"IPRD", "Real Album")]);
    f.tags.lock().push(two.clone());
    let r = scan(&lib);
    assert_eq!((r.read_errors, r.added), (1, 1), "{r:?}");
    let placeholder = by_title(&lib.snapshot().unwrap(), "02").clone();
    assert_eq!(sql_i64(&lib, "SELECT file_mtime FROM tracks WHERE title='02'"), crate::scan::RETRY_MTIME);
    let r = scan(&lib); // still failing → still retried, not accepted
    assert_eq!((r.read_errors, r.read_files), (1, 1), "{r:?}");
    f.clear();
    let r = scan(&lib);
    assert_eq!((r.read_errors, r.read_files, r.updated), (0, 1, 1), "{r:?}");
    let t = lib.track(placeholder.id).unwrap().unwrap();
    assert_eq!((t.title.as_str(), t.artist.as_str()), ("Second Song", "Real Artist"));
    assert!(!scan(&lib).changed());
}

#[test]
fn unparseable_file_is_final_but_does_not_break_the_scan() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    std::fs::create_dir_all(&m).unwrap();
    std::fs::write(m.join("broken.flac"), b"this is not a flac file at all").unwrap();
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    let r = scan(&lib);
    assert_eq!((r.added, r.read_errors), (1, 0), "readable but unparseable: not an I/O error");
    assert_eq!(scan(&lib).read_files, 0, "…and not re-read on every scan");
    assert_eq!(by_title(&lib.snapshot().unwrap(), "broken").codec, "FLAC");
}

#[test]
fn a_scan_can_be_cancelled_and_writes_nothing() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    for i in 0..300 {
        write_wav(&m.join(format!("{i:03}.wav")), 8000, 0.01);
    }
    let lib = Arc::new(lib_in(tmp.path()));
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    let f = with_faults(&lib);
    let weak = Arc::downgrade(&lib);
    *f.on_read.lock() = Some(Box::new(move || {
        if let Some(l) = weak.upgrade() {
            l.cancel_scan();
        }
    }));
    let err = lib.rescan(false, |_| {}).unwrap_err();
    assert!(err.downcast_ref::<ScanCancelled>().is_some(), "{err:#}");
    assert!(f.reads.load(Ordering::SeqCst) < 300, "the read phase stopped early");
    assert_eq!(sql_i64(&lib, "SELECT COUNT(*) FROM tracks"), 0, "nothing was written");
    // the flag does not stick
    f.clear();
    assert_eq!(scan(&lib).added, 300);
    // the caller-owned stop flag (the watcher's) works the same way, also during the walk
    let stop = AtomicBool::new(true);
    let err = lib.scan_cancellable(&[root_of(tmp.path())], true, |_| {}, Some(&stop)).unwrap_err();
    assert!(err.downcast_ref::<ScanCancelled>().is_some());
    assert_eq!(sql_i64(&lib, "SELECT COUNT(*) FROM tracks"), 300);
}

#[test]
fn nested_roots_are_walked_once() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    write_wav(&m.join("a.wav"), 8000, 0.1);
    write_wav(&m.join("Sub").join("b.wav"), 8000, 0.1);
    let lib = lib_in(tmp.path());
    let roots = vec![root_of(tmp.path()), m.join("Sub").to_string_lossy().into_owned()];
    lib.set_roots(&roots).unwrap();
    let r = scan(&lib);
    assert_eq!((r.audio_files, r.added), (2, 2), "{r:?}");
    assert!(!scan(&lib).changed());
}

// ------------------------------------------------------------------------------------------------
// 3. Ids are never reused; deleting rows deletes their dependents
// ------------------------------------------------------------------------------------------------

/// The auditor's repro: delete the newest track and album, add another — the new rows got the
/// old ids and inherited the Auto-EQ overrides.
#[test]
fn ids_are_not_reused_and_overrides_do_not_move_to_other_rows() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    write_wav_tagged(&m.join("A").join("1.wav"), 44100, 0.3, &[(b"INAM", "Keep"), (b"IART", "A"), (b"IPRD", "Keep Album")]);
    write_wav_tagged(&m.join("Z").join("2.wav"), 44100, 0.3, &[(b"INAM", "Doomed"), (b"IART", "A"), (b"IPRD", "Doomed Album")]);
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    scan(&lib);
    let s = lib.snapshot().unwrap();
    let doomed = by_title(&s, "Doomed").clone();
    assert_eq!(doomed.id, s.tracks.iter().map(|t| t.id).max().unwrap(), "the newest row — the one max(id)+1 would hand out again");
    let curve = AutoEqOverride::Curve { bands_db: vec![3.0; 10], preamp_db: -3.0 };
    lib.set_album_auto_eq_override(doomed.album_id, Some(&curve)).unwrap();
    lib.put_waveform(doomed.id, &[0.5; 8]).unwrap();
    lib.add_play(doomed.id, 1000, 30.0, true).unwrap();
    assert!(lib.auto_eq_for(doomed.id, Some(doomed.album_id)).is_some());

    // the file disappears (not precious: an album override does not pin a track), another appears
    std::fs::remove_dir_all(m.join("Z")).unwrap();
    write_wav_tagged(&m.join("New").join("3.wav"), 22050, 0.4, &[(b"INAM", "Newcomer"), (b"IART", "B"), (b"IPRD", "New Album")]);
    let r = scan(&lib);
    assert_eq!((r.removed, r.added), (1, 1), "{r:?}");
    let s = lib.snapshot().unwrap();
    let new = by_title(&s, "Newcomer");
    assert!(new.id > doomed.id, "track id {} was reused", new.id);
    assert!(new.album_id > doomed.album_id, "album id {} was reused", new.album_id);
    assert!(lib.auto_eq_for(new.id, Some(new.album_id)).is_none(), "an unrelated album inherited a user curve");
    // dependents of the deleted rows went in the same transaction
    assert_eq!(sql_i64(&lib, "SELECT COUNT(*) FROM eq_overrides"), 0);
    assert_eq!(sql_i64(&lib, "SELECT COUNT(*) FROM waveforms"), 0);
    assert_eq!(sql_i64(&lib, "SELECT COUNT(*) FROM plays WHERE track_id=0"), 1, "history time is kept, unlinked");
    assert_eq!(lib.get_waveform(doomed.id).unwrap(), None);
    // late writers holding the dead id (an analysis job, a waveform request) hit nothing
    lib.put_waveform(doomed.id, &[1.0; 4]).unwrap();
    lib.put_spectra(&[(doomed.id, None)]).unwrap();
    assert_eq!(sql_i64(&lib, "SELECT COUNT(*) FROM waveforms"), 0);
    assert_eq!(lib.get_waveform(new.id).unwrap(), None);
    // survives a restart (the high-water mark is persistent)
    let ids: Vec<TrackId> = s.tracks.iter().map(|t| t.id).collect();
    drop(s);
    drop(lib);
    let lib = lib_in(tmp.path());
    std::fs::remove_dir_all(m.join("New")).unwrap();
    write_wav_tagged(&m.join("Newer").join("4.wav"), 22050, 0.2, &[(b"INAM", "Newest"), (b"IART", "C"), (b"IPRD", "Newest Album")]);
    scan(&lib);
    let s = lib.snapshot().unwrap();
    assert!(by_title(&s, "Newest").id > *ids.iter().max().unwrap());
}

#[test]
fn track_override_pins_a_row_and_user_removal_deletes_dependents() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    write_wav_tagged(&m.join("a.wav"), 44100, 0.3, &[(b"INAM", "Pinned"), (b"IART", "A"), (b"IPRD", "Al")]);
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    scan(&lib);
    let t = by_title(&lib.snapshot().unwrap(), "Pinned").clone();
    lib.set_track_auto_eq_override(t.id, Some(&AutoEqOverride::Off)).unwrap();
    lib.put_waveform(t.id, &[0.1; 4]).unwrap();
    let pl = lib.create_playlist("P", &[t.id]).unwrap();
    lib.set_playlist_tracks(&pl.id, &[]).unwrap();
    std::fs::remove_file(m.join("a.wav")).unwrap();
    let r = scan(&lib);
    assert_eq!((r.removed, r.marked_missing), (0, 1), "a track with a user override is not silently deleted: {r:?}");
    // the album row stays while a (missing) track still points at it → same id when it returns
    assert_eq!(sql_i64(&lib, "SELECT COUNT(*) FROM albums"), 1);
    write_wav_tagged(&m.join("a.wav"), 44100, 0.3, &[(b"INAM", "Pinned"), (b"IART", "A"), (b"IPRD", "Al")]);
    scan(&lib);
    let back = lib.track(t.id).unwrap().unwrap();
    assert_eq!((back.missing, back.album_id), (false, t.album_id));
    assert_eq!(back.cover_key, t.cover_key);
    // «Убрать из библиотеки» (explicit): the row goes with everything attached to it
    std::fs::remove_file(m.join("a.wav")).unwrap();
    scan(&lib);
    assert_eq!(lib.remove_missing_tracks(&[t.id]).unwrap(), 1);
    assert_eq!(sql_i64(&lib, "SELECT COUNT(*) FROM tracks"), 0);
    assert_eq!(sql_i64(&lib, "SELECT COUNT(*) FROM eq_overrides"), 0);
    assert_eq!(sql_i64(&lib, "SELECT COUNT(*) FROM waveforms"), 0);
    scan(&lib);
    assert_eq!(sql_i64(&lib, "SELECT COUNT(*) FROM albums"), 0, "now nothing points at the album");
}

// ------------------------------------------------------------------------------------------------
// 4. Database lifecycle through `Library`
// ------------------------------------------------------------------------------------------------

#[test]
fn library_open_errors_are_typed() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path().join("data");
    drop(lib_in(tmp.path()));
    rusqlite::Connection::open(data.join("library.sqlite")).unwrap().pragma_update(None, "user_version", 42).unwrap();
    match Library::open(LibraryPaths::in_dir(&data)) {
        Err(LibraryOpenError::NewerSchema { found: 42, supported }) => assert_eq!(supported, db::SCHEMA_VERSION),
        other => panic!("{:?}", other.map(|_| ())),
    }
    // what the glue sees through `anyhow` (`AppState::new` uses `?`)
    let as_anyhow = || -> anyhow::Result<Library> { Ok(Library::open(LibraryPaths::in_dir(&data))?) };
    let e = as_anyhow().err().unwrap();
    assert_eq!(e.downcast_ref::<LibraryOpenError>().map(|e| e.kind()), Some("newerSchema"));
    assert!(format!("{e:#}").contains("newer"));
    std::fs::write(data.join("library.sqlite"), vec![b'x'; 8192]).unwrap();
    assert!(matches!(Library::open(LibraryPaths::in_dir(&data)), Err(LibraryOpenError::Corrupt(_))));
}

#[test]
fn clean_shutdown_truncates_the_wal_and_skips_the_check() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    for i in 0..30 {
        write_wav(&m.join(format!("{i}.wav")), 8000, 0.05);
    }
    let lib = lib_in(tmp.path());
    assert!(!lib.open_report().was_dirty);
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    scan(&lib);
    for t in &lib.snapshot().unwrap().tracks {
        lib.record_play(t.id).unwrap();
    }
    assert!(lib.wal_size() > 0);
    assert!(lib.checkpoint().unwrap());
    assert_eq!(lib.wal_size(), 0, "checkpoint(TRUNCATE) empties the -wal file");
    lib.record_play(lib.snapshot().unwrap().tracks[0].id).unwrap();
    assert!(lib.wal_size() > 0);
    lib.shutdown();
    assert_eq!(lib.wal_size(), 0);
    lib.shutdown(); // idempotent
    drop(lib);
    let lib2 = lib_in(tmp.path());
    assert!(!lib2.open_report().was_dirty, "the previous instance shut down cleanly");
    drop(lib2);
    // a run that never reaches shutdown (crash, kill, power cut) leaves the flag set
    rusqlite::Connection::open(tmp.path().join("data").join("library.sqlite"))
        .unwrap()
        .execute("UPDATE settings SET value='1' WHERE key='dirty'", [])
        .unwrap();
    let lib3 = lib_in(tmp.path());
    assert!(lib3.open_report().was_dirty && lib3.open_report().checked, "{:?}", lib3.open_report());
    assert_eq!(sql_i64(&lib3, "SELECT SUM(play_count) FROM tracks"), 31);
}

// ------------------------------------------------------------------------------------------------
// 5. Moved-file relink
// ------------------------------------------------------------------------------------------------

/// The auditor's repro: one WAV deleted, an unrelated WAV of the same length added in the same
/// scan (equal size + duration + extension) — the new file inherited id, play count, ♥ and the
/// playlist slot of the old one.
#[test]
fn unrelated_file_of_the_same_length_is_not_a_move() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    // untagged pair
    write_wav(&m.join("U").join("old track.wav"), 44100, 0.5);
    // tagged pair
    write_wav_tagged(&m.join("T").join("old.wav"), 44100, 0.5, &[(b"INAM", "Old Song"), (b"IART", "Band")]);
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    scan(&lib);
    let s = lib.snapshot().unwrap();
    let (u, t) = (by_title(&s, "old track").clone(), by_title(&s, "Old Song").clone());
    for id in [u.id, t.id] {
        lib.record_play(id).unwrap();
        lib.set_loved(id, true).unwrap();
    }
    let pl = lib.create_playlist("P", &[u.id, t.id]).unwrap();
    std::thread::sleep(Duration::from_millis(30));
    std::fs::remove_file(m.join("U").join("old track.wav")).unwrap();
    write_wav(&m.join("U").join("unrelated track.wav"), 44100, 0.5); // same bytes count, different mtime
    std::fs::remove_file(m.join("T").join("old.wav")).unwrap();
    write_wav_tagged(&m.join("T").join("new.wav"), 44100, 0.5, &[(b"INAM", "New Song"), (b"IART", "Band")]);
    assert_eq!(std::fs::metadata(m.join("T").join("new.wav")).unwrap().len(), sql_i64(&lib, &format!("SELECT file_size FROM tracks WHERE id={}", t.id)) as u64);
    let r = scan(&lib);
    assert_eq!((r.moved, r.marked_missing, r.added), (0, 2, 2), "{r:?}");
    let s = lib.snapshot().unwrap();
    for (old, new_title) in [(&u, "unrelated track"), (&t, "New Song")] {
        let o = s.tracks.iter().find(|x| x.id == old.id).unwrap();
        assert!(o.missing && o.loved && o.play_count == 1, "the old row keeps its stats and is missing");
        assert_eq!(o.title, old.title, "…and still names the old song");
        let n = by_title(&s, new_title);
        assert!(n.id != old.id && n.play_count == 0 && !n.loved, "the new file starts clean");
    }
    assert_eq!(playlist(&lib, &pl.id), vec![u.id, t.id], "the playlist still refers to the old songs");
}

/// Copy first, delete later (or a move the watcher saw as two scans): the copy was indexed as a
/// stat-less track; when the original vanishes it must not stay `missing` next to its twin.
#[test]
fn copy_then_delete_across_two_scans_keeps_the_stats() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    write_wav_tagged(&m.join("Old").join("01.wav"), 44100, 0.5, &[(b"INAM", "Song"), (b"IART", "A"), (b"IPRD", "Alb")]);
    write_wav(&m.join("Old").join("plain.wav"), 44100, 0.3);
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    scan(&lib);
    let s = lib.snapshot().unwrap();
    let (song, plain) = (by_title(&s, "Song").clone(), by_title(&s, "plain").clone());
    lib.record_play(song.id).unwrap();
    lib.set_loved(plain.id, true).unwrap();
    let pl = lib.create_playlist("P", &[song.id, plain.id]).unwrap();
    // scan 1 sees the copies (Explorer copy keeps the modification time)
    std::fs::create_dir_all(m.join("New")).unwrap();
    for (from, to) in [("01.wav", "01 Song.wav"), ("plain.wav", "plain.wav")] {
        std::fs::copy(m.join("Old").join(from), m.join("New").join(to)).unwrap();
        let mtime = std::fs::metadata(m.join("Old").join(from)).unwrap().modified().unwrap();
        std::fs::OpenOptions::new().write(true).open(m.join("New").join(to)).unwrap().set_modified(mtime).unwrap();
    }
    let r = scan(&lib);
    assert_eq!((r.added, r.moved), (2, 0), "{r:?}");
    assert_eq!(lib.snapshot().unwrap().tracks.len(), 4);
    // scan 2 sees the originals gone
    std::fs::remove_dir_all(m.join("Old")).unwrap();
    let r = scan(&lib);
    assert_eq!((r.moved, r.marked_missing), (2, 0), "{r:?}");
    let s = lib.snapshot().unwrap();
    assert_eq!(s.tracks.len(), 2, "one row per file again");
    let song2 = s.tracks.iter().find(|t| t.id == song.id).expect("the original id survives");
    assert!(song2.path.ends_with("01 Song.wav") && !song2.missing && song2.play_count == 1, "{song2:?}");
    let plain2 = s.tracks.iter().find(|t| t.id == plain.id).expect("the untagged original survives (same mtime)");
    assert!(plain2.path.contains("New") && plain2.loved && !plain2.missing);
    assert_eq!(playlist(&lib, &pl.id), vec![song.id, plain.id]);
    assert_eq!(s.albums.iter().map(|a| a.track_ids.len()).sum::<usize>(), 2);
    assert!(!scan(&lib).changed());
}

#[test]
fn relink_across_roots_needs_a_unique_match() {
    let song: &[(&[u8; 4], &str)] = &[(b"INAM", "Song"), (b"IART", "A"), (b"IPRD", "Alb")];
    let tune: &[(&[u8; 4], &str)] = &[(b"INAM", "Tune"), (b"IART", "A"), (b"IPRD", "Alb")]; // same size + duration
    // Two files of one signature vanish from root 1; one of them (by its tags) shows up at
    // `to`. `cross` = it shows up in the other root.
    let run = |cross: bool, twin: bool| -> (ScanReport, bool) {
        let tmp = tempfile::tempdir().unwrap();
        let (r1, r2) = (tmp.path().join("music"), tmp.path().join("music2"));
        write_wav_tagged(&r1.join("a.wav"), 44100, 0.5, song);
        if twin {
            write_wav_tagged(&r1.join("b.wav"), 44100, 0.5, tune);
        }
        std::fs::create_dir_all(&r2).unwrap();
        let lib = lib_in(tmp.path());
        lib.set_roots(&[r1.to_string_lossy().into_owned(), r2.to_string_lossy().into_owned()]).unwrap();
        scan(&lib);
        for t in &lib.snapshot().unwrap().tracks {
            lib.set_loved(t.id, true).unwrap();
        }
        let a_id = sql_i64(&lib, "SELECT id FROM tracks WHERE title='Song'");
        let to = if cross { r2.join("moved.wav") } else { r1.join("Sub").join("moved.wav") };
        std::fs::create_dir_all(to.parent().unwrap()).unwrap();
        std::fs::rename(r1.join("a.wav"), &to).unwrap();
        if twin {
            std::fs::remove_file(r1.join("b.wav")).unwrap();
        }
        let r = scan(&lib);
        let followed = lib.track(a_id).unwrap().is_some_and(|t| t.path.ends_with("moved.wav") && t.loved && !t.missing);
        (r, followed)
    };
    // inside one root the tags decide, even though another file of the same size vanished too
    let (r, followed) = run(false, true);
    assert_eq!((r.moved, r.marked_missing, r.added, followed), (1, 1, 0, true), "{r:?}");
    // across roots the same situation is not unique enough: no relink
    let (r, followed) = run(true, true);
    assert_eq!((r.moved, r.marked_missing, r.added, followed), (0, 2, 1, false), "{r:?}");
    // across roots with exactly one file gone and one appeared: relinked
    let (r, followed) = run(true, false);
    assert_eq!((r.moved, r.marked_missing, r.added, followed), (1, 0, 0, true), "{r:?}");
}

// ------------------------------------------------------------------------------------------------
// 6. Analysis writes: one transaction per album, never under background priority
// ------------------------------------------------------------------------------------------------

#[test]
fn put_analysis_stores_loudness_and_spectra_together() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music").join("Album");
    for i in 1..=3 {
        write_wav_tagged(&m.join(format!("{i}.wav")), 44100, 0.3, &[(b"INAM", &format!("T{i}")), (b"IART", "A"), (b"IPRD", "Album")]);
    }
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    scan(&lib);
    let album = lib.snapshot().unwrap().albums[0].clone();
    let job = lib.analysis_job(album.id).unwrap().unwrap();
    assert_eq!(job.tracks.len(), 3);
    let loud: Vec<_> = job.tracks.iter().map(|t| (t.id, Some(TrackLoudness { lufs: -12.0, peak: 0.9 }))).collect();
    let spec: Vec<_> =
        job.tracks.iter().map(|t| (t.id, Some(TrackSpectrum { bands_db: [-30.0; autoeq::BANDS], secs: 100.0 }))).collect();
    let gen = lib.generation();
    let changed = lib.put_analysis(album.id, &loud, Some(TrackLoudness { lufs: -11.0, peak: 0.95 }), &spec).unwrap();
    assert_eq!(changed.len(), 3);
    assert_eq!(lib.generation(), gen + 1, "one snapshot patch for the whole album");
    let t = lib.track(job.tracks[0].id).unwrap().unwrap();
    assert_eq!((t.rg_track_gain, t.rg_album_gain), (Some(-6.0), Some(-7.0)));
    assert_eq!(lib.loudness_status().unwrap(), (3, 3));
    assert_eq!(lib.spectrum_status().unwrap(), (3, 3));
    assert!(lib.analysis_job(album.id).unwrap().is_none(), "nothing pending");
    // the same values again change nothing; spectra-only and loudness-only calls work
    assert!(lib.put_analysis(album.id, &loud, Some(TrackLoudness { lufs: -11.0, peak: 0.95 }), &[]).unwrap().is_empty());
    assert!(lib.put_analysis(album.id, &[], None, &spec).unwrap().is_empty());
    // the cached snapshot equals a rebuilt one
    let patched = serde_json::to_string(&*lib.snapshot().unwrap()).unwrap();
    lib.invalidate();
    assert_eq!(patched, serde_json::to_string(&*lib.snapshot().unwrap()).unwrap());
}

/// The overall progress of the analysis pass counts whole tracks: one that has both its loudness
/// and its spectrum. While an album that only lacks spectra is processed the loudness counter
/// stands still (that looked like a hung analysis in the UI) — the overall one moves.
#[test]
fn analysis_status_counts_fully_analysed_tracks() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    for (album, n) in [("A", 3), ("B", 2)] {
        for i in 1..=n {
            write_wav_tagged(&m.join(album).join(format!("{i}.wav")), 44100, 0.3, &[(b"INAM", &format!("{album}{i}")), (b"IART", "X"), (b"IPRD", album)]);
        }
    }
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    scan(&lib);
    let snap = lib.snapshot().unwrap();
    let ids = |album: &str| -> (i64, Vec<TrackId>) {
        let a = snap.albums.iter().find(|a| a.title == album).unwrap();
        (a.id, a.track_ids.clone())
    };
    let ((a, a_ids), (b, b_ids)) = (ids("A"), ids("B"));
    let loud = |ids: &[TrackId]| ids.iter().map(|id| (*id, Some(TrackLoudness { lufs: -12.0, peak: 0.9 }))).collect::<Vec<_>>();
    let spec = |ids: &[TrackId]| ids.iter().map(|id| (*id, Some(TrackSpectrum { bands_db: [-30.0; autoeq::BANDS], secs: 100.0 }))).collect::<Vec<_>>();
    let status = |lib: &Library| (lib.analysis_status().unwrap(), lib.loudness_status().unwrap(), lib.spectrum_status().unwrap());
    assert_eq!(status(&lib), ((0, 5), (0, 5), (0, 5)));
    // album A: loudness only (as an older version left it) — nothing is fully analysed yet
    lib.put_analysis(a, &loud(&a_ids), None, &[]).unwrap();
    assert_eq!(status(&lib), ((0, 5), (3, 5), (0, 5)));
    // … then its spectra, track by track: the loudness counter stands still, the overall one moves
    lib.put_analysis(a, &[], None, &spec(&a_ids[..1])).unwrap();
    assert_eq!(status(&lib), ((1, 5), (3, 5), (1, 5)));
    lib.put_analysis(a, &[], None, &spec(&a_ids[1..])).unwrap();
    assert_eq!(status(&lib), ((3, 5), (3, 5), (3, 5)));
    // album B: spectra first — its tracks still need loudness, so they are not done yet
    lib.put_analysis(b, &[], None, &spec(&b_ids)).unwrap();
    assert_eq!(status(&lib), ((3, 5), (3, 5), (5, 5)));
    // a track that could not be measured counts as done (it is not retried until the file changes)
    lib.put_analysis(b, &[(b_ids[0], None), (b_ids[1], Some(TrackLoudness { lufs: -9.0, peak: 1.0 }))], None, &[]).unwrap();
    assert_eq!(status(&lib), ((5, 5), (5, 5), (5, 5)));
    assert!(lib.analysis_pending_albums().unwrap().is_empty(), "the overall counter is complete exactly when no album is pending");
    // spectra reset (a new spectrum version, «перемерить спектры»): everything is pending again
    lib.reset_spectra().unwrap();
    assert_eq!(status(&lib), ((0, 5), (5, 5), (0, 5)));
    assert_eq!(lib.analysis_pending_albums().unwrap().len(), 2);
}

/// Library calls made from a thread in Windows background mode (the glue's analysis thread) run
/// with the lock held at normal priority, and the thread is back in background mode afterwards.
#[test]
#[cfg(windows)]
fn library_calls_leave_background_mode_and_restore_it() {
    let tmp = tempfile::tempdir().unwrap();
    write_wav(&tmp.path().join("music").join("a.wav"), 8000, 0.1);
    let lib = Arc::new(lib_in(tmp.path()));
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    scan(&lib);
    let id = lib.snapshot().unwrap().tracks[0].id;
    let l = lib.clone();
    std::thread::spawn(move || {
        assert!(util::prio::enter_background());
        {
            let w = l.writer();
            assert!(!util::prio::leave_background(), "not in background mode while the writer is held");
            drop(w);
        }
        {
            let r = l.reader();
            assert!(!util::prio::leave_background(), "not in background mode while the reader is held");
            drop(r);
        }
        l.put_spectra(&[(id, None)]).unwrap();
        l.put_loudness(l.album_of(id).unwrap().unwrap(), &[(id, None)], None).unwrap();
        l.recompute_auto_eq().unwrap();
        l.invalidate();
        l.snapshot().unwrap();
        assert!(util::prio::leave_background(), "the thread is back in background mode after the calls");
    })
    .join()
    .unwrap();
}

// ------------------------------------------------------------------------------------------------
// 7. Covers: pruning safety, album art scope, waveforms
// ------------------------------------------------------------------------------------------------

fn png(w: u32, h: u32) -> Vec<u8> {
    // noisy pixels: the file must be well over 1 KB to count as folder art
    let img = image::RgbImage::from_fn(w, h, |x, y| {
        let v = (x.wrapping_mul(2_654_435_761) ^ y.wrapping_mul(40_503)).wrapping_mul(2_246_822_519);
        image::Rgb([(v >> 24) as u8, (v >> 13) as u8, (v >> 5) as u8])
    });
    let mut out = Vec::new();
    img.write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png).unwrap();
    out
}

#[test]
fn prune_only_touches_its_own_stale_thumbnails() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music").join("Album");
    write_wav_tagged(&m.join("1.wav"), 44100, 0.2, &[(b"INAM", "T"), (b"IART", "A"), (b"IPRD", "Album")]);
    std::fs::write(m.join("cover.png"), png(300, 300)).unwrap();
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    scan(&lib);
    let key = lib.snapshot().unwrap().albums[0].cover_key.clone().unwrap();
    assert!(lib.cover_bytes(&key, 128).is_some());
    let cache = lib.paths().covers_cache.clone();
    let good = covers::cache_path(&cache, &key, false, 128);
    assert!(good.is_file());
    // stale thumbnail of an album that no longer exists + an old temp file
    std::fs::write(cache.join("a999999-deadbeef-256.jpg"), b"stale").unwrap();
    std::fs::write(cache.join("a999999-deadbeef-64.tmp123"), b"old temp").unwrap();
    let old = std::time::SystemTime::now() - Duration::from_secs(3600);
    std::fs::OpenOptions::new().write(true).open(cache.join("a999999-deadbeef-64.tmp123")).unwrap().set_modified(old).unwrap();
    // a fresh temp file (a thumbnail being written right now)
    std::fs::write(cache.join("a5-0011aabb-64.jpg.tmp77-1"), b"in flight").unwrap();
    // things that are not ours
    std::fs::write(cache.join("cover.jpg"), b"user file").unwrap();
    std::fs::write(cache.join("notes.txt"), b"user file").unwrap();
    std::fs::write(cache.join("a12-holiday.jpg"), b"user file").unwrap();
    std::fs::create_dir_all(cache.join("a999999-deadbeef-512.jpg")).unwrap(); // a folder with a thumbnail's name
    std::fs::write(cache.join("a999999-deadbeef-512.jpg").join("inside.jpg"), b"x").unwrap();
    std::fs::create_dir_all(cache.join("custom")).unwrap();
    std::fs::write(cache.join("custom").join("a999999-deadbeef-256.jpg"), b"master").unwrap();
    let (n, bytes) = lib.prune_cover_cache().unwrap();
    assert_eq!((n, bytes), (2, 5 + 8));
    assert!(good.is_file(), "a live thumbnail stays");
    for keep in ["cover.jpg", "notes.txt", "a12-holiday.jpg", "a5-0011aabb-64.jpg.tmp77-1"] {
        assert!(cache.join(keep).is_file(), "{keep} was deleted");
    }
    assert!(cache.join("a999999-deadbeef-512.jpg").join("inside.jpg").is_file());
    assert!(cache.join("custom").join("a999999-deadbeef-256.jpg").is_file());
    assert_eq!(lib.prune_cover_cache().unwrap(), (0, 0));
    // a cache file cut short is regenerated, not served
    let whole = std::fs::read(&good).unwrap();
    std::fs::write(&good, &whole[..whole.len() / 2]).unwrap();
    assert_eq!(lib.cover_bytes(&key, 128).unwrap().1, whole);
    assert_eq!(std::fs::read(&good).unwrap(), whole);
}

/// A cache folder that was pointed at the music folder by mistake: the pruner must delete
/// nothing there, and thumbnails are simply not cached.
#[test]
fn cache_folder_misconfigured_as_the_music_folder_loses_nothing() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    write_wav_tagged(&m.join("1.wav"), 44100, 0.2, &[(b"INAM", "T"), (b"IART", "A"), (b"IPRD", "Album")]);
    std::fs::write(m.join("cover.png"), png(64, 64)).unwrap();
    // looks exactly like one of our stale thumbnails, but lives in the music folder
    std::fs::write(m.join("a999999-deadbeef-256.jpg"), vec![1u8; 2000]).unwrap();
    let mut paths = LibraryPaths::in_dir(&tmp.path().join("data"));
    paths.covers_cache = m.clone();
    let lib = Library::open(paths).unwrap();
    assert!(lib.set_roots(&[root_of(tmp.path())]).is_err(), "refused as a library folder up front");
    // … and a scan that is handed the folder directly protects it all the same
    lib.scan(&[root_of(tmp.path())], false, |_| {}).unwrap();
    let before = tree(&m);
    // the guard refuses (and asserts in debug builds — so check the release behaviour via `check`)
    assert!(fsguard::check(&m.join("a999999-deadbeef-256.jpg")).is_err());
    assert!(fsguard::check(&m.join("a1-00000000-64.jpg")).is_err());
    assert_eq!(tree(&m), before);
}

/// Finding 10: importing one outside file used to wipe covers that live in a sub-folder, and an
/// offline root lost its cover keys (then the thumbnails were pruned).
#[test]
fn album_art_survives_runs_that_did_not_look_at_the_folder() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    write_wav_tagged(&m.join("Sub Art").join("1.wav"), 44100, 0.2, &[(b"INAM", "S"), (b"IART", "A"), (b"IPRD", "Sub Art")]);
    std::fs::create_dir_all(m.join("Sub Art").join("Scans")).unwrap();
    std::fs::write(m.join("Sub Art").join("Scans").join("front.png"), png(200, 200)).unwrap();
    write_wav_tagged(&m.join("Plain").join("1.wav"), 44100, 0.2, &[(b"INAM", "P"), (b"IART", "A"), (b"IPRD", "Plain")]);
    std::fs::write(m.join("Plain").join("folder.png"), png(100, 100)).unwrap();
    let outside = tmp.path().join("elsewhere").join("x.wav");
    write_wav_tagged(&outside, 44100, 0.2, &[(b"INAM", "Outside"), (b"IART", "Z"), (b"IPRD", "Out")]);
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    scan(&lib);
    let keys = |lib: &Library| -> Vec<(String, Option<String>)> {
        let mut v: Vec<_> = lib.snapshot().unwrap().albums.iter().map(|a| (a.title.clone(), a.cover_key.clone())).collect();
        v.sort();
        v
    };
    let before = keys(&lib);
    assert!(before.iter().all(|(_, k)| k.is_some()), "{before:?}");
    let sub_key = before.iter().find(|(t, _)| t == "Sub Art").unwrap().1.clone().unwrap();
    assert!(lib.cover_bytes(&sub_key, 64).is_some());
    // import one unrelated file
    assert_eq!(lib.import_paths(std::slice::from_ref(&outside)).unwrap().len(), 1);
    assert_eq!(keys(&lib), before, "covers changed after importing an unrelated file");
    // the root goes offline (renamed away): rows stay, covers stay, thumbnails are not pruned
    std::fs::rename(&m, tmp.path().join("music.offline")).unwrap();
    let r = scan(&lib);
    assert_eq!((r.removed, r.marked_missing), (0, 0), "{r:?}");
    assert_eq!(keys(&lib), before);
    assert_eq!(lib.prune_cover_cache().unwrap().0, 0);
    assert!(covers::cache_path(&lib.paths().covers_cache, &sub_key, false, 64).is_file());
    std::fs::rename(tmp.path().join("music.offline"), &m).unwrap();
    assert!(!scan(&lib).changed());
    assert_eq!(keys(&lib), before);
    // a cover that really is removed is noticed by a scan that did look
    std::fs::remove_file(m.join("Plain").join("folder.png")).unwrap();
    scan(&lib);
    assert_eq!(lib.snapshot().unwrap().albums.iter().find(|a| a.title == "Plain").unwrap().cover_key, None);
}

#[test]
fn full_rescan_keeps_waveforms_of_unchanged_files() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    write_wav(&m.join("a.wav"), 44100, 0.3);
    write_wav(&m.join("b.wav"), 44100, 0.3);
    let lib = lib_in(tmp.path());
    lib.set_roots(&[root_of(tmp.path())]).unwrap();
    scan(&lib);
    let s = lib.snapshot().unwrap();
    let (a, b) = (by_title(&s, "a").id, by_title(&s, "b").id);
    lib.put_waveform(a, &[0.25; 16]).unwrap();
    lib.put_waveform(b, &[0.75; 16]).unwrap();
    lib.rescan(true, |_| {}).unwrap();
    assert_eq!(lib.get_waveform(a).unwrap(), Some(vec![0.25; 16]), "a full rescan dropped every waveform");
    // … but a file whose audio changed loses its (now wrong) waveform
    std::thread::sleep(Duration::from_millis(20));
    write_wav(&m.join("b.wav"), 44100, 0.6);
    scan(&lib);
    assert_eq!(lib.get_waveform(b).unwrap(), None);
    assert!(lib.get_waveform(a).unwrap().is_some());
}

// ------------------------------------------------------------------------------------------------
// 8. Hard guarantee: nothing under a library root is ever created, written, renamed or deleted
// ------------------------------------------------------------------------------------------------

/// Every file and folder under `dir`: relative path → (size, mtime, content hash).
fn tree(dir: &Path) -> Vec<(String, u64, std::time::SystemTime, u64)> {
    let mut out = Vec::new();
    for e in walkdir::WalkDir::new(dir).sort_by_file_name() {
        let e = e.unwrap();
        // ask the file / folder itself: the copy of the timestamps in the parent's directory
        // index is updated lazily on NTFS
        let m = std::fs::metadata(e.path()).unwrap();
        let rel = e.path().strip_prefix(dir).unwrap().to_string_lossy().into_owned();
        let hash = if m.is_file() { util::fnv64(&[&std::fs::read(e.path()).unwrap()]) } else { 0 };
        out.push((rel, if m.is_file() { m.len() } else { 0 }, m.modified().unwrap(), hash));
    }
    out
}

#[test]
fn the_library_never_modifies_anything_under_a_library_root() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    // a small but varied library: tagged files, a cue image, covers (folder + sub-folder), a
    // playlist file lying in the music folder, an unparseable file
    for i in 1..=3 {
        write_wav_tagged(&m.join("Band - Album").join(format!("0{i}.wav")), 44100, 0.3, &[(b"INAM", &format!("Song {i}")), (b"IART", "Band"), (b"IPRD", "Album")]);
    }
    std::fs::write(m.join("Band - Album").join("cover.png"), png(400, 400)).unwrap();
    write_wav(&m.join("Cue Album").join("image.wav"), 44100, 3.0);
    std::fs::write(m.join("Cue Album").join("album.cue"), CUE3).unwrap();
    std::fs::create_dir_all(m.join("Cue Album").join("Scans")).unwrap();
    std::fs::write(m.join("Cue Album").join("Scans").join("front.png"), png(120, 120)).unwrap();
    std::fs::write(m.join("broken.flac"), b"not audio").unwrap();
    std::fs::write(m.join("list.m3u8"), "#EXTM3U\nBand - Album\\01.wav\nCue Album\\image.wav\n").unwrap();
    write_wav(&m.join("Moves").join("here.wav"), 22050, 0.2);
    // an F2K profile to import from (outside the root)
    let f2k = tmp.path().join("f2k");
    std::fs::create_dir_all(f2k.join("album_covers")).unwrap();
    std::fs::create_dir_all(f2k.join("playlists")).unwrap();
    std::fs::write(f2k.join("album_covers").join("band__album.png"), png(64, 64)).unwrap();
    std::fs::write(f2k.join("album_covers").join("index.json"), "{\"byKey\":{\"band|album\":\"band__album.png\"}}").unwrap();
    std::fs::write(f2k.join("playlists").join("01_mix.m3u8"), format!("#EXTM3U\n{}\n", m.join("Band - Album").join("02.wav").display())).unwrap();

    let before = tree(&m);
    assert!(before.len() > 12);
    let data = tmp.path().join("data");
    {
        let lib = Arc::new(Library::open(LibraryPaths::in_dir(&data)).unwrap());
        lib.set_roots(&[root_of(tmp.path())]).unwrap();
        scan(&lib);
        lib.rescan(true, |_| {}).unwrap();
        let snap = lib.snapshot().unwrap();
        assert!(snap.tracks.len() >= 8);
        // covers: every bucket, warm, prune, custom covers on/off
        for a in &snap.albums {
            if let Some(k) = &a.cover_key {
                for size in [64, 300, 2000] {
                    lib.cover_bytes(k, size);
                }
            }
        }
        lib.warm_covers(128, |_| {}).unwrap();
        lib.prune_cover_cache().unwrap();
        // stats, playlists, waveforms, history, overrides, analysis
        let ids: Vec<TrackId> = snap.tracks.iter().map(|t| t.id).collect();
        for id in &ids {
            lib.record_play(*id).unwrap();
            lib.set_loved(*id, true).unwrap();
            lib.put_waveform(*id, &[0.5; 32]).unwrap();
            lib.track_details(*id).unwrap();
        }
        lib.add_play(ids[0], 1, 100.0, true).unwrap();
        let pl = lib.create_playlist("Mine", &ids).unwrap();
        lib.set_track_auto_eq_override(ids[0], Some(&AutoEqOverride::Off)).unwrap();
        for a in &snap.albums {
            if let Some(job) = lib.analysis_job(a.id).unwrap() {
                let loud: Vec<_> = job.tracks.iter().map(|t| (t.id, Some(TrackLoudness { lufs: -14.0, peak: 0.8 }))).collect();
                let spec: Vec<_> = job.tracks.iter().map(|t| (t.id, Some(TrackSpectrum { bands_db: [-40.0; autoeq::BANDS], secs: 200.0 }))).collect();
                lib.put_analysis(a.id, &loud, None, &spec).unwrap();
            }
        }
        lib.recompute_auto_eq().unwrap();
        lib.history_stats(riff_core::StatsRange::All).unwrap();
        lib.find_duplicates(false).unwrap();
        lib.similar_tracks(&[ids[0]], 5, &[]).unwrap();
        // imports that READ from the music folder
        lib.import_playlist_files(&[m.join("list.m3u8")]).unwrap();
        lib.import_paths(&[m.join("Cue Album").join("album.cue"), m.join("Band - Album")]).unwrap();
        let rep = lib.import_f2k(&f2k).unwrap();
        assert_eq!((rep.album_covers, rep.playlists.len()), (1, 1));
        lib.reload_custom_covers();
        lib.set_setting("custom_covers", Some("1")).unwrap();
        for a in &lib.snapshot().unwrap().albums {
            if let Some(k) = &a.cover_key {
                lib.cover_bytes(k, 256);
            }
        }
        lib.prepare_custom_masters();
        // export: refused inside the root (and nothing is created there), fine outside
        for target in [m.join("export.m3u8"), m.join("Band - Album").join("x.m3u8"), m.join("NewDir").join("x.m3u8")] {
            let e = lib.export_playlist(&pl.id, &target).unwrap_err();
            assert!(format!("{e:#}").contains("music library"), "{e:#}");
            assert!(lib.export_playlist_ids(&pl.id, &target, &ids).is_err());
            assert!(!target.exists());
        }
        let out = tmp.path().join("exports");
        std::fs::create_dir_all(&out).unwrap();
        lib.export_playlist(&pl.id, &out.join("mine.m3u8")).unwrap();
        lib.export_playlist(&pl.id, &out.join("mine.m3u8")).unwrap(); // overwrite
        assert!(std::fs::read_to_string(out.join("mine.m3u8")).unwrap().contains("#RIFF-CUE:2"));
        assert_eq!(std::fs::read_dir(&out).unwrap().count(), 1, "no temp file left behind");
        assert!(lib.export_playlist(&pl.id, &out.join("oops.flac")).is_err(), "never over a music file name");
        assert!(lib.export_playlist(&pl.id, &out.join("cover.jpg")).is_err());
        // the watcher scanning, a cancelled scan, maintenance, shutdown
        let w = lib.watch_with_gap(Some(Duration::from_millis(0)), |_| {}).unwrap();
        drop(w);
        lib.cancel_scan();
        scan(&lib);
        lib.maintain();
        lib.checkpoint().unwrap();
        lib.remove_missing_tracks(&ids).unwrap();
        lib.shutdown();
    }
    // a restart (dirty check / migration paths run against the same data dir)
    {
        let lib = Library::open(LibraryPaths::in_dir(&data)).unwrap();
        scan(&lib);
        lib.prune_cover_cache().unwrap();
    }
    let after = tree(&m);
    assert_eq!(before.len(), after.len(), "files or folders were created / deleted under the root");
    for (b, a) in before.iter().zip(&after) {
        assert_eq!(b, a, "changed under the root: {}", b.0);
    }
    // and the data dir is where everything went
    assert!(data.join("library.sqlite").is_file());
    assert!(std::fs::read_dir(data.join("covers")).unwrap().count() > 0);
    // the registry forgets a closed library: the same path is writable for a test again
    assert!(fsguard::check(&m.join("x")).is_ok());
}

/// The database itself may not live in the music folder.
#[test]
fn database_inside_a_library_root_is_refused() {
    let tmp = tempfile::tempdir().unwrap();
    let m = tmp.path().join("music");
    write_wav(&m.join("a.wav"), 8000, 0.1);
    let paths = LibraryPaths { db: m.join("library.sqlite"), covers_cache: tmp.path().join("c"), custom_covers: tmp.path().join("cc") };
    let lib = Library::open(paths.clone()).unwrap(); // no roots yet: allowed
    // making Riff's own folder a library root is refused up front …
    let e = lib.set_roots(&[root_of(tmp.path())]).unwrap_err();
    assert!(e.to_string().contains("own data folder"), "{e}");
    assert!(lib.set_roots(&[tmp.path().join("c").to_string_lossy().into_owned()]).is_err(), "the cover cache neither");
    assert!(lib.roots().unwrap().is_empty());
    // … and a database that already sits in a root (settings edited by hand, an older build) is
    // not opened: every write to it would be a write into the music folder
    lib.writer().execute("INSERT INTO settings(key, value) VALUES('roots', ?1)", [serde_json::to_string(&[root_of(tmp.path())]).unwrap()]).unwrap();
    drop(lib);
    match Library::open(paths) {
        Err(LibraryOpenError::Io(d)) => assert!(d.contains("music library"), "{d}"),
        other => panic!("{:?}", other.map(|_| ())),
    }
}

// ------------------------------------------------------------------------------------------------
// 9. Parsers never panic, loop or allocate wildly on bad input
// ------------------------------------------------------------------------------------------------

/// xorshift64* — deterministic "random" input for the property tests.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
    fn bytes(&mut self, n: usize) -> Vec<u8> {
        (0..n).map(|_| self.next() as u8).collect()
    }
}

/// Run `f` on another thread and fail when it does not come back in time (an endless loop in a
/// parser would otherwise hang the test run — and, in the app, the scan holding `scan_lock`).
fn must_finish<T: Send + 'static>(what: &str, limit: Duration, f: impl FnOnce() -> T + Send + 'static) -> T {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(f());
    });
    rx.recv_timeout(limit).unwrap_or_else(|_| panic!("{what}: did not finish within {limit:?} (endless loop or panic)"))
}

#[test]
fn m3u_and_cue_parsers_survive_random_input() {
    must_finish("text parsers", Duration::from_secs(120), || {
        let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
        // building blocks that steer random input into the interesting branches
        let words: &[&str] = &[
            "#EXTM3U", "#EXTINF:", "#PLAYLIST:", "#RIFF-CUE:", "file:///", "file://", "%", "%2", "%zz", "%D0%9F", "%я", "%日本", "100%", "\\\\srv\\share\\", "C:\\", "..\\", "./",
            "/", "\u{feff}", "\r\n", "\n", ",", "-1", "nan", "inf", "1e999", "99999999999999999999", "FILE", "TRACK", "INDEX", "INDEX 01", "INDEX 00", "TITLE", "PERFORMER",
            "REM", "REM DATE", "REM GENRE", "REM DISCNUMBER", "REM REPLAYGAIN_ALBUM_GAIN", "REM REPLAYGAIN_TRACK_PEAK", "AUDIO", "WAVE", "\"", "\"\"", "00:00:00", "99:99:99",
            ":", "::", "01", "00", " ", "\t", "музыка.flac", "音楽.mp3", "a.wav", "\0", "\u{fffd}", "🎵",
        ];
        for i in 0..6000 {
            let raw: Vec<u8> = if i % 3 == 0 {
                let n = rng.below(300);
                rng.bytes(n)
            } else {
                let mut s = Vec::new();
                for _ in 0..rng.below(40) {
                    if rng.below(5) == 0 {
                        let n = rng.below(6);
                        s.extend(rng.bytes(n));
                    } else {
                        s.extend_from_slice(words[rng.below(words.len())].as_bytes());
                    }
                }
                s
            };
            // playlist: decode → parse → every entry path is usable
            let text = playlists::decode_playlist_bytes(&raw);
            let m = playlists::parse_m3u(&text, Path::new("D:\\lists"));
            for e in &m.entries {
                let _ = path_key(&e.path.to_string_lossy());
                assert!(e.duration.is_none_or(|d| d >= 0.0));
            }
            let _ = util::percent_decode(&text);
            let _ = util::percent_decode(&String::from_utf8_lossy(&raw));
            // cue: decode → parse → classify → spans → resolve
            let sheet = cue::parse_cue(&cue::decode_cue_bytes(&raw));
            let _ = cue::is_image_cue(&sheet);
            for f in &sheet.files {
                assert!(!f.tracks.is_empty());
                let sp = cue::spans(f);
                assert_eq!(sp.len(), f.tracks.len());
                for s in &sp {
                    assert!(s.start.is_finite() && s.start >= 0.0, "{}", s.start);
                    assert!(s.end.is_none_or(|e| e >= s.start));
                }
                let _ = cue::resolve_file(Path::new("D:\\a\\x.cue"), &f.name, sheet.files.len() == 1, &[PathBuf::from("D:\\a\\x.flac")]);
            }
            let _ = cue::parse_msf(&String::from_utf8_lossy(&raw));
            let _ = util::parse_year(&text);
            let _ = util::parse_lead_f32(&text);
        }
    });
    // the two inputs from the audit report
    let m = playlists::parse_m3u("file:///C:/music/100%aя.flac\nfile:///D:/音楽/100%日本.mp3\n", Path::new("D:\\"));
    assert_eq!(m.entries[0].path, PathBuf::from("C:\\music\\100%aя.flac"));
    assert_eq!(m.entries[1].path, PathBuf::from("D:\\音楽\\100%日本.mp3"));
}

fn be32(v: u32) -> [u8; 4] {
    v.to_be_bytes()
}

fn bx(ty: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(body.len() + 8);
    v.extend_from_slice(&be32(body.len() as u32 + 8));
    v.extend_from_slice(ty);
    v.extend_from_slice(body);
    v
}

/// A tiny fragmented MP4 with a FLAC sample entry: duration only from `trun` (3 × 1024 @ 48 kHz).
fn sample_mp4() -> Vec<u8> {
    let cat = |parts: &[Vec<u8>]| parts.concat();
    let mut mvhd = vec![0u8; 100];
    mvhd[12..16].copy_from_slice(&be32(1000));
    let mut mdhd = vec![0u8; 24];
    mdhd[12..16].copy_from_slice(&be32(48_000));
    let mut hdlr = vec![0u8; 24];
    hdlr[8..12].copy_from_slice(b"soun");
    let stsd = cat(&[vec![0, 0, 0, 0, 0, 0, 0, 1], bx(b"fLaC", &[0u8; 28])]);
    let stbl = bx(b"stbl", &bx(b"stsd", &stsd));
    let mdia = bx(b"mdia", &cat(&[bx(b"mdhd", &mdhd), bx(b"hdlr", &hdlr), bx(b"minf", &stbl)]));
    let moov = bx(b"moov", &cat(&[bx(b"mvhd", &mvhd), bx(b"trak", &mdia), bx(b"mvex", &bx(b"trex", &[0u8; 24]))]));
    let tfhd = cat(&[be32(0x08).to_vec(), be32(1).to_vec(), be32(1024).to_vec()]);
    let trun = cat(&[be32(0x100).to_vec(), be32(3).to_vec(), be32(1024).to_vec(), be32(1024).to_vec(), be32(1024).to_vec()]);
    let moof = bx(b"moof", &bx(b"traf", &cat(&[bx(b"tfhd", &tfhd), bx(b"trun", &trun)])));
    cat(&[bx(b"ftyp", b"isomiso5"), moov, moof, bx(b"mdat", &[0u8; 64])])
}

fn id3(title: &str) -> Vec<u8> {
    let mut frame = b"TIT2".to_vec();
    frame.extend_from_slice(&be32(title.len() as u32 + 1));
    frame.extend_from_slice(&[0, 0, 0]);
    frame.extend_from_slice(title.as_bytes());
    let n = frame.len() as u32;
    let mut v = b"ID3\x03\x00\x00".to_vec();
    v.extend_from_slice(&[(n >> 21) as u8 & 0x7f, (n >> 14) as u8 & 0x7f, (n >> 7) as u8 & 0x7f, n as u8 & 0x7f]);
    v.extend_from_slice(&frame);
    v
}

/// A tiny DSF: DSD64 stereo, 2 822 400 samples (1 s), ID3 tag at the end.
fn sample_dsf() -> Vec<u8> {
    let data = vec![0x69u8; 256];
    let tag = id3("Dsf Title");
    let meta = 28 + 52 + 12 + data.len() as u64;
    let mut v = b"DSD ".to_vec();
    v.extend_from_slice(&28u64.to_le_bytes());
    v.extend_from_slice(&(meta + tag.len() as u64).to_le_bytes());
    v.extend_from_slice(&meta.to_le_bytes());
    v.extend_from_slice(b"fmt ");
    v.extend_from_slice(&52u64.to_le_bytes());
    for x in [1u32, 0, 2, 2, 2_822_400, 1] {
        v.extend_from_slice(&x.to_le_bytes());
    }
    v.extend_from_slice(&2_822_400u64.to_le_bytes());
    v.extend_from_slice(&4096u32.to_le_bytes());
    v.extend_from_slice(&0u32.to_le_bytes());
    v.extend_from_slice(b"data");
    v.extend_from_slice(&(12 + data.len() as u64).to_le_bytes());
    v.extend_from_slice(&data);
    v.extend_from_slice(&tag);
    v
}

fn dff_chunk(id: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let mut v = id.to_vec();
    v.extend_from_slice(&(body.len() as u64).to_be_bytes());
    v.extend_from_slice(body);
    if body.len() % 2 == 1 {
        v.push(0);
    }
    v
}

/// A tiny DFF: DSD64 stereo, 705 600 bytes claimed … no: 352 800 data bytes = 0.5 s — kept short
/// here (the DSD chunk holds 256 bytes), with an ID3 chunk.
fn sample_dff() -> Vec<u8> {
    let prop = [
        b"SND ".to_vec(),
        dff_chunk(b"FS  ", &2_822_400u32.to_be_bytes()),
        dff_chunk(b"CHNL", &[0, 2, b'S', b'L', b'F', b'T', b'S', b'R', b'G', b'T']),
        dff_chunk(b"CMPR", b"DSD \x0enot compressed\x00"),
    ]
    .concat();
    let body = [b"DSD ".to_vec(), dff_chunk(b"FVER", &[1, 5, 0, 0]), dff_chunk(b"PROP", &prop), dff_chunk(b"DSD ", &[0x69u8; 256]), dff_chunk(b"ID3 ", &id3("Dff Title"))]
        .concat();
    let mut v = b"FRM8".to_vec();
    v.extend_from_slice(&(body.len() as u64).to_be_bytes());
    v.extend_from_slice(&body);
    v
}

#[test]
fn valid_samples_parse() {
    let dir = tempfile::tempdir().unwrap();
    let p = mp4box::probe_reader(std::io::Cursor::new(sample_mp4()), sample_mp4().len() as u64);
    assert_eq!(p.codec, Some(*b"fLaC"));
    assert!(p.fragmented);
    assert_eq!(p.duration, Some(3.0 * 1024.0 / 48_000.0));
    let dsf = dir.path().join("a.dsf");
    std::fs::write(&dsf, sample_dsf()).unwrap();
    let (i, st) = tags::read_file_status(&dsf, false);
    assert_eq!(st, ReadStatus::Ok);
    assert_eq!((i.codec.as_str(), i.sample_rate, i.channels, i.title.as_deref()), ("DSD64", 2_822_400, 2, Some("Dsf Title")));
    assert!((i.duration - 1.0).abs() < 1e-9);
    let dff = dir.path().join("a.dff");
    std::fs::write(&dff, sample_dff()).unwrap();
    let (i, st) = tags::read_file_status(&dff, false);
    assert_eq!(st, ReadStatus::Ok);
    assert_eq!((i.codec.as_str(), i.sample_rate, i.channels, i.title.as_deref()), ("DSD64", 2_822_400, 2, Some("Dff Title")));
    assert!((i.duration - 256.0 * 8.0 / 2.0 / 2_822_400.0).abs() < 1e-9);
    // a file that does not exist is an I/O problem, not "no tags"
    assert_eq!(tags::read_file_status(&dir.path().join("nope.dsf"), false).1, ReadStatus::Transient);
    assert_eq!(tags::read_file_status(&dir.path().join("nope.flac"), false).1, ReadStatus::Transient);
    std::fs::write(dir.path().join("junk.dsf"), b"junk").unwrap();
    assert_eq!(tags::read_file_status(&dir.path().join("junk.dsf"), false).1, ReadStatus::Unparsed);
}

/// The auditor's 92-byte DFF: a chunk size of 0xFFFF_FFFF_FFFF_FFF4 wrapped the position back
/// onto itself — the scan thread spun forever while holding `scan_lock`.
#[test]
fn dff_with_a_wrapping_chunk_size_terminates() {
    let dir = tempfile::tempdir().unwrap();
    let mut f = b"FRM8".to_vec();
    f.extend_from_slice(&80u64.to_be_bytes());
    f.extend_from_slice(b"DSD ");
    f.extend_from_slice(b"JUNK");
    f.extend_from_slice(&0xFFFF_FFFF_FFFF_FFF4u64.to_be_bytes());
    f.resize(92, 0);
    let p = dir.path().join("loop.dff");
    std::fs::write(&p, &f).unwrap();
    let (info, st) = must_finish("dff", Duration::from_secs(10), move || tags::read_file_status(&p, true));
    assert_eq!(st, ReadStatus::Ok);
    assert_eq!((info.codec.as_str(), info.duration), ("DSD", 0.0));
    // same idea inside PROP, and sizes just past the end of the file
    for size in [u64::MAX, u64::MAX - 1, u64::MAX - 11, u64::MAX - 12, 1 << 63, 93, 1 << 40] {
        let mut g = sample_dff();
        g[16 + 4..16 + 12].copy_from_slice(&size.to_be_bytes()); // FVER size
        let q = dir.path().join(format!("s{size}.dff"));
        std::fs::write(&q, &g).unwrap();
        let q2 = q.clone();
        must_finish("dff size", Duration::from_secs(10), move || tags::read_file_status(&q2, true));
        let mut g = sample_dff();
        let prop = 16 + 16; // FVER chunk is 12 + 4 bytes; inside PROP: "SND " then FS chunk
        g[prop + 12 + 4 + 4..prop + 12 + 4 + 12].copy_from_slice(&size.to_be_bytes());
        std::fs::write(&q, &g).unwrap();
        must_finish("dff prop size", Duration::from_secs(10), move || tags::read_file_status(&q, true));
    }
}

/// Truncated and randomly damaged versions of small valid files: every reader comes back with
/// some answer — no panic, no endless loop, no giant allocation.
#[test]
fn truncated_and_corrupted_files_never_hang_or_panic() {
    must_finish("binary parsers", Duration::from_secs(300), || {
        let dir = tempfile::tempdir().unwrap();
        let wav = {
            let p = dir.path().join("src.wav");
            write_wav_tagged(&p, 8000, 0.02, &[(b"INAM", "Wav Title"), (b"IART", "Someone")]);
            std::fs::read(&p).unwrap()
        };
        let samples: Vec<(&str, Vec<u8>)> = vec![("dsf", sample_dsf()), ("dff", sample_dff()), ("m4a", sample_mp4()), ("wav", wav)];
        let mut rng = Rng(0xDEAD_BEEF_CAFE_F00D);
        let mut runs = 0usize;
        let check = |ext: &str, bytes: &[u8], n: usize| {
            // in-memory readers first (cheap), then the real entry points on a file
            if ext == "m4a" {
                let p = mp4box::probe_reader(std::io::Cursor::new(bytes), bytes.len() as u64);
                assert!(p.duration.is_none_or(|d| d.is_finite() && d >= 0.0));
                // a wrong length (longer than the data) must not matter either
                let _ = mp4box::probe_reader(std::io::Cursor::new(bytes), u64::MAX);
            }
            let p = dir.path().join(format!("case{}.{ext}", n % 8));
            std::fs::write(&p, bytes).unwrap();
            let (info, _status) = tags::read_file_status(&p, n.is_multiple_of(2));
            assert!(info.duration.is_finite() && info.duration >= 0.0 && info.duration < 1e7, "{}", info.duration);
            assert!(!info.codec.is_empty());
            if n.is_multiple_of(5) {
                let _ = tags::read_raw_tags(&p);
                let _ = tags::read_embedded_picture(&p);
                let _ = mp4box::probe(&p);
            }
        };
        for (ext, bytes) in &samples {
            // every prefix
            for len in 0..=bytes.len() {
                check(ext, &bytes[..len], runs);
                runs += 1;
            }
            // random damage: flipped bytes, 0xFF runs (huge sizes / counts), random tails
            for _ in 0..500 {
                let mut b = bytes.clone();
                match rng.below(4) {
                    0 => {
                        for _ in 0..1 + rng.below(4) {
                            let i = rng.below(b.len());
                            b[i] = rng.next() as u8;
                        }
                    }
                    1 => {
                        let i = rng.below(b.len());
                        let n = 1 + rng.below(8);
                        for x in b.iter_mut().skip(i).take(n) {
                            *x = 0xFF;
                        }
                    }
                    2 => {
                        let i = rng.below(b.len());
                        let n = rng.below(64);
                        b.truncate(i);
                        b.extend(rng.bytes(n));
                    }
                    _ => {
                        // a plausible-looking but absurd 64-bit size somewhere
                        let i = rng.below(b.len().saturating_sub(8).max(1));
                        let v = [u64::MAX - 11, u64::MAX, 1 << 62, (b.len() as u64) + 1, 0][rng.below(5)];
                        let bytes8 = if rng.below(2) == 0 { v.to_be_bytes() } else { v.to_le_bytes() };
                        for (k, x) in bytes8.iter().enumerate() {
                            if i + k < b.len() {
                                b[i + k] = *x;
                            }
                        }
                    }
                }
                check(ext, &b, runs);
                runs += 1;
            }
        }
        // pure noise under every extension
        for ext in ["dsf", "dff", "m4a", "mp4", "wav", "flac", "mp3", "wv", "ape", "ogg"] {
            for _ in 0..40 {
                let n = rng.below(600);
                let b = rng.bytes(n);
                check(ext, &b, runs);
                runs += 1;
            }
        }
        assert!(runs > 3000, "{runs}");
    });
}

/// A box list that never ends (millions of 8-byte boxes) is cut off by the box budget.
#[test]
fn mp4_walk_is_bounded() {
    let mut b = bx(b"ftyp", b"isom");
    let n = 600_000usize;
    b.reserve(n * 8);
    for _ in 0..n {
        b.extend_from_slice(&be32(8));
        b.extend_from_slice(b"free");
    }
    let len = b.len() as u64;
    let t = std::time::Instant::now();
    let p = must_finish("mp4 boxes", Duration::from_secs(30), move || mp4box::probe_reader(std::io::Cursor::new(b), len));
    assert_eq!(p.codec, None);
    assert!(t.elapsed() < Duration::from_secs(20));
    // a trun that claims four billion samples inside a 20-byte box
    let mut mp4 = sample_mp4();
    let at = mp4.windows(4).position(|w| w == b"trun").unwrap();
    mp4[at + 8..at + 12].copy_from_slice(&be32(u32::MAX));
    let len = mp4.len() as u64;
    let p = must_finish("trun", Duration::from_secs(10), move || mp4box::probe_reader(std::io::Cursor::new(mp4), len));
    assert_eq!(p.duration, Some(3.0 * 1024.0 / 48_000.0), "clamped to the entries the box really holds");
}
