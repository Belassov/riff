//! Background analysis pass: loudness (computed ReplayGain for files without RG tags) and the
//! long-term average spectrum of every file (per-album Auto-EQ) — one decode per file.
//!
//! One thread (`riff-loudness`; decoding + measuring runs in Windows background mode = low CPU
//! *and* I/O priority, database writes at normal priority — see the note above `kick_analyzer`)
//! works album by album: the playing album first, then albums of the playing
//! context, then everything else in id order. State lives in the DB (`loudness_at`,
//! `spectrum_ver`), so the pass is resumable and picks up new/changed files after every scan
//! (`kick`). Album Auto-EQ curves are recomputed from the stored spectra after the first album
//! (usually the playing one), every [`CURVES_EVERY`] albums and at the end of the pass.
//! Progress → `library:analyze` (throttled). The engine call sits behind [`measure_album`].
//!
//! A track that could not be measured is stored as «analysed, failed» (not retried until the file
//! changes) — but only when its file is there. Files that cannot be reached at that moment
//! (unplugged drive, offline share) stay pending, their album is skipped for the rest of the pass,
//! and three such albums in a row end the pass ([`unreachable_failures`], [`OFFLINE_ALBUMS`]).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use riff_core::{AnalyzePhase, AnalyzeProgress};
use riff_library::{AnalysisJob, TrackLoudness, TrackSpectrum};
use tauri::Emitter;

use crate::state::AppState;

// The library stores what the engine measures.
const _: () = assert!(riff_engine::SPECTRUM_VERSION == riff_library::autoeq::SPECTRUM_VERSION);
const _: () = assert!(riff_engine::SPECTRUM_BANDS == riff_library::autoeq::BANDS);

/// Recompute the album curves after this many albums with new spectra (and at the end).
const CURVES_EVERY: usize = 25;

#[derive(Default)]
pub struct Analyzer {
    started: AtomicBool,
    /// Set by `kick`; the worker sleeps on `cv` while false.
    pending: Mutex<bool>,
    cv: Condvar,
    pub progress: Mutex<AnalyzeProgress>,
}

/// What one album job measured.
pub struct Measured {
    /// Per job track (None = not requested or failed).
    pub loudness: Vec<Option<TrackLoudness>>,
    pub album: Option<TrackLoudness>,
    pub spectra: Vec<Option<TrackSpectrum>>,
}

/// Engine adapter: measure every track of a job (loudness and/or spectrum, as each track needs).
fn measure_album(job: &AnalysisJob) -> Measured {
    let items: Vec<riff_engine::AnalysisItem> = job
        .tracks
        .iter()
        .map(|t| riff_engine::AnalysisItem {
            path: t.path.clone(),
            start: t.cue_start.unwrap_or(0.0),
            end: t.cue_end,
            loudness: t.loudness,
            spectrum: t.spectrum,
        })
        .collect();
    let conv = |l: &riff_engine::Loudness| TrackLoudness { lufs: l.integrated_lufs, peak: l.true_peak };
    match riff_engine::analyze_album_full_with(&items, &riff_engine::AnalyzeOpts { threads: 1, background: true }) {
        Ok(a) => Measured {
            loudness: a.loudness.iter().map(|t| t.as_ref().map(conv)).collect(),
            album: a.album_loudness.as_ref().map(conv),
            spectra: a.spectra.iter().map(|s| s.map(|s| TrackSpectrum { bands_db: s.bands_db, secs: s.secs })).collect(),
        },
        Err(e) => {
            log::warn!("analysis: album {} failed: {e:#}", job.album_id);
            Measured { loudness: vec![None; job.tracks.len()], album: None, spectra: vec![None; job.tracks.len()] }
        }
    }
}

/// Which tracks of a job came back without a result *because their file cannot be reached right
/// now* (drive unplugged, network share offline, file moved a second ago). That is not a
/// measurement: the library records a failed analysis as «done — do not retry until the file
/// changes», so storing it would silently exclude the track (with an unplugged music drive: the
/// whole library) from ReplayGain and Auto-EQ for good. Such tracks are left pending instead.
/// A file that is there but cannot be decoded still counts as analysed-and-failed.
fn unreachable_failures(job: &AnalysisJob, m: &Measured, reachable: impl Fn(&std::path::Path) -> bool) -> Vec<bool> {
    job.tracks
        .iter()
        .enumerate()
        .map(|(i, t)| {
            let failed = (t.loudness && m.loudness.get(i).is_none_or(|l| l.is_none())) || (t.spectrum && m.spectra.get(i).is_none_or(|s| s.is_none()));
            failed && !reachable(&t.path)
        })
        .collect()
}

