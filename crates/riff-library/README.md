# riff-library

Music library backend for Riff: scanner, tags, CUE sheets, SQLite store, albums, playlists,
cover thumbnails, play stats, waveform cache, F2K import, filesystem watcher.
Pure Rust, no UI; the Tauri glue (`src-tauri`) wraps `Library` methods 1:1 into commands.

```
src/
  lib.rs        Library facade (public API, locking, snapshot cache)
  db.rs         connection setup (WAL) + migrations (PRAGMA user_version)
  scan.rs       walk → plan cues → diff → parallel tag read → TrackRows
  store.rs      row upserts/deletes, album rebuild, snapshot loading
  tags.rs       lofty wrapper + DSF/DFF parsers, raw tags, embedded/APE pictures
  mp4box.rs     tiny MP4 box walker: codec fourcc (ALAC/AAC/FLAC-in-MP4) + fragmented-MP4 duration
  cue.rs        CUE decoding (UTF-8/UTF-16/CP1251/CP1252/Shift_JIS/EUC-JP), parsing, image resolution
  albums.rs     album grouping (pure)
  covers.rs     art source selection, F2K custom covers index, thumbnails + disk cache
  loudness.rs   computed ReplayGain (fallback for files without RG tags): jobs, album gain, storage
  autoeq.rs     per-album Auto-EQ: genre clusters, reference LTAS, tonal-balance curve fit, analysis jobs, overrides
  playlists.rs  playlist CRUD, auto playlists, M3U parse/format, auto-rule evaluation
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
| `album_eq` | `album_id` | computed Auto-EQ: `cluster`, album LTAS, `curve` (JSON, 100 %), `explain` (JSON: reference, deviation, reasons). Rebuilt by `recompute_auto_eq`. |
| `eq_overrides` | (`kind`, `id`) | user Auto-EQ override per album/track (JSON `AutoEqOverride`). |
| `waveforms` | `track_id` | `peaks` = little-endian f32 blob. Dropped when the file changes. |
| `settings` | `key` | `roots` (JSON array), `custom_covers` ("0" = off, default on), `f2k_imported`, `auto_playlists_created`, any app key. |

Migrations: append SQL to `db::MIGRATIONS` (never edit shipped entries).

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
5. **Write** in one transaction: re-link moved/renamed files (a new path whose single row has the
   same extension + byte size and a duration within 1 s of a vanished row takes that row over →
   id, play count, ♥ and playlist membership survive; ambiguous matches are skipped), upsert rows, delete stale rows of re-read paths, handle vanished
   files (rows referenced by a playlist or with play_count/loved → `missing = 1`, otherwise
   deleted), rows outside the current roots → `in_library = 0` or deleted.
6. **Albums** rebuilt (diff-written) → snapshot cache invalidated. `ScanReport::changed()` is false
   when nothing visible changed (the glue then sends no event). `prune_cover_cache()` removes
   thumbnails of cover keys that no longer exist.

Reads never block on a scan: tag reading holds no DB lock and reads use a second connection.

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

## Albums

Grouped by (normalized album title, group dir) where group dir = the track's folder, or its parent
for disc folders (`CD1`, `Disc 2`, `2014 - X CD 1`). Disc suffixes in titles are ignored for the
key. Album artist = most common ALBUMARTIST, else most common ARTIST when ≥ 50 %, else
"Various Artists". Year = min. Tracks ordered by disc, track, title. Missing tracks and
out-of-library tracks are not listed in `snapshot().albums`.
Merge pass inside one group dir: `Title (Deluxe Edition)` next to `Title` → one album; untagged
strays (no artist tags, album = folder-name fallback) join the only tagged album of the folder
(or parent folder) when it is bigger. The bigger group keeps its key → album ids stay stable.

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

## Computed loudness (ReplayGain fallback)

Most files have no REPLAYGAIN_* tags. The glue's low-priority analyzer asks for album jobs
(`loudness_pending_albums` / `loudness_job`), measures them with `riff_engine::analyze_album`
(EBU R128, true peak) and stores them via `put_loudness` (track gain = −18 − LUFS; album gain from
the engine's album measurement when the whole album was measured, otherwise the duration-weighted
energy mean of all known track values incl. tagged ones). Snapshot / `resolve_source` use
`COALESCE(tag, computed)` per field — tags always win. Files are never written.

## Auto-EQ (per-album tonal balance)

The same background pass also measures each file's long-term average spectrum (riff-engine
`analysis.rs`, one decode for loudness + spectrum; jobs: `analysis_pending_albums` / `analysis_job`,
storage `put_spectra`). `recompute_auto_eq` builds the album spectra, the reference (per-band median
of the library, per genre cluster with ≥ 8 albums) and a gentle correction curve per album
(dead zone 1 dB, ±4 dB cap, < 40 Hz / > 16 kHz and lossy low-pass ignored, preamp = −peak). See the
module doc of `autoeq.rs`. `auto_eq_for(track, album)` is the resolver lookup (track override →
album override → computed curve).

## Playlists

Auto playlists (created once): `all` «Все треки» (all), `hires` «Hi-Res 24/96» (hires),
`recent` «Недавно добавленные» (recent), `most` «Часто играю» (most-played), `loved` «Любимые» (loved).
Their contents are computed by the UI from `rule`; `export_playlist` evaluates the same rules in Rust.
Normal playlist ids: 8-char base36. M3U import (UTF-8 ± BOM, UTF-16 LE/BE BOM, else CP1251):
absolute/relative/`file:///` paths, `#EXTINF`,
`#PLAYLIST:`; unknown existing files are indexed on the fly. M3U8 export writes `#RIFF-CUE:<n>`
before CUE virtual tracks so re-import restores the exact track.

## Decisions

- `import_paths` (Explorer drops): files outside the roots are indexed with `in_library = false`
  — present in `snapshot().tracks` (playable, usable in playlists/queue) but not in albums or the
  "all" playlist. They are kept while they exist on disk or are referenced/have stats.
- `added_at` = file creation time (≈ when the file was put into the library folder), capped at now,
  so «Недавно добавленные» is meaningful right after the first scan.
- `snapshot()` returns `Arc<LibrarySnapshot>`; `set_loved`/`record_play`/`put_loudness` patch the
  cached snapshot in place, structural changes rebuild it lazily (~8 ms for 4.4k tracks; JSON
  2.7 MB, ~3 ms to serialize). `generation()` changes with every content change (glue JSON cache).
- The library emits no events; the glue emits `library:changed` / `playlists:changed`.
