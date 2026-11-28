//! Background loudness analysis → computed ReplayGain for files without RG tags.
//!
//! One low-priority thread (`riff-loudness`, Windows background mode = low CPU *and* I/O
//! priority) works album by album: the playing album first, then albums of the playing
//! context, then everything else in id order. State lives in the DB (`loudness_at`), so the
//! pass is resumable and picks up new/changed files after every scan (`kick`).
//! Progress → `library:analyze` (throttled). The engine call sits behind [`measure_album`].

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use riff_core::AnalyzeProgress;
use riff_library::{LoudnessJob, TrackLoudness};
use tauri::Emitter;

use crate::state::AppState;

#[derive(Default)]
pub struct Analyzer {
    started: AtomicBool,
    /// Set by `kick`; the worker sleeps on `cv` while false.
    pending: Mutex<bool>,
    cv: Condvar,
    pub progress: Mutex<AnalyzeProgress>,
}

/// Engine adapter: measure every track of a job (+ the album over all of them).
fn measure_album(job: &LoudnessJob) -> (Vec<Option<TrackLoudness>>, Option<TrackLoudness>) {
    let items: Vec<riff_engine::LoudnessItem> = job
        .tracks
        .iter()
        .map(|t| riff_engine::LoudnessItem { path: t.path.clone(), start: t.cue_start.unwrap_or(0.0), end: t.cue_end })
        .collect();
    let conv = |l: &riff_engine::Loudness| TrackLoudness { lufs: l.integrated_lufs, peak: l.true_peak };
    match riff_engine::analyze_album_with(&items, &riff_engine::AnalyzeOpts { threads: 1, background: true }) {
        Ok(a) => (a.tracks.iter().map(|t| t.as_ref().map(conv)).collect(), Some(conv(&a.album))),
        Err(e) => {
            log::warn!("loudness: album {} failed: {e:#}", job.album_id);
            (vec![None; job.tracks.len()], None)
        }
    }
}

#[cfg(windows)]
fn lower_thread_priority() {
    use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_MODE_BACKGROUND_BEGIN};
    // Background mode: lowest CPU scheduling + very low I/O and memory priority for this thread.
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_BEGIN);
    }
}
#[cfg(not(windows))]
fn lower_thread_priority() {}

impl AppState {
    /// Start (or wake) the analysis pass.
    pub fn kick_analyzer(self: &Arc<Self>) {
        let a = &self.analyzer;
        *a.pending.lock() = true;
        a.cv.notify_one();
        if a.started.swap(true, Ordering::SeqCst) {
            return;
        }
        let weak = Arc::downgrade(self);
        let spawned = std::thread::Builder::new().name("riff-loudness".into()).spawn(move || {
            lower_thread_priority();
            loop {
                // wait for a kick; re-check every 30 s whether the app is gone
                loop {
                    let Some(me) = weak.upgrade() else { return };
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
                me.run_analysis_pass();
            }
        });
        if let Err(e) = spawned {
            log::warn!("loudness thread: {e}");
            a.started.store(false, Ordering::SeqCst);
        }
    }

    /// Next album to analyse: playing album, then albums of the playing context, then the rest.
    fn next_loudness_job(&self) -> Option<LoudnessJob> {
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
                if seen.insert(album) {
                    if let Ok(Some(job)) = self.lib.loudness_job(album) {
                        return Some(job);
                    }
                }
            }
        }
        let albums = self.lib.loudness_pending_albums().ok()?;
        albums.into_iter().find_map(|a| self.lib.loudness_job(a).ok().flatten())
    }

    fn emit_analyze(&self, force: bool, last: &mut Instant) {
        if !force && last.elapsed() < Duration::from_millis(300) {
            return;
        }
        *last = Instant::now();
        let p = self.analyzer.progress.lock().clone();
        let _ = self.app.emit("library:analyze", &p);
    }

    fn set_status(&self, running: bool, album: Option<String>) {
        let (done, total) = self.lib.loudness_status().unwrap_or((0, 0));
        *self.analyzer.progress.lock() = AnalyzeProgress { running, done, total, current_album: album };
    }

    fn run_analysis_pass(self: &Arc<Self>) {
        let t0 = Instant::now();
        let mut last = Instant::now() - Duration::from_secs(1);
        let mut albums = 0usize;
        // stay out of the way of startup (first paint, initial scan, cover thumbnails)
        let since = crate::logging::since_start_ms() as u64;
        if since < 15_000 {
            std::thread::sleep(Duration::from_millis(15_000 - since));
        }
        loop {
            // a scan competes for the same disk: let it finish first
            while self.scanning.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(500));
            }
            let Some(job) = self.next_loudness_job() else { break };
            let name = self.lib.track(job.tracks[0].id).ok().flatten().map(|t| {
                let who = if t.album_artist.is_empty() { t.artist } else { t.album_artist };
                if who.is_empty() { t.album } else { format!("{who} — {}", t.album) }
            });
            self.set_status(true, name);
            self.emit_analyze(albums == 0, &mut last);
            let (tracks, album) = measure_album(&job);
            let results: Vec<_> = job.tracks.iter().zip(tracks).map(|(t, l)| (t.id, l)).collect();
            if let Err(e) = self.lib.put_loudness(job.album_id, &results, album) {
                log::warn!("loudness: store album {}: {e:#}", job.album_id);
                break; // DB trouble: stop this pass instead of spinning on the same album
            }
            albums += 1;
        }
        self.set_status(false, None);
        self.emit_analyze(true, &mut last);
        if albums > 0 {
            log::info!("loudness: {albums} albums analysed in {} s", t0.elapsed().as_secs());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use riff_library::LoudnessTrack;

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
        let t = |id, p: &std::path::Path| LoudnessTrack { id, path: p.to_path_buf(), cue_start: None, cue_end: None, duration: 3.0 };
        let missing = dir.join("nope.wav");
        let job = LoudnessJob { album_id: 1, tracks: vec![t(1, &a), t(2, &b), t(3, &missing)] };
        let (tracks, album) = measure_album(&job);
        let la = tracks[0].unwrap().lufs;
        let lb = tracks[1].unwrap().lufs;
        assert!((la + 6.0).abs() < 0.5, "{la}");
        assert!((lb - la + 12.04).abs() < 0.5, "{lb}");
        assert!(tracks[2].is_none(), "undecodable track → None, others still measured");
        let al = album.unwrap().lufs;
        assert!(al < la && al > lb, "{al}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Throughput on real files: `RIFF_LOUDNESS_PROBE=<album dir> cargo test -p riff probe -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn probe_real_album() {
        let Some(dir) = std::env::var_os("RIFF_LOUDNESS_PROBE") else { return };
        let mut files: Vec<_> = std::fs::read_dir(dir).unwrap().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|e| e == "flac")).collect();
        files.sort();
        let tracks: Vec<_> = files.iter().enumerate().map(|(i, p)| LoudnessTrack { id: i as i64, path: p.clone(), cue_start: None, cue_end: None, duration: 0.0 }).collect();
        let n = tracks.len();
        let t0 = Instant::now();
        let (r, album) = measure_album(&LoudnessJob { album_id: 0, tracks });
        println!("{n} tracks in {:.1} s, album {:?}", t0.elapsed().as_secs_f64(), album);
        for (p, l) in files.iter().zip(r) {
            println!("  {:?} {:?}", p.file_name().unwrap(), l);
        }
    }
}