/// After this many albums in a row whose files are all unreachable the pass ends (the library is
/// offline; the next scan / start kicks a new pass).
const OFFLINE_ALBUMS: usize = 3;

/// `AnalyzeProgress` from the library's counters. `done` / `total` are the overall progress —
/// tracks that have both measurements (or need no loudness) of all in-library tracks — so the
/// number the UI shows moves with every analysed album, also while an album that only lacks
/// spectra is processed (the loudness counter alone stands still there: `loudness_done`).
pub fn progress_from(lib: &riff_library::Library, running: bool, phase: AnalyzePhase, album: Option<String>) -> AnalyzeProgress {
    let (done, total) = lib.analysis_status().unwrap_or((0, 0));
    let (loudness_done, loudness_total) = lib.loudness_status().unwrap_or((0, 0));
    let (spectra_done, spectra_total) = lib.spectrum_status().unwrap_or((0, 0));
    let curves = lib.auto_eq_curve_count().unwrap_or(0);
    AnalyzeProgress { running, done, total, current_album: album, phase, spectra_done, spectra_total, curves, loudness_done, loudness_total }
}

// Thread priority: this thread itself runs at NORMAL priority. Only the decode + measure step is
// in Windows background mode — the engine enters it for the duration of `analyze_album_full_with`
// (`AnalyzeOpts::background`) and leaves it before returning. Everything that takes a library
// lock (`put_analysis`, `recompute_auto_eq`, `track`, snapshot rebuilds) therefore runs at normal
// CPU *and* I/O priority: a background-mode thread holding the library write lock while the disk
// is busy stalls `record_play`, ♥, playlist edits and the engine's resolver (parking_lot has no
// priority inheritance; riff-library also leaves background mode around its own writes).
// Results are written once per album in one transaction (`put_analysis`), never per track.

impl AppState {
    /// Start (or wake) the analysis pass.
    pub fn kick_analyzer(self: &Arc<Self>) {
        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        let a = &self.analyzer;
        *a.pending.lock() = true;
        a.cv.notify_one();
        if a.started.swap(true, Ordering::SeqCst) {
            return;
        }
        let weak = Arc::downgrade(self);
        let spawned = std::thread::Builder::new().name("riff-loudness".into()).spawn(move || {
            // If this thread ever ends, the next `kick` must be able to start a new one.
            let _restartable = {
                let weak = weak.clone();
                crate::recover::OnDrop(move || {
                    if let Some(me) = weak.upgrade() {
                        me.analyzer.started.store(false, Ordering::SeqCst);
                    }
                })
            };
            loop {
                // wait for a kick; re-check every 30 s whether the app is gone
                loop {
                    let Some(me) = weak.upgrade() else { return };
                    if me.shutting_down.load(Ordering::SeqCst) {
                        return;
                    }
                    let mut p = me.analyzer.pending.lock();
                    if !*p {
                        me.analyzer.cv.wait_for(&mut p, Duration::from_secs(30));
                    }
                    if *p {
                        *p = false;
                        break;
                    }
                }
                let Some(me) = weak.upgrade() else { return };
                // A panic in one pass (decoder, a parser) must not leave «анализ идёт…» on screen
                // forever or end analysis for the session: report idle and wait for the next kick.
                if crate::recover::contain("analysis pass", || me.run_analysis_pass()).is_none() {
                    let mut last = Instant::now() - Duration::from_secs(1);
                    me.set_status(false, AnalyzePhase::Idle, None);
                    me.emit_analyze(true, &mut last);
                }
            }
        });
        if let Err(e) = spawned {
            log::warn!("loudness thread: {e}");
            a.started.store(false, Ordering::SeqCst);
        }
    }

    /// App exit: wake the worker so it sees `shutting_down` (an album being measured is abandoned
    /// with the process; its results were not written yet, so nothing is half-stored).
    pub fn stop_analyzer(&self) {
        self.analyzer.cv.notify_all();
    }

