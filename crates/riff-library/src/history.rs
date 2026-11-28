//! Listening history (`plays` table, migration v4) and the aggregates behind the stats page.
//!
//! - A row is written by the glue (`src-tauri/src/history.rs`) when a play ends and passed the
//!   scrobble rule ([`counts_as_play`]): ≥ 50 % of the track or ≥ 4 minutes really listened
//!   (pauses and seeks excluded). `tracks.play_count` is separate: it still counts every start.
//! - [`stats`] = everything the stats page shows for one [`StatsRange`]: one index-only range scan
//!   of the window (`plays_started` is covering), a first-play-per-track group-by (`plays_track`)
//!   and a per-day skip scan, joined with the in-memory snapshot (titles, covers, formats).
//!   ≈ 10–25 ms for 30 000 plays; the `Library` caches the result per range (`history_stats`).
//! - Weekday / hour / streak use the machine's local time: SQLite `'localtime'` gives the UTC
//!   offset once per UTC day with plays (`utc_days`), the binning is integer arithmetic.
//! - A deleted track's rows are kept with `track_id = 0` (`store::delete_tracks`): their time
//!   still counts in totals, the heat strip and the streak, but not in the top lists.

use anyhow::Result;
use riff_core::{AlbumId, HistoryStats, LibrarySnapshot, StatsCodec, StatsEntry, StatsRange, Track, TrackId};
use rusqlite::{params, Connection};
use std::collections::HashMap;

pub const DAY_MS: i64 = 86_400_000;
/// Rows per top list.
const TOP_N: usize = 10;
const NEW_ALBUMS_N: usize = 8;

/// Scrobble rule: half of the track or four minutes, whichever comes first. Unknown duration
/// (0) → four minutes.
pub fn counts_as_play(listened: f64, duration: f64) -> bool {
    if !listened.is_finite() || listened <= 0.0 {
        return false;
    }
    listened >= 240.0 || (duration > 0.0 && listened >= duration * 0.5)
}

pub fn range_start(range: StatsRange, now: i64) -> Option<i64> {
    match range {
        StatsRange::Week => Some(now - 7 * DAY_MS),
        StatsRange::Month => Some(now - 30 * DAY_MS),
        StatsRange::Year => Some(now - 365 * DAY_MS),
        StatsRange::All => None,
    }
}

pub fn add_play(conn: &Connection, track_id: TrackId, started_at: i64, seconds: f64, completed: bool) -> Result<()> {
    conn.execute(
        "INSERT INTO plays(track_id, started_at, seconds_listened, completed) VALUES(?1,?2,?3,?4)",
        params![track_id, started_at, seconds.max(0.0), completed],
    )?;
    Ok(())
}

/// Delete the whole history. Returns the number of rows removed.
pub fn clear(conn: &Connection) -> Result<usize> {
    Ok(conn.execute("DELETE FROM plays", [])?)
}

pub fn count(conn: &Connection) -> Result<u64> {
    Ok(conn.query_row("SELECT COUNT(*) FROM plays", [], |r| r.get::<_, i64>(0))? as u64)
}

fn is_hires(t: &Track) -> bool {
    t.codec.starts_with("DSD") || (t.bit_depth.unwrap_or(0) > 16 && t.sample_rate > 88_000)
}

fn artist_of(t: &Track) -> std::borrow::Cow<'_, str> {
    let a = t.artist.trim();
    if !a.is_empty() {
        return a.into();
    }
    let a = t.album_artist.trim();
    if a.is_empty() {
        riff_core::i18n::tr("stats.unknownArtist", "Unknown artist").into()
    } else {
        a.into()
    }
}

#[derive(Default)]
struct Agg {
    plays: u32,
    secs: f64,
}

impl Agg {
    fn add(&mut self, n: u32, s: f64) {
        self.plays += n;
        self.secs += s;
    }
}

struct ArtistAgg {
    name: String,
    agg: Agg,
    albums: HashMap<AlbumId, Agg>,
}

/// Most played first; ties → more time, then title (stable output).
fn sort_entries(v: &mut [StatsEntry]) {
    v.sort_by(|a, b| {
        b.plays.cmp(&a.plays).then(b.seconds.total_cmp(&a.seconds)).then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
    });
}

