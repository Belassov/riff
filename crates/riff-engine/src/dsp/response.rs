//! Sampled magnitude responses of biquad banks.
//!
//! The limiter decision and the correction headroom need the *true* peak gain of filter banks in
//! series — neighbouring bands overlap, so "largest single band" underestimates it (by up to
//! 1.4 dB for the built-in EQ presets). Evaluating ~36 biquads on a dense grid is far too slow for
//! the audio thread, so every parameter block (`EqParams`, `HpParams`, `TrackCorr`) carries the
//! response of its own bank, sampled here on the controller thread. The audio thread only adds the
//! three arrays and takes the maximum (`peak_db`, ≈ 1 µs) — always for exactly the banks it is
//! running, so the result can never be stale (track boundary, EQ drag, headphone A/B …).

use super::eq::Biquad;

/// Points of the log grid: 20 Hz … min(20 kHz, 0.49 fs), ≈ 96 per octave — a Q 6 peak is
/// resolved to < 0.01 dB.
pub const GRID: usize = 961;
const LO_HZ: f64 = 20.0;
const HI_HZ: f64 = 20000.0;

/// Magnitude response in dB of one filter bank on the grid. `Copy` (3.8 kB): travels through the
/// lock-free queues next to the coefficients.
#[derive(Clone, Copy, PartialEq)]
pub struct Resp(pub [f32; GRID]);

impl std::fmt::Debug for Resp {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Resp(max {:+.2} dB)", self.max_db())
    }
}

/// Call `f(i, dB)` for every grid point with the summed response of the non-identity `sections`.
fn eval(sections: &[Biquad], fs: f64, mut f: impl FnMut(usize, f64)) {
    let hi = HI_HZ.min(fs * 0.49).max(LO_HZ * 2.0);
    let ratio = hi / LO_HZ;
    for i in 0..GRID {
        let hz = LO_HZ * ratio.powf(i as f64 / (GRID - 1) as f64);
        let w = 2.0 * std::f64::consts::PI * hz / fs;
        let (s1, c1) = w.sin_cos();
        let (c2, s2) = (c1 * c1 - s1 * s1, 2.0 * s1 * c1);
        // Π |H_k|² — one logarithm per point instead of one per section.
        let mut p = 1.0f64;
        for b in sections.iter().filter(|b| !b.is_identity()) {
            let nr = b.b0 + b.b1 * c1 + b.b2 * c2;
            let ni = b.b1 * s1 + b.b2 * s2;
            let dr = 1.0 + b.a1 * c1 + b.a2 * c2;
            let di = b.a1 * s1 + b.a2 * s2;
            p *= (nr * nr + ni * ni) / (dr * dr + di * di);
        }
        let db = 10.0 * p.log10();
        f(i, if db.is_finite() { db.clamp(-200.0, 200.0) } else if db == f64::NEG_INFINITY { -200.0 } else { 0.0 });
    }
}

impl Resp {
    pub const FLAT: Resp = Resp([0.0; GRID]);

    /// Response of `sections` in series at sample rate `fs` (identity sections are skipped).
    pub fn of(sections: &[Biquad], fs: f64) -> Resp {
        if sections.iter().all(Biquad::is_identity) {
            return Resp::FLAT;
        }
        let mut r = Resp::FLAT;
        eval(sections, fs, |i, db| r.0[i] = db as f32);
        r
    }

    pub fn max_db(&self) -> f32 {
        self.0.iter().copied().fold(f32::MIN, f32::max)
    }
}

/// Max of the summed response (dB) of `sections` over the grid; 0 when all are identity.
#[cfg(test)]
pub fn max_gain_db(sections: &[Biquad], fs: f64) -> f64 {
    if sections.iter().all(Biquad::is_identity) {
        return 0.0;
    }
    let mut best = f64::MIN;
    eval(sections, fs, |_, db| best = best.max(db));
    best
}

/// Max over the grid of `a + b (+ c)` in dB: the peak gain of the banks in series. Audio-thread
/// safe (no allocation, ~3 k additions).
pub fn peak_db(a: &Resp, b: &Resp, c: Option<&Resp>) -> f32 {
    let mut best = f32::MIN;
    match c {
        Some(c) => {
            for ((x, y), z) in a.0.iter().zip(b.0.iter()).zip(c.0.iter()) {
                best = best.max(x + y + z);
            }
        }
        None => {
            for (x, y) in a.0.iter().zip(b.0.iter()) {
                best = best.max(x + y);
            }
        }
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grid_response_matches_the_reference_formula() {
        let fs = 48000.0;
        let bank = [Biquad::peaking(1000.0, 6.0, 1.41, fs), Biquad::low_shelf(105.0, 4.0, 0.7, fs), Biquad::IDENTITY];
        let r = Resp::of(&bank, fs);
        for i in [0usize, 123, 480, 700, GRID - 1] {
            let hz = 20.0 * (20000f64 / 20.0).powf(i as f64 / (GRID - 1) as f64);
            let want: f64 = bank.iter().filter(|b| !b.is_identity()).map(|b| b.magnitude_db(hz, fs)).sum();
            assert!((r.0[i] as f64 - want).abs() < 1e-4, "point {i} ({hz:.1} Hz): {} vs {want}", r.0[i]);
        }
        assert!((max_gain_db(&bank, fs) - r.max_db() as f64).abs() < 1e-4);
        assert_eq!(Resp::of(&[Biquad::IDENTITY; 4], fs), Resp::FLAT);
        assert_eq!(max_gain_db(&[Biquad::IDENTITY; 4], fs), 0.0);
    }

    #[test]
    fn peak_of_banks_in_series_is_the_max_of_the_sum() {
        let fs = 48000.0;
        let boost = Resp::of(&[Biquad::peaking(1000.0, 6.0, 1.41, fs)], fs);
        let cut = Resp::of(&[Biquad::peaking(1000.0, -6.0, 1.41, fs)], fs);
        let low = Resp::of(&[Biquad::peaking(100.0, 3.0, 1.41, fs)], fs);
        // a boost and the mirrored cut cancel exactly
        assert!(peak_db(&boost, &cut, None).abs() < 1e-3);
        // … so only the third bank is left
        assert!((peak_db(&boost, &cut, Some(&low)) - 3.0).abs() < 0.01);
        // overlapping neighbours add up beyond the single largest band
        let a = Resp::of(&[Biquad::peaking(500.0, 4.0, 1.41, fs), Biquad::peaking(1000.0, 4.0, 1.41, fs)], fs);
        assert!(a.max_db() > 4.6, "{}", a.max_db());
    }
}
