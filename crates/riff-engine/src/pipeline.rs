//! Lock-free plumbing between the controller, the decoder thread and the output thread.
//!
//! ```text
//!  controller ──DecCmd (crossbeam)──▶ decoder thread ──f32 samples (rtrb SPSC)──▶ output thread
//!      │                                  └──────Marker (rtrb SPSC)──────────────▶   (Renderer)
//!      └──────────────OutCmd (rtrb SPSC, Copy data only)───────────────────────────▶
//!  output thread ──AudioEvent (bounded crossbeam, try_send)──▶ controller
//!  output thread ──atomics (heard position)──▶ anyone (Player::state)
//! ```
//!
//! Samples in the ring are already in device format (rate + channel count), so the output thread
//! only runs DSP. *Markers* are positioned by absolute sample index (`at`) in the producer stream:
//! - `Start` — a new segment (track) begins at `at`: carries seq, its source start second, RG and
//!   the per-track correction (auto-EQ + headroom) — all switch exactly at the boundary.
//! - `Eos`   — the stream ends at `at` (nothing follows until a new epoch).
//!
//! Flushing (seek / new track) uses *epochs*: the controller bumps the epoch and sends
//! `OutCmd::Flush(epoch)` to the renderer and `DecCmd::Play{epoch,…}` to the decoder. The decoder
//! drops what it had and pushes a `Start` marker of the new epoch before any new samples. The
//! renderer discards samples up to that marker; samples it sees before the marker shows up are
//! stale by construction (the marker is committed before the samples that follow it).

use crate::dsp::{CrossfeedParams, EqParams, HpParams, TrackCorr};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering};

#[derive(Debug, Clone, Copy, PartialEq)]
#[allow(clippy::large_enum_variant)] // heap-free by design (~4.3 kB: the correction carries its response; 64 slots)
pub(crate) enum MarkerKind {
    Start { seq: u64, start_sec: f64, rg: f32, corr: TrackCorr },
    Eos { seq: u64 },
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Marker {
    /// Absolute interleaved-sample index in the producer stream.
    pub at: u64,
    pub epoch: u32,
    pub kind: MarkerKind,
}

/// Controller → renderer commands. Plain data (no heap) so the audio thread never frees memory.
#[derive(Debug, Clone, Copy)]
#[allow(clippy::large_enum_variant)] // must stay heap-free (audio thread); ~4.5 kB per slot (parameter blocks carry their response grid)
pub(crate) enum OutCmd {
    Play,
    Pause,
    Flush(u32),
    Volume(f32),
    Rg(f32),
    Eq(EqParams),
    /// Headphone correction (global).
    Hp(HpParams),
    /// Current track's auto-EQ + combined headroom (settings change / refresh when heard).
    Corr(TrackCorr),
    /// Headphone crossfeed (stereo devices; amount ramps in the chain).
    Crossfeed(CrossfeedParams),
}

/// Renderer → controller notifications (sent with `try_send` on a bounded channel).
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum AudioEvent {
    /// The first frame of segment `seq` is now audible.
    Heard { seq: u64, epoch: u32 },
    /// The last frame before `Eos` of `seq` has been played.
    Ended { seq: u64, epoch: u32 },
}

/// Shared atomics published by the renderer (heard position) and flags read by it.
///
/// The heard position is five values that belong together (epoch, seq, position, time, audible).
/// They are written under a sequence lock: `heard_ver` is odd while the renderer is writing, and
/// a reader retries until it saw the same even version before and after — so nobody can combine
/// the new track's position with the old track's seq at a boundary. The writer never waits.
pub(crate) struct Shared {
    heard_ver: AtomicU32,
    heard_epoch: AtomicU32,
    heard_seq: AtomicU64,
    /// f64 bits: seconds into the track (relative to the track start) that is audible now.
    heard_pos: AtomicU64,
    /// Unix ms when `heard_pos` was sampled.
    heard_at: AtomicI64,
    /// True while audio frames (not silence) are being played.
    audible: AtomicBool,
    pub viz_enabled: AtomicBool,
    /// Device queue length in frames (latency) — used by viz to align with what is heard.
    pub latency_frames: AtomicU32,
    /// Underrun events: the ring ran dry in the middle of a stream (not at its end, not while
    /// paused / flushing). One event per dry spell.
    pub underruns: AtomicU64,
    /// Device frames of silence written because of underruns.
    pub underrun_frames: AtomicU64,
}

impl Shared {
    pub fn new() -> Shared {
        Shared {
            heard_ver: AtomicU32::new(0),
            heard_epoch: AtomicU32::new(0),
            heard_seq: AtomicU64::new(u64::MAX),
            heard_pos: AtomicU64::new(0f64.to_bits()),
            heard_at: AtomicI64::new(0),
            audible: AtomicBool::new(false),
            viz_enabled: AtomicBool::new(false),
            latency_frames: AtomicU32::new(0),
            underruns: AtomicU64::new(0),
            underrun_frames: AtomicU64::new(0),
        }
    }