    /// Next album to analyse: playing album, then albums of the playing context, then the rest.
    /// `skip` = albums this pass has given up on (files unreachable).
    fn next_analysis_job(&self, skip: &std::collections::HashSet<riff_core::AlbumId>) -> Option<AnalysisJob> {
        let (cur, ctx) = {
            let s = self.last.lock();
            (s.track_id, s.context.as_ref().map(|c| c.track_ids.iter().take(500).copied().collect::<Vec<_>>()).unwrap_or_default())
        };
        let mut seen = std::collections::HashSet::new();
        for id in cur.into_iter().chain(ctx) {
            if id < 0 {
                continue; // not a library track (e.g. Spotify)
            }
            if let Ok(Some(album)) = self.lib.album_of(id) {
                if !skip.contains(&album) && seen.insert(album) {
                    if let Ok(Some(job)) = self.lib.analysis_job(album) {
                        return Some(job);
                    }
                }
            }
        }
        let albums = self.lib.analysis_pending_albums().ok()?;
        albums.into_iter().filter(|a| !skip.contains(a)).find_map(|a| self.lib.analysis_job(a).ok().flatten())
    }

    fn emit_analyze(&self, force: bool, last: &mut Instant) {
        if !force && last.elapsed() < Duration::from_millis(300) {
            return;
        }
        *last = Instant::now();
        let p = self.analyzer.progress.lock().clone();
        let _ = self.app.emit("library:analyze", &p);
    }

    /// Fresh counters from the DB (+ running state / phase / album).
    pub fn analyze_status(&self, running: bool, phase: AnalyzePhase, album: Option<String>) -> AnalyzeProgress {
        progress_from(&self.lib, running, phase, album)
    }

    fn set_status(&self, running: bool, phase: AnalyzePhase, album: Option<String>) {
        let p = self.analyze_status(running, phase, album);
        *self.analyzer.progress.lock() = p;
    }

    /// Rebuild every album's Auto-EQ curve from the stored spectra (a few ms for 300 albums).
    pub fn recompute_curves(&self) {
        let t = Instant::now();
        match self.lib.recompute_auto_eq() {
            Ok(n) => {
                log::info!("auto-eq: {n} album curves in {} ms", t.elapsed().as_millis());
                self.player.refresh_current_source(); // the playing album's new curve applies at once
            }
            Err(e) => log::warn!("auto-eq: recompute failed: {e:#}"),
        }
    }