/// Current and best run of consecutive days. `days` = distinct day numbers, ascending.
pub fn streaks(days: &[i64], today: i64) -> (u32, u32) {
    let (mut best, mut run) = (0u32, 0u32);
    let mut prev: Option<i64> = None;
    for &d in days {
        run = if prev == Some(d - 1) { run + 1 } else { 1 };
        best = best.max(run);
        prev = Some(d);
    }
    // `run` now is the run ending at the last listened day
    let current = match prev {
        Some(last) if last == today || last == today - 1 => run,
        _ => 0,
    };
    (current, best)
}

/// Aggregates for the stats page. `index` = track id → position in `snap.tracks`.
pub fn stats(conn: &Connection, snap: &LibrarySnapshot, index: &HashMap<TrackId, usize>, range: StatsRange, now: i64) -> Result<HistoryStats> {
    let from = range_start(range, now);
    let lo = from.unwrap_or(i64::MIN);
    let mut out = HistoryStats { range, from, heat: vec![0.0; 7 * 24], ..Default::default() };

    let (total, first): (i64, Option<i64>) = conn.query_row("SELECT COUNT(*), MIN(started_at) FROM plays", [], |r| Ok((r.get(0)?, r.get(1)?)))?;
    out.total_plays = total as u32;
    out.first_play_at = first;
    if total == 0 {
        return Ok(out);
    }

    // ---- local time helpers ----
    // SQLite's 'localtime' per row is slow (it builds a date string per play), so the UTC offset
    // is asked once per UTC day that has plays (at noon; on a DST switch day the plays before
    // the switch may land an hour off) and weekday / hour / day numbers are integer arithmetic.
    let days = utc_days(conn)?;
    let offset: HashMap<i64, i64> = days.iter().map(|d| (d.day, d.offset)).collect();

    // ---- one pass over the window's plays (index-only range scan of `plays_started`):
    //      per-track totals + the weekday × hour grid; joined with the snapshot in memory ----
    let groups: Vec<(TrackId, u32, f64)> = {
        let mut per_track: HashMap<TrackId, Agg> = HashMap::new();
        let mut st = conn.prepare_cached("SELECT started_at, track_id, seconds_listened FROM plays INDEXED BY plays_started WHERE started_at >= ?1")?;
        let mut rows = st.query([lo])?;
        while let Some(r) = rows.next()? {
            let (at, id, secs): (i64, TrackId, f64) = (r.get(0)?, r.get(1)?, r.get(2)?);
            per_track.entry(id).or_default().add(1, secs);
            let utc = at.div_euclid(1000);
            let local = utc + offset.get(&utc.div_euclid(86_400)).copied().unwrap_or(0);
            // 1970-01-01 was a Thursday → Monday = 0
            let weekday = (local.div_euclid(86_400) + 3).rem_euclid(7);
            let hour = local.rem_euclid(86_400) / 3600;
            out.heat[(weekday * 24 + hour) as usize] += secs;
        }
        per_track.into_iter().map(|(id, a)| (id, a.plays, a.secs)).collect()
    };
    let album_by_id: HashMap<AlbumId, &riff_core::Album> = snap.albums.iter().map(|a| (a.id, a)).collect();
    let track_of = |id: TrackId| index.get(&id).map(|i| &snap.tracks[*i]);
    let album_entry = |id: AlbumId, sample: &Track, a: &Agg| match album_by_id.get(&id) {
        Some(al) => StatsEntry {
            title: al.title.clone(),
            subtitle: al.artist.clone(),
            cover_key: al.cover_key.clone(),
            plays: a.plays,
            seconds: a.secs,
            track_id: None,
            album_id: Some(id),
        },
        // album without in-library tracks (dropped files, missing): describe it by one of its tracks
        None => StatsEntry {
            title: sample.album.clone(),
            subtitle: artist_of(sample).to_string(),
            cover_key: sample.cover_key.clone(),
            plays: a.plays,
            seconds: a.secs,
            track_id: None,
            album_id: Some(id),
        },
    };

    let mut artists: HashMap<String, ArtistAgg> = HashMap::new();
    let mut albums: HashMap<AlbumId, (Agg, &Track)> = HashMap::new();
    let mut codecs: HashMap<&str, f64> = HashMap::new();
    let mut top_tracks: Vec<StatsEntry> = Vec::new();
    for &(id, n, secs) in &groups {
        out.plays += n;
        out.seconds += secs;
        let Some(t) = track_of(id) else { continue };
        out.tracks += 1;
        if is_hires(t) {
            out.hires_seconds += secs;
        } else if t.lossless {
            out.lossless_seconds += secs;
        } else {
            out.lossy_seconds += secs;
        }
        *codecs.entry(t.codec.as_str()).or_default() += secs;
        let name = artist_of(t);
        let ar = artists.entry(name.to_lowercase()).or_insert_with(|| ArtistAgg { name: name.to_string(), agg: Agg::default(), albums: HashMap::new() });
        ar.agg.add(n, secs);
        if t.album_id > 0 {
            ar.albums.entry(t.album_id).or_default().add(n, secs);
            albums.entry(t.album_id).or_insert_with(|| (Agg::default(), t)).0.add(n, secs);
        }
        top_tracks.push(StatsEntry {
            title: t.title.clone(),
            subtitle: name.to_string(),
            cover_key: t.cover_key.clone(),
            plays: n,
            seconds: secs,
            track_id: Some(id),
            album_id: (t.album_id > 0).then_some(t.album_id),
        });
    }
    out.artists = artists.len() as u32;
    out.albums = albums.len() as u32;

    sort_entries(&mut top_tracks);
    top_tracks.truncate(TOP_N);
    out.top_tracks = top_tracks;

    let mut top_albums: Vec<StatsEntry> = albums.iter().map(|(id, (a, t))| album_entry(*id, t, a)).collect();
    sort_entries(&mut top_albums);
    top_albums.truncate(TOP_N);
    out.top_albums = top_albums;

    let mut top_artists: Vec<StatsEntry> = artists
        .values()
        .map(|ar| {
            // the artist's most played album of the window: cover + where a click can go
            let best = ar.albums.iter().max_by(|a, b| a.1.plays.cmp(&b.1.plays).then(a.1.secs.total_cmp(&b.1.secs)).then(b.0.cmp(a.0))).map(|(id, _)| *id);
            let cover = best.and_then(|id| match album_by_id.get(&id) {
                Some(al) => al.cover_key.clone(),
                None => albums.get(&id).and_then(|(_, t)| t.cover_key.clone()),
            });
            StatsEntry { title: ar.name.clone(), subtitle: String::new(), cover_key: cover, plays: ar.agg.plays, seconds: ar.agg.secs, track_id: None, album_id: best }
        })
        .collect();
    sort_entries(&mut top_artists);
    top_artists.truncate(TOP_N);
    out.top_artists = top_artists;

    let mut cv: Vec<StatsCodec> = codecs.into_iter().map(|(c, s)| StatsCodec { codec: c.to_string(), seconds: s }).collect();
    cv.sort_by(|a, b| b.seconds.total_cmp(&a.seconds).then_with(|| a.codec.cmp(&b.codec)));
    out.codecs = cv;

    // ---- «новое за период»: first play ever falls inside the window ----
    if let Some(f) = from {
        let mut st = conn.prepare_cached("SELECT track_id, MIN(started_at) FROM plays WHERE track_id > 0 GROUP BY track_id")?;
        let firsts: Vec<(TrackId, i64)> = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
        let mut album_first: HashMap<AlbumId, i64> = HashMap::new();
        let mut artist_first: HashMap<String, i64> = HashMap::new();
        for (id, at) in firsts {
            let Some(t) = track_of(id) else { continue };
            if at >= f {
                out.new_tracks += 1;
            }
            if t.album_id > 0 {
                let e = album_first.entry(t.album_id).or_insert(at);
                *e = (*e).min(at);
            }
            let e = artist_first.entry(artist_of(t).to_lowercase()).or_insert(at);
            *e = (*e).min(at);
        }
        out.new_artists = artist_first.values().filter(|at| **at >= f).count() as u32;
        let mut fresh: Vec<StatsEntry> =
            album_first.iter().filter(|(_, at)| **at >= f).filter_map(|(id, _)| albums.get(id).map(|(a, t)| album_entry(*id, t, a))).collect();
        out.new_albums = fresh.len() as u32;
        sort_entries(&mut fresh);
        fresh.truncate(NEW_ALBUMS_N);
        out.new_album_list = fresh;
    }

    // ---- day streak (all time, local days) ----
    {
        // a UTC day's plays fall on at most two adjacent local days: those of its first and last play
        let mut local_days: Vec<i64> = Vec::with_capacity(days.len() * 2);
        for d in &days {
            for at in [d.first, d.last] {
                local_days.push((at.div_euclid(1000) + d.offset).div_euclid(86_400));
            }
        }
        local_days.sort_unstable();
        local_days.dedup();
        let now_s = now.div_euclid(1000);
        let today = (now_s + local_offset(conn, now_s)?).div_euclid(86_400);
        (out.streak, out.best_streak) = streaks(&local_days, today);
    }
    Ok(out)
}

