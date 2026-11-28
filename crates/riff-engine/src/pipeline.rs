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
    /// What the listener hears, in viz-stream terms (`VizClock`): written by the renderer after
    /// every period, read by the viz thread to analyze the audible samples, not the newest ones.
    pub viz_clock: AtomicU64,
    /// Underrun events: the ring ran dry in the middle of a stream (not at its end, not while
    /// paused / flushing). One event per dry spell.
    pub underruns: AtomicU64,
    /// Device frames of silence written because of underruns.
    pub underrun_frames: AtomicU64,
    /// Device-callback timing of the open stream (written by the output thread, lock-free).
    pub cb: CallbackStats,
    /// Debug hook (`Player::debug_inject_device_fault`): the running WASAPI stream fails like an
    /// unplugged device on its next period — the real fault / recovery path, without touching
    /// the hardware or the Windows sound settings.
    pub inject_fault: AtomicBool,
}

impl Shared {
    pub fn new() -> Shared {
        let _ = VizClock::ticks(); // start the clock here, not on the audio thread
        Shared {
            heard_ver: AtomicU32::new(0),
            heard_epoch: AtomicU32::new(0),
            heard_seq: AtomicU64::new(u64::MAX),
            heard_pos: AtomicU64::new(0f64.to_bits()),
            heard_at: AtomicI64::new(0),
            audible: AtomicBool::new(false),
            viz_enabled: AtomicBool::new(false),
            viz_clock: AtomicU64::new(0),
            underruns: AtomicU64::new(0),
            underrun_frames: AtomicU64::new(0),
            cb: CallbackStats::new(),
            inject_fault: AtomicBool::new(false),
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

/// `Shared::viz_clock`: one atomic word = (viz-stream frame being heard, when). The renderer
/// stores it after each period; the viz thread extrapolates with the wall clock between periods.
/// High 40 bits: frame index in the stream of frames fed to the viz ring (counted by the
/// renderer that owns that ring); low 24 bits: `viz_ticks()` (10 µs units, wraps every 167 s).
pub(crate) struct VizClock;

const VIZ_TICK_BITS: u32 = 24;
const VIZ_TICK_MASK: u64 = (1 << VIZ_TICK_BITS) - 1;

fn viz_epoch() -> std::time::Instant {
    static T0: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    *T0.get_or_init(std::time::Instant::now)
}

impl VizClock {
    /// Monotonic time in 10 µs ticks. Only the low 24 bits are stored in the renderer's word.
    pub fn ticks() -> u64 {
        viz_epoch().elapsed().as_micros() as u64 / 10
    }

    pub fn pack(heard: u64, ticks: u64) -> u64 {
        (heard << VIZ_TICK_BITS) | (ticks & VIZ_TICK_MASK)
    }

    /// The frame heard at `now_ticks`: the published one advanced by the time since. None = never
    /// published or older than a second (no stream running).
    pub fn heard_at(word: u64, now_ticks: u64, rate: u32) -> Option<u64> {
        if word == 0 {
            return None;
        }
        let (heard, at) = (word >> VIZ_TICK_BITS, word & VIZ_TICK_MASK);
        let el = now_ticks.wrapping_sub(at) & VIZ_TICK_MASK;
        if el > 100_000 {
            return None;
        }
        Some(heard + el * rate as u64 / 100_000)
    }
}

/// Timing of the device callback (one "period": wake-up → render → convert → hand to the device).
///
/// The output thread only does a handful of relaxed atomic stores per period (no lock, no
/// allocation); anyone may read a snapshot (`Player::render_stats`). The histogram has four
/// buckets per octave of nanoseconds: a percentile is a bucket's upper edge, at most 25 % above
/// the true value.
pub(crate) struct CallbackStats {
    count: AtomicU64,
    hist: [AtomicU32; CB_BUCKETS],
    max_ns: AtomicU64,
    /// Longest time between two consecutive wake-ups.
    max_gap_ns: AtomicU64,
    /// Wake-ups that came later than 1.5 device periods after the previous one.
    late: AtomicU64,
    buffer_frames: AtomicU32,
    period_frames: AtomicU32,
    /// Stream latency reported by the device (frames).
    latency_frames: AtomicU32,
    rate: AtomicU32,
}

const CB_BUCKETS: usize = 160; // 40 octaves × 4: up to ~18 minutes

fn cb_bucket(ns: u64) -> usize {
    let ns = ns.max(1);
    let oct = 63 - ns.leading_zeros() as usize;
    let sub = if oct >= 2 { ((ns >> (oct - 2)) & 3) as usize } else { 0 };
    (oct * 4 + sub).min(CB_BUCKETS - 1)
}

/// Upper edge of a bucket in nanoseconds.
fn cb_bucket_top(b: usize) -> f64 {
    let (oct, sub) = (b / 4, b % 4);
    if oct < 2 {
        return (2u64 << oct) as f64; // 1 and 2–3 ns: one bucket per octave
    }
    (1u64 << oct) as f64 * (1.0 + (sub + 1) as f64 / 4.0)
}

impl CallbackStats {
    fn new() -> CallbackStats {
        CallbackStats {
            count: AtomicU64::new(0),
            hist: std::array::from_fn(|_| AtomicU32::new(0)),
            max_ns: AtomicU64::new(0),
            max_gap_ns: AtomicU64::new(0),
            late: AtomicU64::new(0),
            buffer_frames: AtomicU32::new(0),
            period_frames: AtomicU32::new(0),
            latency_frames: AtomicU32::new(0),
            rate: AtomicU32::new(0),
        }
    }

    /// A new stream: forget the previous one's numbers.
    pub fn begin(&self, rate: u32, buffer_frames: u32, period_frames: u32, latency_frames: u32) {
        self.count.store(0, Ordering::Relaxed);
        for h in &self.hist {
            h.store(0, Ordering::Relaxed);
        }
        self.max_ns.store(0, Ordering::Relaxed);
        self.max_gap_ns.store(0, Ordering::Relaxed);
        self.late.store(0, Ordering::Relaxed);
        self.rate.store(rate, Ordering::Relaxed);
        self.buffer_frames.store(buffer_frames, Ordering::Relaxed);
        self.period_frames.store(period_frames, Ordering::Relaxed);
        self.latency_frames.store(latency_frames, Ordering::Relaxed);
    }

    /// Output thread, once per period: how long the callback took and how long after the
    /// previous wake-up it started (`gap_ns` = 0 for the first one).
    #[inline]
    pub fn record(&self, took_ns: u64, gap_ns: u64) {
        self.count.fetch_add(1, Ordering::Relaxed);
        self.hist[cb_bucket(took_ns)].fetch_add(1, Ordering::Relaxed);
        if took_ns > self.max_ns.load(Ordering::Relaxed) {
            self.max_ns.store(took_ns, Ordering::Relaxed);
        }
        if gap_ns > self.max_gap_ns.load(Ordering::Relaxed) {
            self.max_gap_ns.store(gap_ns, Ordering::Relaxed);
        }
        let (rate, period) = (self.rate.load(Ordering::Relaxed) as u64, self.period_frames.load(Ordering::Relaxed) as u64);
        if rate > 0 && period > 0 && gap_ns > period * 1_500_000_000 / rate {
            self.late.fetch_add(1, Ordering::Relaxed);
        }
    }

    pub fn snapshot(&self) -> RenderStats {
        let counts: Vec<u64> = self.hist.iter().map(|h| h.load(Ordering::Relaxed) as u64).collect();
        let total: u64 = counts.iter().sum();
        let pct = |p: f64| -> f64 {
            if total == 0 {
                return 0.0;
            }
            let want = ((total as f64 * p).ceil() as u64).clamp(1, total);
            let mut acc = 0u64;
            for (b, c) in counts.iter().enumerate() {
                acc += c;
                if acc >= want {
                    return cb_bucket_top(b) / 1000.0;
                }
            }
            0.0
        };
        // (a bucket's upper edge can lie above the largest value actually seen)
        let max_us = self.max_ns.load(Ordering::Relaxed) as f64 / 1000.0;
        RenderStats {
            callbacks: self.count.load(Ordering::Relaxed),
            p50_us: pct(0.50).min(max_us),
            p99_us: pct(0.99).min(max_us),
            max_us,
            max_gap_ms: self.max_gap_ns.load(Ordering::Relaxed) as f64 / 1e6,
            late_wakeups: self.late.load(Ordering::Relaxed),
            sample_rate: self.rate.load(Ordering::Relaxed),
            buffer_frames: self.buffer_frames.load(Ordering::Relaxed),
            period_frames: self.period_frames.load(Ordering::Relaxed),
            latency_frames: self.latency_frames.load(Ordering::Relaxed),
        }
    }
}

/// Device-callback timing of the output stream that is (or was last) open — diagnostics
/// (`Player::render_stats()`). Percentiles are histogram bucket edges (≤ 25 % above the true
/// value); all zero for the null output.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct RenderStats {
    /// Periods rendered since the stream was opened.
    pub callbacks: u64,
    /// Time one period takes on the audio thread (render + DSP + conversion), microseconds.
    pub p50_us: f64,
    pub p99_us: f64,
    pub max_us: f64,
    /// Longest time between two consecutive device wake-ups, milliseconds.
    pub max_gap_ms: f64,
    /// Wake-ups that came more than 1.5 periods after the previous one.
    pub late_wakeups: u64,
    pub sample_rate: u32,
    /// Device buffer and period in frames; stream latency as reported by the device.
    pub buffer_frames: u32,
    pub period_frames: u32,
    pub latency_frames: u32,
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
    fn callback_stats_percentiles() {
        // bucket edges are monotonic and contain their values
        let mut last = 0.0;
        for ns in [1u64, 3, 4, 5, 7, 8, 100, 999, 1000, 20_000, 1_000_000, 50_000_000] {
            let b = cb_bucket(ns);
            assert!(cb_bucket_top(b) > ns as f64 && cb_bucket_top(b) <= ns as f64 * 2.0, "{ns}");
            assert!(cb_bucket_top(b) >= last);
            last = cb_bucket_top(b);
        }
        assert_eq!(cb_bucket(u64::MAX), CB_BUCKETS - 1);
        let s = CallbackStats::new();
        s.begin(48000, 1440, 480, 0);
        for _ in 0..98 {
            s.record(20_000, 10_000_000); // 20 µs, on time
        }
        s.record(400_000, 10_000_000);
        s.record(900_000, 31_000_000); // one late wake-up (period = 10 ms)
        let r = s.snapshot();
        assert_eq!((r.callbacks, r.late_wakeups, r.period_frames), (100, 1, 480));
        assert!((20.0..=25.0).contains(&r.p50_us), "{r:?}");
        assert!((400.0..=500.0).contains(&r.p99_us), "{r:?}");
        assert_eq!(r.max_us, 900.0);
        assert_eq!(r.max_gap_ms, 31.0);
        s.begin(44100, 882, 882, 0);
        assert_eq!(s.snapshot().callbacks, 0);
    }

    #[test]
    fn viz_clock_extrapolates_the_heard_frame() {
        let w = VizClock::pack(123_456, 1_000);
        assert_eq!(VizClock::heard_at(w, 1_000, 48_000), Some(123_456));
        // 10 ms later (1000 ticks of 10 µs) at 48 kHz: 480 frames further
        assert_eq!(VizClock::heard_at(w, 2_000, 48_000), Some(123_936));
        // across the tick wrap
        let w = VizClock::pack(1_000, VIZ_TICK_MASK - 499);
        assert_eq!(VizClock::heard_at(w, 500, 100_000), Some(2_000));
        // stale (> 1 s) or never published: unknown
        assert_eq!(VizClock::heard_at(VizClock::pack(5, 0), 150_000, 48_000), None);
        assert_eq!(VizClock::heard_at(0, 0, 48_000), None);
    }

    #[test]
    fn ring_grows_for_high_rate_devices() {
        assert_eq!(ring_seconds(44100), 1.0);
        assert_eq!(ring_seconds(48000), 1.0);
        assert_eq!(ring_seconds(176_400), 2.0);
        assert_eq!(ring_seconds(192_000), 2.0);
    }
}