    fn run_analysis_pass(self: &Arc<Self>) {
        let t0 = Instant::now();
        let mut last = Instant::now() - Duration::from_secs(1);
        let (mut albums, mut spectra_albums, mut since_curves) = (0usize, 0usize, 0usize);
        // albums with unreachable files (tried once per pass) / how many in a row were all gone
        let mut skipped: std::collections::HashSet<riff_core::AlbumId> = std::collections::HashSet::new();
        let mut offline_run = 0usize;
        // stay out of the way of startup (first paint, initial scan, cover thumbnails)
        let since = crate::logging::since_start_ms() as u64;
        if since < 15_000 {
            std::thread::sleep(Duration::from_millis(15_000 - since));
        }
        // spectra without curves yet (interrupted pass) or curves from an older algorithm version
        if self.lib.auto_eq_curves_stale().unwrap_or(false) {
            self.recompute_curves();
        }
        loop {
            // a scan competes for the same disk: let it finish first
            while self.scanning.load(Ordering::SeqCst) && !self.shutting_down.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(500));
            }
            if self.shutting_down.load(Ordering::SeqCst) {
                return; // app exit: no further album, no curve pass (the pass is resumable)
            }
            crate::recover::fault_point("analysis");
            let Some(job) = self.next_analysis_job(&skipped) else { break };
            let name = self.lib.track(job.tracks[0].id).ok().flatten().map(|t| {
                let who = if t.album_artist.is_empty() { t.artist } else { t.album_artist };
                if who.is_empty() { t.album } else { format!("{who} — {}", t.album) }
            });
            self.set_status(true, AnalyzePhase::Tracks, name.clone());
            self.emit_analyze(albums == 0, &mut last);
            let m = measure_album(&job);
            // files that are not there right now stay pending (see `unreachable_failures`)
            let gone = unreachable_failures(&job, &m, |p| p.is_file());
            let n_gone = gone.iter().filter(|g| **g).count();
            if n_gone > 0 {
                skipped.insert(job.album_id);
                offline_run = if n_gone == job.tracks.len() { offline_run + 1 } else { 0 };
                log::warn!("analysis: {n_gone} of {} files of album {} are not reachable right now — left for a later pass", job.tracks.len(), job.album_id);
            } else {
                offline_run = 0;
            }
            let kept = |i: usize| !gone.get(i).copied().unwrap_or(false);
            let loud: Vec<_> =
                job.tracks.iter().zip(&m.loudness).enumerate().filter(|(i, (t, _))| t.loudness && kept(*i)).map(|(_, (t, l))| (t.id, *l)).collect();
            let spec: Vec<_> =
                job.tracks.iter().zip(&m.spectra).enumerate().filter(|(i, (t, _))| t.spectrum && kept(*i)).map(|(_, (t, s))| (t.id, *s)).collect();
            if !loud.is_empty() || !spec.is_empty() {
                // one transaction per album: loudness + spectra together
                match self.lib.put_analysis(job.album_id, &loud, m.album, &spec) {
                    Ok(changed) if !changed.is_empty() => {
                        // a gain measured for the playing track applies now, not from the next track on
                        self.player.refresh_current_source();
                        // … and the UI's copy of these tracks gets the new gains (one small patch per
                        // album): without it «Данные ReplayGain есть у N из M» and the track details
                        // showed the state from before the pass until the next restart
                        self.emit_patch(&changed);
                    }
                    Ok(_) => {}
                    Err(e) => {
                        log::warn!("analysis: store album {}: {e:#}", job.album_id);
                        break; // DB trouble: stop this pass instead of spinning on the same album
                    }
                }
            }
            if !spec.is_empty() {
                spectra_albums += 1;
                since_curves += 1;
                // the first album is usually the playing one: give it a curve right away
                if spectra_albums == 1 || since_curves >= CURVES_EVERY {
                    self.set_status(true, AnalyzePhase::Curves, name);
                    self.emit_analyze(true, &mut last);
                    self.recompute_curves();
                    since_curves = 0;
                }
            }
            albums += 1;
            if offline_run >= OFFLINE_ALBUMS {
                log::warn!("analysis: the music files are not reachable (drive unplugged / share offline?) — pass stopped, nothing was marked as failed");
                break;
            }
        }
        if since_curves > 0 {
            self.set_status(true, AnalyzePhase::Curves, None);
            self.emit_analyze(true, &mut last);
            self.recompute_curves();
        }
        self.set_status(false, AnalyzePhase::Idle, None);
        self.emit_analyze(true, &mut last);
        if albums > 0 {
            log::info!("analysis: {albums} albums ({spectra_albums} with new spectra) in {} s", t0.elapsed().as_secs());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use riff_library::AnalysisTrack;

    /// 16-bit stereo PCM WAV, 1 kHz sine at amplitude `amp`.
    fn write_wav(path: &std::path::Path, secs: f64, amp: f32) {
        let rate = 48000u32;
        let n = (rate as f64 * secs) as usize;
        let mut data = Vec::with_capacity(n * 4);
        for i in 0..n {
            let v = ((2.0 * std::f32::consts::PI * 1000.0 * i as f32 / rate as f32).sin() * amp * 32767.0) as i16;
            data.extend_from_slice(&v.to_le_bytes());
            data.extend_from_slice(&v.to_le_bytes());
        }
        let mut b = Vec::new();
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
        b.extend_from_slice(b"WAVEfmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&2u16.to_le_bytes());
        b.extend_from_slice(&rate.to_le_bytes());
        b.extend_from_slice(&(rate * 4).to_le_bytes());
        b.extend_from_slice(&4u16.to_le_bytes());
        b.extend_from_slice(&16u16.to_le_bytes());
        b.extend_from_slice(b"data");
        b.extend_from_slice(&(data.len() as u32).to_le_bytes());
        b.extend_from_slice(&data);
        std::fs::write(path, b).unwrap();
    }

    #[test]
    fn adapter_measures_tracks_and_album() {
        let dir = std::env::temp_dir().join(format!("riff-analyze-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (a, b) = (dir.join("a.wav"), dir.join("b.wav"));
        write_wav(&a, 3.0, 0.5);
        write_wav(&b, 3.0, 0.125);
        let t = |id, p: &std::path::Path, loudness, spectrum| AnalysisTrack {
            id,
            path: p.to_path_buf(),
            cue_start: None,
            cue_end: None,
            duration: 3.0,
            loudness,
            spectrum,
        };
        let missing = dir.join("nope.wav");
        let job = AnalysisJob { album_id: 1, tracks: vec![t(1, &a, true, true), t(2, &b, true, false), t(3, &missing, true, true)] };
        let m = measure_album(&job);
        let la = m.loudness[0].unwrap().lufs;
        let lb = m.loudness[1].unwrap().lufs;
        assert!((la + 6.0).abs() < 0.5, "{la}");
        assert!((lb - la + 12.04).abs() < 0.5, "{lb}");
        assert!(m.loudness[2].is_none(), "undecodable track → None, others still measured");
        let al = m.album.unwrap().lufs;
        assert!(al < la && al > lb, "{al}");
        // spectrum only where asked: the 1 kHz sine sits in band 17 at ≈ −9 dBFS
        let s = m.spectra[0].unwrap();
        assert!((s.bands_db[17] + 9.0).abs() < 1.0, "{:?}", s.bands_db);
        assert!(m.spectra[1].is_none() && m.spectra[2].is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An unplugged drive must not turn the library into "analysed, failed, never retry": only a
    /// file that is there and cannot be decoded is a failed analysis.
    #[test]
    fn a_file_that_is_not_there_right_now_is_not_a_failed_analysis() {
        let dir = std::env::temp_dir().join(format!("riff-analyze-offline-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (good, garbage, gone) = (dir.join("good.wav"), dir.join("garbage.flac"), dir.join("unplugged").join("x.flac"));
        write_wav(&good, 2.0, 0.5);
        std::fs::write(&garbage, vec![0x5Au8; 4096]).unwrap();
        let t = |id, p: &std::path::Path, loudness, spectrum| AnalysisTrack { id, path: p.to_path_buf(), cue_start: None, cue_end: None, duration: 2.0, loudness, spectrum };
        let job = AnalysisJob { album_id: 7, tracks: vec![t(1, &good, true, true), t(2, &garbage, true, true), t(3, &gone, true, false), t(4, &gone, false, true)] };
        let m = measure_album(&job);
        assert!(m.loudness[0].is_some() && m.spectra[0].is_some());
        assert!(m.loudness[1].is_none() && m.loudness[2].is_none() && m.spectra[3].is_none());
        assert_eq!(unreachable_failures(&job, &m, |p| p.is_file()), [false, false, true, true], "good · undecodable (stored as failed) · gone · gone");
        // the whole drive away: everything stays pending, whatever the engine reported
        assert_eq!(unreachable_failures(&job, &m, |_| false), [false, true, true, true], "a measured track is never dropped");
        // a result vector that is too short (the engine failed as a whole) counts as failed
        let none = Measured { loudness: vec![], album: None, spectra: vec![] };
        assert_eq!(unreachable_failures(&job, &none, |p| p.is_file()), [false, false, true, true]);
        assert_eq!(unreachable_failures(&job, &none, |_| false), [true, true, true, true]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Throughput on real files: `RIFF_LOUDNESS_PROBE=<album dir> cargo test -p riff probe -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn probe_real_album() {
        let Some(dir) = std::env::var_os("RIFF_LOUDNESS_PROBE") else { return };
        let mut files: Vec<_> = std::fs::read_dir(dir).unwrap().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|e| e == "flac")).collect();
        files.sort();
        let tracks: Vec<_> = files
            .iter()
            .enumerate()
            .map(|(i, p)| AnalysisTrack { id: i as i64, path: p.clone(), cue_start: None, cue_end: None, duration: 0.0, loudness: true, spectrum: true })
            .collect();
        let n = tracks.len();
        let t0 = Instant::now();
        let m = measure_album(&AnalysisJob { album_id: 0, tracks });
        println!("{n} tracks in {:.1} s, album {:?}", t0.elapsed().as_secs_f64(), m.album);
        for (p, l) in files.iter().zip(m.loudness) {
            println!("  {:?} {:?}", p.file_name().unwrap(), l);
        }
    }
}
