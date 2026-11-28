//! Computed loudness → fallback ReplayGain for files without REPLAYGAIN_* tags.
//!
//! Files are never written (the music folder is read-only for Riff). Results live in
//! `tracks.loudness_lufs / rg_calc_* / loudness_at` (migration v2); the snapshot and
//! `resolve_source` use `COALESCE(tag, computed)` per field, so tags always win.
//!
//! Work is album-sized: `loudness_job(album)` lists the album's tracks that still need analysis,
//! the caller (Tauri glue, low-priority thread) measures them (EBU R128 integrated loudness and
//! true peak, via riff-engine) and hands the results to `put_loudness`, which stores the track
//! values and the album gain: the engine's album measurement when the job covered the whole
//! album, else the duration-weighted energy mean of all known track values (tagged tracks
//! contribute `-18 - REPLAYGAIN_TRACK_GAIN`).
//!
//! Pending = `loudness_at IS NULL`; a changed file resets it (see `store::upsert_tracks`), so
//! new/changed files are picked up incrementally and an interrupted pass resumes where it stopped.

use crate::Library;
use anyhow::Result;
use riff_core::{AlbumId, TrackId};
use rusqlite::{params, OptionalExtension};
use std::path::PathBuf;

/// ReplayGain 2.0 reference loudness.
pub const REF_LUFS: f64 = -18.0;

/// Tracks worth analysing: present and missing at least one of the two gain tags.
const NEEDS: &str = "missing=0 AND (rg_track_gain IS NULL OR rg_album_gain IS NULL)";

#[derive(Debug, Clone, PartialEq)]
pub struct LoudnessTrack {
    pub id: TrackId,
    pub path: PathBuf,
    pub cue_start: Option<f64>,
    pub cue_end: Option<f64>,
    pub duration: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct LoudnessJob {
    pub album_id: AlbumId,
    /// Tracks of the album to analyse (already analysed ones are left out).
    pub tracks: Vec<LoudnessTrack>,
}

/// One measurement. `lufs` = integrated loudness, `peak` = linear (true) sample peak.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TrackLoudness {
    pub lufs: f64,
    pub peak: f32,
}

/// Duration-weighted energy mean of track loudness values (`(lufs, seconds)`).
pub fn album_lufs(tracks: &[(f64, f64)]) -> Option<f64> {
    let (mut e, mut d) = (0.0f64, 0.0f64);
    for &(l, s) in tracks {
        if l.is_finite() && s > 0.0 {
            e += s * 10f64.powf(l / 10.0);
            d += s;
        }
    }
    (d > 0.0 && e > 0.0).then(|| 10.0 * (e / d).log10())
}

fn gain_of(lufs: f64) -> f32 {
    (((REF_LUFS - lufs) * 100.0).round() / 100.0) as f32
}