    /// Renderer only (single writer, wait-free): publish what is being heard. `pos` = None keeps
    /// the last (epoch, seq, position, time) and only updates `audible`.
    pub fn publish_heard(&self, pos: Option<(u32, u64, f64, i64)>, audible: bool) {
        self.heard_ver.fetch_add(1, Ordering::AcqRel); // odd: write in progress
        if let Some((epoch, seq, sec, at_ms)) = pos {
            self.heard_epoch.store(epoch, Ordering::Release);
            self.heard_seq.store(seq, Ordering::Release);
            self.heard_pos.store(sec.to_bits(), Ordering::Release);
            self.heard_at.store(at_ms, Ordering::Release);
        }
        self.audible.store(audible, Ordering::Release);
        self.heard_ver.fetch_add(1, Ordering::AcqRel);
    }

    /// (epoch, seq, position seconds, sampled-at unix ms, audible) — one consistent snapshot.
    pub fn heard(&self) -> (u32, u64, f64, i64, bool) {
        // A write takes a few nanoseconds, so a retry or two is the norm. If the writer was
        // descheduled in the middle of one (rare, lasts a scheduler quantum) readers — never
        // real-time threads — yield until it is back. The time bound only matters if the writer
        // thread died inside a write (then the last values are as good as any).
        let mut tries = 0u32;
        let mut since: Option<std::time::Instant> = None;
        loop {
            let v = self.heard_ver.load(Ordering::Acquire);
            if v & 1 == 0 {
                let snap = self.heard_raw();
                if self.heard_ver.load(Ordering::Acquire) == v {
                    return snap;
                }
            }
            tries += 1;
            if tries < 64 {
                std::hint::spin_loop();
            } else {
                let t0 = *since.get_or_insert_with(std::time::Instant::now);
                if t0.elapsed() > std::time::Duration::from_millis(50) {
                    return self.heard_raw();
                }
                std::thread::yield_now();
            }
        }
    }

    fn heard_raw(&self) -> (u32, u64, f64, i64, bool) {
        (
            self.heard_epoch.load(Ordering::Acquire),
            self.heard_seq.load(Ordering::Acquire),
            f64::from_bits(self.heard_pos.load(Ordering::Acquire)),
            self.heard_at.load(Ordering::Acquire),
            self.audible.load(Ordering::Acquire),
        )
    }
}

pub(crate) const MARKER_CAP: usize = 64;
/// Controller → renderer command slots (a slot is ~4.5 kB: parameter blocks carry their response).
pub(crate) const CTL_CAP: usize = 128;

/// Ring capacity in seconds of device audio. One second is plenty for 44.1 / 48 kHz devices; at
/// high rates (the K11's shared mix format is 192 kHz, DSD plays at 176.4 kHz) every second of
/// audio is 4× the decode + resample work, so a stall of the producer (disk hiccup, an antivirus
/// scan, a library scan on all cores) eats the buffer four times faster in CPU terms — those get
/// two seconds. Costs memory only (192 kHz stereo: 3 MB); every setting that must act at once is
/// applied after the ring, in the renderer.
pub(crate) fn ring_seconds(device_rate: u32) -> f64 {
    if device_rate >= 88_200 {
        2.0
    } else {
        1.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    /// A reader never sees a torn (seq, position) pair while the renderer publishes.
    #[test]
    fn heard_snapshot_is_never_torn() {
        let sh = Arc::new(Shared::new());
        let stop = Arc::new(AtomicBool::new(false));
        let (sh2, stop2) = (sh.clone(), stop.clone());
        let writer = std::thread::spawn(move || {
            let mut k = 0u64;
            while !stop2.load(Ordering::Relaxed) {
                k += 1;
                // all four values derive from k: a torn read is detectable
                sh2.publish_heard(Some((k as u32, k, k as f64, k as i64)), k.is_multiple_of(2));
                // (the renderer publishes ~100 ×/s; a writer that never pauses would only test
                // the reader's retry bound)
                for _ in 0..64 {
                    std::hint::spin_loop();
                }
            }
        });
        let t0 = std::time::Instant::now();
        let mut reads = 0u64;
        while t0.elapsed() < std::time::Duration::from_millis(300) {
            let (e, seq, pos, at, audible) = sh.heard();
            if seq != u64::MAX {
                assert!(e as u64 == seq & 0xFFFF_FFFF && pos == seq as f64 && at == seq as i64 && audible == (seq % 2 == 0), "torn: {e} {seq} {pos} {at} {audible}");
            }
            reads += 1;
        }
        stop.store(true, Ordering::Relaxed);
        writer.join().unwrap();
        assert!(reads > 1000);
    }

    #[test]
    fn ring_grows_for_high_rate_devices() {
        assert_eq!(ring_seconds(44100), 1.0);
        assert_eq!(ring_seconds(48000), 1.0);
        assert_eq!(ring_seconds(176_400), 2.0);
        assert_eq!(ring_seconds(192_000), 2.0);
    }
}
