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

use crate::dsp::{EqParams, HpParams, TrackCorr};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering};

#[derive(Debug, Clone, Copy, PartialEq)]
#[allow(clippy::large_enum_variant)] // heap-free by design (~450 B, 64 slots)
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
#[allow(clippy::large_enum_variant)] // must stay heap-free (audio thread); ≤ ~900 B per slot is fine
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
pub(crate) struct Shared {
    pub heard_epoch: AtomicU32,
    pub heard_seq: AtomicU64,
    /// f64 bits: seconds into the track (relative to the track start) that is audible now.
    pub heard_pos: AtomicU64,
    /// Unix ms when `heard_pos` was sampled.
    pub heard_at: AtomicI64,
    /// True while audio frames (not silence) are being played.
    pub audible: AtomicBool,
    pub viz_enabled: AtomicBool,
    /// Device queue length in frames (latency) — used by viz to align with what is heard.
    pub latency_frames: AtomicU32,
}

impl Shared {
    pub fn new() -> Shared {
        Shared {
            heard_epoch: AtomicU32::new(0),
            heard_seq: AtomicU64::new(u64::MAX),
            heard_pos: AtomicU64::new(0f64.to_bits()),
            heard_at: AtomicI64::new(0),
            audible: AtomicBool::new(false),
            viz_enabled: AtomicBool::new(false),
            latency_frames: AtomicU32::new(0),
        }
    }

    /// (epoch, seq, position seconds, sampled-at unix ms, audible)
    pub fn heard(&self) -> (u32, u64, f64, i64, bool) {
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
pub(crate) const CTL_CAP: usize = 256;
/// Ring capacity in seconds of device audio.
pub(crate) const RING_SECONDS: f64 = 1.0;