impl Library {
    /// `(analysed, total)` over in-library tracks that lack ReplayGain tags.
    pub fn loudness_status(&self) -> Result<(u64, u64)> {
        let c = self.reader();
        let r = c.query_row(
            &format!("SELECT COUNT(loudness_at), COUNT(*) FROM tracks WHERE in_library=1 AND {NEEDS}"),
            [],
            |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64)),
        )?;
        Ok(r)
    }

    /// Albums (ids, ascending) that have in-library tracks waiting for analysis.
    pub fn loudness_pending_albums(&self) -> Result<Vec<AlbumId>> {
        let c = self.reader();
        let mut st = c.prepare(&format!(
            "SELECT DISTINCT album_id FROM tracks WHERE in_library=1 AND loudness_at IS NULL AND album_id>0 AND {NEEDS} ORDER BY album_id"
        ))?;
        let v = st.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        Ok(v)
    }

    /// The album's tracks that still need analysis (any library state — used for prioritising the
    /// playing album too). `None` when nothing is pending.
    pub fn loudness_job(&self, album_id: AlbumId) -> Result<Option<LoudnessJob>> {
        let c = self.reader();
        let mut st = c.prepare_cached(&format!(
            "SELECT id, path, cue_start, cue_end, duration FROM tracks
             WHERE album_id=?1 AND loudness_at IS NULL AND {NEEDS} ORDER BY disc_no, track_no, id"
        ))?;
        let tracks: Vec<LoudnessTrack> = st
            .query_map([album_id], |r| {
                Ok(LoudnessTrack {
                    id: r.get(0)?,
                    path: PathBuf::from(r.get::<_, String>(1)?),
                    cue_start: r.get(2)?,
                    cue_end: r.get(3)?,
                    duration: r.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok((!tracks.is_empty()).then_some(LoudnessJob { album_id, tracks }))
    }

    /// Album of a track (for prioritising the playing album).
    pub fn album_of(&self, id: TrackId) -> Result<Option<AlbumId>> {
        Ok(self.reader().query_row("SELECT album_id FROM tracks WHERE id=?1", [id], |r| r.get(0)).optional()?)
    }

    /// Store measurements (`None` = could not be analysed; marked done so it is not retried
    /// until the file changes), recompute the album gain, and patch the cached snapshot.
    /// `album` = album loudness measured over exactly these tracks (gated over all their blocks);
    /// it is used when `results` cover every present track of the album, otherwise the album
    /// value is the duration-weighted energy mean of all known track values.
    /// Returns the ids whose effective ReplayGain values changed.
    pub fn put_loudness(
        &self,
        album_id: AlbumId,
        results: &[(TrackId, Option<TrackLoudness>)],
        album: Option<TrackLoudness>,
    ) -> Result<Vec<TrackId>> {
        let patched = {
            let mut conn = self.writer();
            let tx = conn.transaction()?;
            let v = store_loudness(&tx, album_id, results, album)?;
            tx.commit()?;
            v
        };
        Ok(self.apply_gains(patched))
    }

    /// Everything the analysis pass measured for one album — loudness, album gain and spectra —
    /// in ONE short write transaction (instead of one per kind). All measuring happens before
    /// this call; the writer lock is held only for the handful of UPDATEs, and never while the
    /// calling thread is in background mode (see `Library::writer`). Either slice may be empty.
    /// Returns the ids whose effective ReplayGain values changed.
    pub fn put_analysis(
        &self,
        album_id: AlbumId,
        loudness: &[(TrackId, Option<TrackLoudness>)],
        album: Option<TrackLoudness>,
        spectra: &[(TrackId, Option<crate::TrackSpectrum>)],
    ) -> Result<Vec<TrackId>> {
        let patched = {
            let mut conn = self.writer();
            let tx = conn.transaction()?;
            let v = if loudness.is_empty() { Vec::new() } else { store_loudness(&tx, album_id, loudness, album)? };
            crate::autoeq::store_spectra(&tx, spectra)?;
            tx.commit()?;
            v
        };
        Ok(self.apply_gains(patched))
    }

    /// Patch the cached snapshot with the effective gains of an album; returns the changed ids.
    /// One snapshot patch for the whole album (not one per track).
    fn apply_gains(&self, rows: Vec<Gains>) -> Vec<TrackId> {
        let changed: std::collections::HashMap<TrackId, [Option<f32>; 4]> = {
            let Ok((snap, idx)) = self.cache() else { return Vec::new() };
            rows.into_iter()
                .filter(|(id, v)| {
                    idx.get(id).is_some_and(|i| {
                        let t = &snap.tracks[*i];
                        [t.rg_track_gain, t.rg_album_gain, t.rg_track_peak, t.rg_album_peak] != *v
                    })
                })
                .collect()
        };
        let mut ids: Vec<TrackId> = changed.keys().copied().collect();
        ids.sort_unstable();
        self.patch_tracks(&ids, |t| {
            if let Some([tg, ag, tp, ap]) = changed.get(&t.id) {
                t.rg_track_gain = *tg;
                t.rg_album_gain = *ag;
                t.rg_track_peak = *tp;
                t.rg_album_peak = *ap;
            }
        });
        ids
    }

    /// Forget all computed loudness (full re-analysis on the next pass).
    pub fn reset_loudness(&self) -> Result<()> {
        self.writer().execute("UPDATE tracks SET loudness_at=NULL", [])?;
        Ok(())
    }
}

/// `(track id, effective [track gain, album gain, track peak, album peak])`.
type Gains = (TrackId, [Option<f32>; 4]);

/// The database part of `put_loudness` (inside the caller's transaction): store the track
/// values, recompute the album gain, return the effective gains of every track of the album.
fn store_loudness(
    tx: &rusqlite::Connection,
    album_id: AlbumId,
    results: &[(TrackId, Option<TrackLoudness>)],
    album: Option<TrackLoudness>,
) -> Result<Vec<Gains>> {
    let now = crate::util::now_ms();
    {
        let mut st = tx.prepare_cached(
            "UPDATE tracks SET loudness_lufs=?2, rg_calc_track_gain=?3, rg_calc_track_peak=?4, loudness_at=?5 WHERE id=?1",
        )?;
        for (id, r) in results {
            let r = r.filter(|r| r.lufs.is_finite() && r.lufs > -70.0);
            st.execute(params![id, r.map(|r| r.lufs), r.map(|r| gain_of(r.lufs)), r.map(|r| r.peak), now])?;
        }
    }
    // album gain over every present track of the album
    type Row = (TrackId, f64, Option<f64>, Option<f32>, Option<f32>);
    let rows: Vec<Row> = {
        let mut st = tx.prepare_cached(
            "SELECT id, duration, loudness_lufs, rg_track_gain, COALESCE(rg_track_peak, rg_calc_track_peak)
             FROM tracks WHERE album_id=?1 AND missing=0",
        )?;
        let v = st
            .query_map([album_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?
            .collect::<rusqlite::Result<_>>()?;
        v
    };
    let known: Vec<(f64, f64)> =
        rows.iter().filter_map(|(_, d, l, tag, _)| l.or(tag.map(|g| REF_LUFS - g as f64)).map(|l| (l, *d))).collect();
    let measured_ok: std::collections::HashSet<TrackId> = results.iter().filter(|(_, x)| x.is_some()).map(|(id, _)| *id).collect();
    let complete = rows.iter().all(|r| measured_ok.contains(&r.0));
    let measured = album.filter(|a| complete && a.lufs.is_finite() && a.lufs > -70.0).map(|a| a.lufs);
    let album = measured.or_else(|| album_lufs(&known));
    let peak = rows.iter().filter_map(|r| r.4).fold(None, |m: Option<f32>, p| Some(m.map_or(p, |m| m.max(p))));
    tx.execute(
        "UPDATE tracks SET rg_calc_album_gain=?2, rg_calc_album_peak=?3 WHERE album_id=?1",
        params![album_id, album.map(gain_of), album.and(peak)],
    )?;
    let mut st = tx.prepare_cached(
        "SELECT id, COALESCE(rg_track_gain, rg_calc_track_gain), COALESCE(rg_album_gain, rg_calc_album_gain),
                COALESCE(rg_track_peak, rg_calc_track_peak), COALESCE(rg_album_peak, rg_calc_album_peak)
         FROM tracks WHERE album_id=?1",
    )?;
    let v = st
        .query_map([album_id], |r| Ok((r.get(0)?, [r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?])))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn album_mean() {
        assert!((album_lufs(&[(-10.0, 100.0), (-10.0, 50.0)]).unwrap() + 10.0).abs() < 1e-9);
        // energy mean is dominated by the louder track
        let a = album_lufs(&[(-6.0, 100.0), (-16.0, 100.0)]).unwrap();
        assert!(a > -9.0 && a < -8.0, "{a}");
        assert_eq!(album_lufs(&[]), None);
        assert_eq!(gain_of(-9.0), -9.0);
        assert_eq!(gain_of(-23.456), 5.46);
    }
}
