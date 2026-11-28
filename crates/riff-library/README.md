# riff-library

Music library backend for Riff: scanner, tags, CUE sheets, SQLite store, albums, playlists,
cover thumbnails, play stats, waveform cache, F2K import, filesystem watcher.
Pure Rust, no UI; the Tauri glue (`src-tauri`) wraps `Library` methods 1:1 into commands.

```
src/
  lib.rs        Library facade (public API, locking, snapshot cache, shutdown / checkpoint)
  db.rs         connection setup (WAL) + migrations (PRAGMA user_version) + safety net: typed open
                errors, backup before migration, dirty flag + quick_check, WAL checkpoint
  scan.rs       walk → plan cues → diff → parallel tag read → TrackRows; `ScanIo` (injectable
                file-system access), walk / read error bookkeeping
  rescan.rs     `Library::scan` / `import_paths`: the write phase, moved-file relink, cue
                renumbering, "unknown is not deleted" rules
  store.rs      row upserts/deletes (`retire_tracks` = the only automatic delete path), album
                rebuild, snapshot loading
  fsguard.rs    `fs_write_guard`: every file write / rename / delete of the crate; refuses
                anything inside a library root
  hardening_tests.rs  tests of all of the above (data safety, parsers, the write guarantee)
  tags.rs       lofty wrapper + DSF/DFF parsers, raw tags, embedded/APE pictures
  mp4box.rs     tiny MP4 box walker: codec fourcc (ALAC/AAC/FLAC-in-MP4) + fragmented-MP4 duration
  cue.rs        CUE decoding (UTF-8/UTF-16/CP1251/CP1252/Shift_JIS/EUC-JP), parsing, image resolution
  albums.rs     album grouping (pure)
  covers.rs     art source selection, F2K custom covers index, thumbnails + disk cache
  loudness.rs   computed ReplayGain (fallback for files without RG tags): jobs, album gain, storage
  autoeq.rs     per-album Auto-EQ: genre clusters, reference LTAS, tonal-balance curve fit, analysis jobs, overrides
  playlists.rs  playlist CRUD, auto playlists, smart-rule storage, M3U parse/format, auto-rule evaluation
  history.rs    listening history (`plays`): scrobble rule, stats aggregates for the stats page
  dupes.rs      duplicate finder (same normalized artist + title, duration within 2 s) — read-only
  tools.rs      `Library` methods of the tools: history + cached stats, duplicates, missing-files
                cleanup, smart playlists, export with resolved ids (tests: tools_tests.rs)
  f2k.rs        one-time import from F2K Custom (playlists + EQ bindings + stylized covers)
  watch.rs      notify watcher on roots (2 s debounce) → incremental scan
  util.rs       path keys, slugs, ids, parsing helpers
  bin/riff-scan.rs  dev CLI (scan / probe / covers / F2K import / benchmarks)
```

## Quick use

```powershell
$env:CARGO_TARGET_DIR="C:\VibePrograms\Riff\target\library"   # agents: own target dir
$env:RIFF_DATA_DIR="C:\VibePrograms\Riff\data"
cargo run --release -p riff-library --bin riff-scan -- E:\music            # incremental scan
cargo run --release -p riff-library --bin riff-scan -- - --full            # full re-read of stored roots
cargo run --release -p riff-library --bin riff-scan -- - --no-scan --import-f2k "C:\VibePrograms\F2K Custom"
cargo run --release -p riff-library --bin riff-scan -- - --no-scan --cover-bench 400 --warm 256
cargo run --release -p riff-library --bin riff-scan -- - --no-scan --find "hybrid theory" --track 123
cargo run --release -p riff-library --bin riff-scan -- --probe "E:\music\...\file.m4a"
```

## Schema (SQLite, WAL, `data/library.sqlite`)