/// Seconds to add to a UTC unix time to get local wall-clock time at that moment.
fn local_offset(conn: &Connection, unix_s: i64) -> Result<i64> {
    let local: Option<i64> = conn.query_row("SELECT CAST(strftime('%s', ?1, 'unixepoch', 'localtime') AS INTEGER)", [unix_s], |r| r.get(0))?;
    Ok(local.map_or(0, |l| l - unix_s))
}

struct UtcDay {
    /// Days since 1970-01-01 (UTC).
    day: i64,
    /// First / last play of that UTC day (unix ms).
    first: i64,
    last: i64,
    /// Local UTC offset at noon of that day, seconds.
    offset: i64,
}

/// Every UTC day with at least one play (all time), with the machine's UTC offset on that day.
/// A skip scan: one index seek per day (`MIN(started_at) >= next day`), not a pass over all plays.
fn utc_days(conn: &Connection) -> Result<Vec<UtcDay>> {
    let mut st = conn.prepare_cached(
        "WITH RECURSIVE d(day) AS (
             SELECT (SELECT MIN(started_at) FROM plays) / 86400000
             UNION ALL
             SELECT (SELECT MIN(started_at) FROM plays WHERE started_at >= (d.day + 1) * 86400000) / 86400000 FROM d WHERE d.day IS NOT NULL
         )
         SELECT day,
                (SELECT MIN(started_at) FROM plays WHERE started_at >= day * 86400000),
                (SELECT MAX(started_at) FROM plays WHERE started_at < (day + 1) * 86400000),
                CAST(strftime('%s', day * 86400 + 43200, 'unixepoch', 'localtime') AS INTEGER) - (day * 86400 + 43200)
         FROM d WHERE day IS NOT NULL",
    )?;
    let v = st
        .query_map([], |r| Ok(UtcDay { day: r.get(0)?, first: r.get(1)?, last: r.get(2)?, offset: r.get::<_, Option<i64>>(3)?.unwrap_or(0) }))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrobble_rule() {
        assert!(counts_as_play(100.0, 200.0)); // half
        assert!(!counts_as_play(99.0, 200.0));
        assert!(counts_as_play(240.0, 3600.0)); // four minutes of a long track
        assert!(!counts_as_play(239.0, 3600.0));
        assert!(!counts_as_play(0.0, 0.0));
        assert!(!counts_as_play(60.0, 0.0)); // unknown duration → four minutes
        assert!(counts_as_play(8.0, 15.0));
        assert!(!counts_as_play(f64::NAN, 10.0));
    }

    #[test]
    fn streak_runs() {
        assert_eq!(streaks(&[], 100), (0, 0));
        assert_eq!(streaks(&[100], 100), (1, 1));
        assert_eq!(streaks(&[98, 99, 100], 100), (3, 3));
        assert_eq!(streaks(&[98, 99], 100), (2, 2)); // yesterday still counts
        assert_eq!(streaks(&[97, 98], 100), (0, 2)); // broken
        assert_eq!(streaks(&[1, 2, 3, 4, 10, 11, 99, 100], 100), (2, 4));
    }

    #[test]
    fn ranges() {
        assert_eq!(range_start(StatsRange::All, 1000), None);
        assert_eq!(range_start(StatsRange::Week, 10 * DAY_MS), Some(3 * DAY_MS));
    }
}