| table | key | notes |
|---|---|---|
| `tracks` | `id` INTEGER PK; `UNIQUE(path_key, cue_index)` | all `Track` fields + `path_key` (lowercased, `\` separators), `cue_index` (0 = whole file, n = CUE TRACK n), `cue_path`, `cue_sig` (cue mtime:size), `dir`, `has_art`, `in_library`, `file_mtime`, `file_size`. Stats (`play_count`, `last_played`, `loved`, `added_at`) survive rescans because rows are upserted in place. |
| `albums` | `id` PK; `UNIQUE(key)` | `key` = group-dir path key + `\x1f` + normalized title → stable ids. `art_path` (folder image), `art_track` (file with embedded art), `cover_key`, `track_ids` (CSV, ordered disc/track/title). |
| `playlists` | `id` TEXT PK | `kind` normal/auto, `rule`, `eq_preset`, `position` (sidebar order). |
| `playlist_items` | (`playlist_id`, `pos`) | → `track_id`. |
| — | — | v2: `loudness_lufs`, `rg_calc_track_gain/peak`, `rg_calc_album_gain/peak`, `loudness_at` on `tracks` (computed loudness; NULL `loudness_at` = pending; reset when the file changes). |
| — | — | v3: `spectrum` (31 × f32 LTAS blob), `spectrum_secs`, `spectrum_ver` on `tracks` (NULL/old version = pending; reset when the file changes). |
| `plays` | `id` PK; covering indexes `plays_started(started_at, track_id, seconds_listened)`, `plays_track(track_id, started_at)` | v4: listening history. One row per play that passed the scrobble rule (≥ 50 % or ≥ 4 min really listened): `track_id`, `started_at` (unix ms), `seconds_listened`, `completed`. Rows of deleted tracks stay with `track_id = 0` (time still counts in totals). `tracks.play_count` is independent (counts every start). |
| `album_eq` | `album_id` | computed Auto-EQ: `cluster`, album LTAS, `curve` (JSON, 100 %), `explain` (JSON: reference, deviation, reasons). Rebuilt by `recompute_auto_eq`. |
| `eq_overrides` | (`kind`, `id`) | user Auto-EQ override per album/track (JSON `AutoEqOverride`). |
| `waveforms` | `track_id` | `peaks` = little-endian f32 blob. Dropped when the file changes. |
| `settings` | `key` | `roots` (JSON array), `custom_covers` ("0" = off, default on), `f2k_imported`, `auto_playlists_created`, `dirty` ("1" while a writer has the database open — see below), any app key. |
| — | — | v5: `tracks.id` / `albums.id` are `AUTOINCREMENT` (tables rebuilt, same ids and data). **An id is never handed out twice** — a playlist item, history row, override, waveform or saved queue that still holds a deleted id can never hit another track / album. `tracks.cue_index < 0` = a retired cue row parked off its TRACK number (see CUE). |

Migrations: append SQL to `db::MIGRATIONS` (never edit an entry once a build with it reached the
user's database: v1–v4 are frozen, and so is v5 from the first release that contains it).

### Database safety net (`db.rs`, all inside `Library::open`)

- **Typed open errors**: `Library::open` → `Result<Library, LibraryOpenError>` with
  `NewerSchema { found, supported }` (the file was written by a newer build — refused before a
  single byte is changed), `Corrupt(detail)`, `Locked(detail)`, `Io(detail)`; `.kind()` gives
  `newerSchema` / `corrupt` / `locked` / `io`. Through `anyhow` (`?`) the value survives as
  `err.downcast_ref::<LibraryOpenError>()`.
- **Backup before every migration**: SQLite online-backup copy to
  `library.sqlite.pre-v<N>-<UTC yyyymmdd-hhmmss>.bak` next to the database (N = first version about
  to be applied), the newest 3 are kept. A failed backup aborts the open (nothing is migrated).
- **Dirty flag + integrity check**: `settings.dirty = 1` while open, cleared by
  `Library::shutdown()` (also runs on drop). Still set at the next open = the last run did not end
  cleanly → `PRAGMA quick_check`; damage → `LibraryOpenError::Corrupt`. `Library::open_report()`
  tells what happened (version found, backup path, dirty, checked).
- **WAL**: `journal_size_limit` = 1 MB; `Library::checkpoint()` = `wal_checkpoint(TRUNCATE)`;
  `Library::maintain()` checkpoints when `-wal` is over 1 MB and is called after every scan and
  after `recompute_auto_eq` (the end of an analysis batch); `shutdown()` truncates it to zero.
- **Deletes take their dependents along** (same transaction): playlist items, waveform, track
  override with a track (`store::delete_tracks`); computed curve + album override with an album;
  `plays` rows are unlinked (`track_id = 0`). An album row whose tracks are all `missing` is kept,
  so the album returns with the same id, cover key and override.

### `fs_write_guard` (`fsguard.rs`): the music folder is never written

Every create / write / rename / delete of this crate goes through `fsguard::*`. A target inside a
library root (stored roots + the roots of the scan in flight) is refused, unless one of the
library's own folders (database folder, cover cache, `custom_covers`) lies deeper than that root
(portable Riff on the music drive). Debug builds assert (`fs_write_guard: …`), release builds
return an error and log it. Deleting helpers only remove regular files directly in a folder —
never a link, never recursively. The only write whose target the caller picks is the playlist
export; inside a root it fails with a normal error. `hardening_tests::
the_library_never_modifies_anything_under_a_library_root` runs every public operation over a
library and compares the root's tree (names, sizes, mtimes, content) before and after.

## Scan pipeline (`Library::scan` / `rescan`)

1. **Walk** roots with walkdir (on Windows the directory listing already carries mtime/size,
   so an unchanged rescan is just a walk + diff). Collect audio files, `.cue` files, images per dir.
   A root that does not exist (unplugged drive) is skipped and its tracks are left untouched.
2. **Plan CUEs** (all sheets are parsed every scan — ~110 small files). See CUE below.
3. **Diff** with DB rows: unchanged = same mtime+size (+ same cue signature and TRACK set for
   images). `full = true` rereads everything.
4. **Read** changed files in parallel (rayon) via lofty. Embedded art is only probed when the
   folder and its album folder have no image files (keeps reads small).
   Fallbacks: title ← file name, album ← album-folder name, track no ← leading number of the
   file name, disc no ← disc folder name (`CD 2`).
5. **Write** in one transaction (`rescan.rs`): cue renumbering, re-link moved/renamed files, upsert
   rows, retire stale rows of present files, handle vanished files (rows referenced by a playlist
   or with play_count / ♥ / a track override → `missing = 1`, otherwise deleted), rows outside the
   current roots → `in_library = 0` or deleted.
6. **Albums** rebuilt (diff-written) → snapshot cache invalidated. `ScanReport::changed()` is false
   when nothing visible changed (the glue then sends no event). `prune_cover_cache()` removes
   thumbnails of cover keys that no longer exist.

A scan holds no DB lock while it walks and reads tags; reads use a second connection (one shared
reader, so two reads still wait for each other). `Library::cancel_scan()` stops the scan in flight
(`Err` carrying `ScanCancelled`; a scan only writes in its last step, so nothing is half-done).

**ffmpeg fallback** (`ffprobe.rs`): a file lofty cannot parse (WMA, MP4s with atoms it rejects) or
parses without a duration is described by `ffmpeg -hide_banner -nostdin -i <file>` instead — no
output file, nothing decoded; the printed banner gives duration, codec, sample rate, channels and
the tags. One process per such file, killed after 10 s, at most 4 at a time; no ffmpeg → the plain
extension fallback as before. The result is stored like any tag read (not looked at again until
the file changes). Rows an older version left at duration 0 are re-read by the first scan that
has ffmpeg (setting `ffprobe_retry` = done afterwards, also after a full scan), never again.

### What a scan may never do (data-safety rules)

- **Unknown is not deleted.** A directory that fails to list (`walkdir` error, access denied, a
  drive dropping mid-walk) and a file that cannot be stat'ed go to `Walked::failed`; every row
  under them is left untouched (`ScanReport::walk_errors`). A row is only "vanished" when the walk
  did not see its file AND a direct look confirms it is gone (checked before the transaction).
- **A failed read is not metadata.** `tags::read_file_status` tells `Ok` / `Unparsed` (readable
  but not parseable — final until the file changes) / `Transient` (cannot be read right now). On
  `Transient` an existing row keeps its tags, mtime and size (so the next scan reads it again); a
  new file gets a placeholder row with `file_mtime = RETRY_MTIME` that is re-read every scan until
  it works (`ScanReport::read_errors`). Parser panics are caught (`catch_unwind`).
- **An unreadable cue sheet is not a deleted cue sheet** (`CuePlans::held_cues`,
  `ScanReport::held`): read error, empty or garbage content, or an unlistable folder → the image's
  virtual tracks stay exactly as they are for this scan.
- **Every automatic delete goes through `store::retire_tracks`.** Rows that a playlist, stats or
  a track override reference are never deleted: stale cue tracks (sheet removed / shortened) and
  rows outside the roots stay as `in_library = 0` (resolvable, playable, not in albums;
  `ScanReport::retired`), vanished files as `missing = 1`. They come back with the same id.
  The only unconditional delete is the user's «Убрать из библиотеки» (`remove_missing_tracks`).
- **Moved files** are re-linked only when extension + size match, the duration is within 1 s AND
  it is the same recording: equal title + artist (+ album unless it is the folder-name fallback)
  when the file has tags, equal modification time when it has none (size + duration alone match
  unrelated WAV/DSF files). Unique in both directions; across two library roots only when nothing
  else of that size vanished or appeared. A copy-then-delete seen as two scans is merged the same
  way (the original takes over the copy's path, the stat-less twin row goes).
- Fault injection for all of this: implement `scan::ScanIo` (`dir_error`, `read_cue`,
  `read_tags`) and pass it to `Library::set_scan_io`.

Hand-written binary parsers (`tags.rs` DSF/DFF, `mp4box.rs`) treat files as untrusted: bounded
loops that must move forward, checked size arithmetic, counts clamped to their box, no allocation
from a size in the file, absurd durations → 0.

Codec names: `FLAC, ALAC, AAC, MP3, WavPack, DSD64/DSD128…, Opus, Vorbis, WAV, AIFF, APE, Musepack, WMA, TTA`.
M4A: the sample-entry fourcc decides ALAC vs AAC vs FLAC-in-MP4 (Tidal downloads are *fragmented*
MP4 with FLAC inside: lofty reports duration 0 → `mp4box` sums `mehd`/`sidx`/`trun`).
DSD: own DSF/DFF header parser (sample rate, channels, duration, ID3v2 chunk for tags; bit depth 1).

## CUE handling

- Decoding: UTF-8 (BOM or valid), UTF-16 BOM, else the most plausible of CP1251 / CP1252 /
  Shift_JIS / EUC-JP (`cue::plausibility`).
- A sheet is an **image sheet** when most FILE entries hold ≥ 2 tracks (`cue::is_image_cue`).
  Sheets with one track per FILE sit next to already-split files and are ignored.
- FILE resolution: exact (case-insensitive) → same stem with another audio extension (cue says
  `.wav`, disk has `.flac/.wv/.ape`) → single-FILE sheet: audio named like the cue → the only
  audio file in the folder.
- Several sheets for one image (EN/JP/utf-8 variants): prefer valid UTF-8, then the sheet named
  like the image, then the shortest name.
- Each TRACK becomes a virtual track: `path` = image, `cue_index` = TRACK number,
  `cue_start` = INDEX 01, `cue_end` = next TRACK's INDEX 01 (`None` for the last track = to EOF),
  duration = difference (last: image duration − start). The image file itself gets no row.
  Metadata: TITLE/PERFORMER per track, sheet PERFORMER = album artist, TITLE = album,
  REM DATE/GENRE/DISCNUMBER/REPLAYGAIN_*; missing values fall back to the image's tags
  (the image's own track gain is used as album gain).
- Row identity is `(image path, TRACK number)`. When a sheet is edited so that numbers shift
  (a track removed or inserted), rows follow their audio: an old row whose INDEX 01 position
  still exists under another number is renumbered before the upsert, so ids, stats and playlist
  entries stay with the music (`rescan::follow_cue_renumbering`). A row that is in the way and
  whose own position is gone is parked on `cue_index = -id` and then retired like any stale row.
- Stale virtual tracks (sheet gone / fewer tracks) and the whole-file row of a file that became an
  image: deleted when nothing references them, otherwise kept out of the library
  (`in_library = 0`) until the reference is gone or the track is wanted again.

## Albums

Grouped by (normalized album title, group dir) where group dir = the track's folder, or its parent
for disc folders (`CD1`, `Disc 2`, `2014 - X CD 1`). Disc suffixes in titles are ignored for the
key. Album artist = most common ALBUMARTIST, else most common ARTIST when ≥ 50 %, else
"Various Artists". Year = min. Tracks ordered by disc, track, title. Missing tracks and
out-of-library tracks are not listed in `snapshot().albums`.
Merge pass inside one group dir: `Title (Deluxe Edition)` next to `Title` → one album; untagged
strays (no artist tags, album = folder-name fallback) join the only tagged album of the folder
(or parent folder) when it is bigger. The bigger group keeps its key → album ids stay stable.
Folder art is only re-decided for albums whose folders were enumerated in the current run
(`store::ArtScope`): an import of one outside file, an offline root or a folder that failed to
list leaves the stored `art_path` / `art_track` / `cover_key` alone, and folders that were walked
are never listed a second time inside the write transaction.

## Covers

`cover_key` = `a<albumId>-<hash of art source>` (changes when the art changes → no stale cache);
albums whose art is a custom stylized cover get `a<albumId>-<hash>-c<hash of custom file>`, so
toggling `custom_covers` (glue command `set_custom_covers`) changes every affected URL. The key
alone decides the source (`-c…` → custom), never the current setting.
`Library::cover_bytes(key, size)` resolves the source lazily (memoized):

1. custom stylized cover (setting `custom_covers`, default on): `custom_covers/album_covers`
   via F2K `byKey` (`artist|album` lowercase) → `bySlug` → `<slug>.png` probe, then
   `custom_covers/artist_covers` via `byArtist` → `slugMap` → `<slug>.png` → primary artist
   (before feat./ft./,/&). Slug rule: lowercase, `&`/`+` → "and", non `[a-z0-9]` runs → `_`.
2. folder image picked during the scan from the walk listing: cover/folder/front/album…, then
   `cover*/front*` that are not back/inlay/cd/booklet/gatefold…, then the largest non-scan image,
   then a clear front in artwork sub-folders (`Covers/`, `Artwork/`, `Scans/`).
3. embedded picture (lofty; APE `Cover Art (Front)` items for WavPack/APE).

Thumbnails: buckets 64/128/256/512/1024 (smallest ≥ requested), aspect kept, never upscaled,
JPEG q88, alpha flattened, cached as `covers/<key>[-c]-<bucket>.jpg`. JPEG sources are decoded
with DCT downscaling; sources > 3 MB go through the 1024 bucket ("master") once; custom PNGs
(1280 px RGBA, ~4 MB) get a per-file JPEG master in `covers/custom/` (pre-built by
`import_f2k` / `prepare_custom_masters`). `warm_covers(size)` pre-generates a bucket for all albums.
Cache files are written temp + rename through the write guard; a cached file that is not a
complete JPEG (cut short by a crash / full disk) is regenerated. `prune_cover_cache()` only looks
at regular files directly in the cache folder whose name has the shape of our thumbnails
(`covers::cache_file_kind`) — other files, links and sub-folders are never touched; temp files go
only when they are older than 10 minutes.

## Computed loudness (ReplayGain fallback)

Most files have no REPLAYGAIN_* tags. The glue's low-priority analyzer asks for album jobs
(`loudness_pending_albums` / `loudness_job`), measures them with `riff_engine::analyze_album`
(EBU R128, true peak) and stores them via `put_loudness` (track gain = −18 − LUFS; album gain from
the engine's album measurement when the whole album was measured, otherwise the duration-weighted
energy mean of all known track values incl. tagged ones). Snapshot / `resolve_source` use
`COALESCE(tag, computed)` per field — tags always win. Files are never written.
`put_analysis(album, loudness, album_loudness, spectra)` stores one album's loudness + spectra in
ONE short transaction (preferred over `put_loudness` + `put_spectra`). All measuring happens
before the call; `recompute_auto_eq` likewise fits every curve before it takes the writer.
Every lock of the library (`Library::writer` / `reader`, snapshot build) is taken with the thread
out of Windows background mode (`util::Foreground` — leaves `THREAD_MODE_BACKGROUND` only when the
thread is in it, restores it afterwards), so the glue's background-priority analysis thread never
holds a library lock at idle I/O priority.

## Auto-EQ (per-album tonal balance)

The same background pass also measures each file's long-term average spectrum (riff-engine
`analysis.rs`, one decode for loudness + spectrum; jobs: `analysis_pending_albums` / `analysis_job`,
storage `put_spectra`). `recompute_auto_eq` builds the album spectra, the reference (per-band median
of the library, per genre cluster with ≥ 8 albums) and a gentle correction curve per album
(dead zone 1 dB, ±4 dB cap, < 40 Hz / > 16 kHz and lossy low-pass ignored, preamp = −peak). See the
module doc of `autoeq.rs`. `auto_eq_for(track, album)` is the resolver lookup (track override →
album override → computed curve).

## Similar tracks (radio, auto-continue) — `similar.rs`

`similar_tracks(seeds, n, exclude)` ranks in-library tracks against the seeds with data that is
already stored (no schema of its own): z-scored tonal shape of the LTAS spectrum (27 bands,
40 Hz – 16 kHz), loudness (LUFS or implied by ReplayGain), genre cluster + exact genre tokens, year,
same artist and the user's own playlists (two tracks in one playlist / artists sharing playlists).
Untagged tracks inherit a genre cluster from the artist's other tracks, then from the artist's
playlist neighbours, then from the album's Auto-EQ cluster. Candidates must have a spectrum and
be within `MAX_DISTANCE` (never another genre); the list is topped up with related tracks (same
artist / cluster / playlist) when that is not enough, and ends short rather than padding with
unrelated music. Diversity: ≤ 2 tracks of an artist in a row, never the same album back-to-back,
growing penalty + cap per artist/album; small random jitter per call. The feature matrix is cached
(`similar_features`, ≈ 15 ms to build for 4.4k tracks) under a fingerprint of the tracks / spectra
/ loudness / playlist tables; a warm query is 1–4 ms. `shuffle_info(ids)` gives artist / album /
recency weight for the engine's smart and album shuffle. Mixes on a real library (a COPY):
`RIFF_TEST_DB=<dir> RIFF_RADIO_SEEDS="artist - title;…" cargo test -p riff-library --release real_radio -- --ignored --nocapture`.

## Playlists

Auto playlists (created once): `all` «Все треки» (all), `hires` «Hi-Res 24/96» (hires),
`recent` «Недавно добавленные» (recent), `most` «Часто играю» (most-played), `loved` «Любимые» (loved).
Their contents are computed by the UI from `rule`; `export_playlist` evaluates the same rules in Rust.
Normal playlist ids: 8-char base36. M3U import (UTF-8 ± BOM, UTF-16 LE/BE BOM, else CP1251):
absolute/relative/`file:///` paths, `#EXTINF`,
`#PLAYLIST:`; unknown existing files are indexed on the fly. M3U8 export writes `#RIFF-CUE:<n>`
before CUE virtual tracks so re-import restores the exact track.

Smart playlists (rule builder): kind `auto`, rule = `smart:<json>` (`create_smart_playlist`,
`set_playlist_rule`; built-in auto playlists cannot be turned into smart ones). The JSON is the UI's
rule model and is evaluated only there (`src/features/smart/evaluate.ts`) — one evaluator, no
TS/Rust drift. Export therefore takes the resolved ids from the UI (`export_playlist_ids`);
`export_playlist` refuses smart rules.

## Library tools

- **History** (`history.rs`, `tools.rs`): the glue measures really listened seconds per play
  (`src-tauri/src/history.rs`) and calls `add_play` when `history::counts_as_play` holds.
  `history_stats(range)` (week / month / year / all) returns totals, top artists / albums / tracks,
  a 7 × 24 weekday × hour grid (local time), quality shares, «новое за период» (first play ever
  inside the window) and the day streak. One index-only range scan of the window + a first-play
  group-by + a per-day skip scan, joined with the cached snapshot (≈ 10–25 ms for 30 000 plays);
  cached per range until a play is added, the library changes, or 5 minutes pass. `clear_history`
  deletes the rows only.
- **Duplicates** (`dupes.rs`): `find_duplicates(same_album)` → groups, best copy first
  (DSD > lossless by bit depth / rate > lossy by bitrate; then file size). Nothing is modified.
- **Missing files**: `remove_missing_tracks(ids)` forgets rows that are `missing` and whose file
  really does not exist (rows + playlist items; `plays` unlinked). Finding them again = a rescan.
- Dev report: `riff-scan - --no-scan --tools` (add `--fake-history 20000` on a COPY to benchmark).

## Decisions

- `import_paths` (Explorer drops): files outside the roots are indexed with `in_library = false`
  — present in `snapshot().tracks` (playable, usable in playlists/queue) but not in albums or the
  "all" playlist. They are kept while they exist on disk or are referenced/have stats.
- `added_at` = file creation time (≈ when the file was put into the library folder), capped at now,
  so «Недавно добавленные» is meaningful right after the first scan.
- `snapshot()` returns `Arc<LibrarySnapshot>`; `set_loved`/`record_play`/`put_loudness` patch the
  cached snapshot in place (one patch per call — `put_analysis` patches a whole album at once; the
  snapshot is copied only if somebody still holds the old `Arc`), structural changes rebuild it
  lazily (~8 ms for 4.4k tracks; JSON 2.7 MB, ~3 ms to serialize). `generation()` changes with
  every content change (glue JSON cache). `exists(id)` / `with_track(id, f)` look at a track
  without cloning it.
- The watcher coalesces: after a scan the next one waits `max(3 s, 4 × last scan)` (≤ 60 s);
  dropping the `RootWatcher` cancels a scan in flight on its thread.
- The library emits no events; the glue emits `library:changed` / `playlists:changed`.
