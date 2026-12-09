//! 10-band graphic EQ: RBJ "Audio EQ Cookbook" peaking biquads.
//!
//! Frequencies and presets MIRROR `src/lib/eq.ts` in the UI — keep them identical.
//! Coefficients are computed in f64 for the device sample rate; filtering runs in f64 too
//! (31 Hz at 192 kHz puts poles very close to the unit circle, f32 state would get noisy).

use super::response::Resp;
use riff_core::EqState;

pub const EQ_FREQS: [f64; 10] = [31.0, 62.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0];
pub const EQ_Q: f64 = 1.41;
pub const EQ_MIN: f32 = -12.0;
pub const EQ_MAX: f32 = 12.0;

/// Same table as `EQ_PRESETS` in `src/lib/eq.ts`.
pub const EQ_PRESETS: &[(&str, [f32; 10])] = &[
    ("Flat", [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]),
    ("Rock", [4.0, 3.0, 1.0, -1.0, -2.0, -1.0, 1.0, 3.0, 4.0, 4.0]),
    ("Heavy Scoop", [5.0, 4.0, 2.0, -1.0, -3.0, -3.0, -1.0, 2.0, 4.0, 5.0]),
    ("Bass Boost", [7.0, 6.0, 4.0, 2.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]),
    ("Vocal", [-2.0, -1.0, 0.0, 2.0, 4.0, 4.0, 3.0, 1.0, 0.0, -1.0]),
    ("Electronic", [5.0, 4.0, 1.0, 0.0, -2.0, 1.0, 0.0, 2.0, 4.0, 5.0]),
    ("Late Night", [2.0, 2.0, 1.0, 0.0, -1.0, -1.0, -2.0, -3.0, -4.0, -5.0]),
];

/// Look up a preset by name (case-insensitive).
pub fn preset(name: &str) -> Option<[f32; 10]> {
    EQ_PRESETS.iter().find(|(n, _)| n.eq_ignore_ascii_case(name)).map(|(_, b)| *b)
}

/// Normalized biquad coefficients (a0 = 1), transposed direct form II.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Biquad {
    pub b0: f64,
    pub b1: f64,
    pub b2: f64,
    pub a1: f64,
    pub a2: f64,
}

impl Biquad {
    pub const IDENTITY: Biquad = Biquad { b0: 1.0, b1: 0.0, b2: 0.0, a1: 0.0, a2: 0.0 };

    /// RBJ peaking EQ.
    pub fn peaking(f0: f64, gain_db: f64, q: f64, fs: f64) -> Biquad {
        if gain_db.abs() < 1e-6 {
            return Self::IDENTITY;
        }
        let f0 = f0.min(fs * 0.45);
        let a = 10f64.powf(gain_db / 40.0);
        let w0 = 2.0 * std::f64::consts::PI * f0 / fs;
        let (sn, cs) = w0.sin_cos();
        let alpha = sn / (2.0 * q);
        let a0 = 1.0 + alpha / a;
        Biquad {
            b0: (1.0 + alpha * a) / a0,
            b1: (-2.0 * cs) / a0,
            b2: (1.0 - alpha * a) / a0,
            a1: (-2.0 * cs) / a0,
            a2: (1.0 - alpha / a) / a0,
        }
    }

    /// RBJ low shelf (Q form, as Equalizer APO's `LSC … Q`). `gain_db` is the shelf level.
    pub fn low_shelf(f0: f64, gain_db: f64, q: f64, fs: f64) -> Biquad {
        Self::shelf(f0, gain_db, q, fs, false)
    }

    /// RBJ high shelf (Q form, as Equalizer APO's `HSC … Q`).
    pub fn high_shelf(f0: f64, gain_db: f64, q: f64, fs: f64) -> Biquad {
        Self::shelf(f0, gain_db, q, fs, true)
    }

    fn shelf(f0: f64, gain_db: f64, q: f64, fs: f64, high: bool) -> Biquad {
        if gain_db.abs() < 1e-6 {
            return Self::IDENTITY;
        }
        let f0 = f0.min(fs * 0.45);
        let a = 10f64.powf(gain_db / 40.0);
        let w0 = 2.0 * std::f64::consts::PI * f0 / fs;
        let (sn, cs) = w0.sin_cos();
        let alpha = sn / (2.0 * q.max(0.05));
        let k = 2.0 * a.sqrt() * alpha;
        let (b0, b1, b2, a0, a1, a2) = if high {
            (
                a * ((a + 1.0) + (a - 1.0) * cs + k),
                -2.0 * a * ((a - 1.0) + (a + 1.0) * cs),
                a * ((a + 1.0) + (a - 1.0) * cs - k),
                (a + 1.0) - (a - 1.0) * cs + k,
                2.0 * ((a - 1.0) - (a + 1.0) * cs),
                (a + 1.0) - (a - 1.0) * cs - k,
            )
        } else {
            (
                a * ((a + 1.0) - (a - 1.0) * cs + k),
                2.0 * a * ((a - 1.0) - (a + 1.0) * cs),
                a * ((a + 1.0) - (a - 1.0) * cs - k),
                (a + 1.0) + (a - 1.0) * cs + k,
                -2.0 * ((a - 1.0) + (a + 1.0) * cs),
                (a + 1.0) + (a - 1.0) * cs - k,
            )
        };
        Biquad { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 }
    }

    pub fn is_identity(&self) -> bool {
        *self == Self::IDENTITY
    }

    /// |H(e^jw)| in dB at frequency `f`.
    pub fn magnitude_db(&self, f: f64, fs: f64) -> f64 {
        let w = 2.0 * std::f64::consts::PI * f / fs;
        let (c1, s1) = (w.cos(), w.sin());
        let (c2, s2) = ((2.0 * w).cos(), (2.0 * w).sin());
        let nr = self.b0 + self.b1 * c1 + self.b2 * c2;
        let ni = -(self.b1 * s1 + self.b2 * s2);
        let dr = 1.0 + self.a1 * c1 + self.a2 * c2;
        let di = -(self.a1 * s1 + self.a2 * s2);
        10.0 * ((nr * nr + ni * ni) / (dr * dr + di * di)).log10()
    }
}

/// EQ parameters for the renderer (plain `Copy` data — travels through a lock-free queue).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EqParams {
    pub enabled: bool,
    pub preamp_db: f32,
    pub coeffs: [Biquad; 10],
    /// Response of the ten bands in series (dB on the `response` grid) — the true curve, with the
    /// overlap of neighbouring bands. The limiter decision adds it to the other stages' responses.
    pub resp: Resp,
}

impl EqParams {
    pub const OFF: EqParams = EqParams { enabled: false, preamp_db: 0.0, coeffs: [Biquad::IDENTITY; 10], resp: Resp::FLAT };

    /// Not for the audio thread (evaluates the response on the dense grid, ≈ 0.1 ms).
    pub fn from_state(eq: &EqState, rate: u32) -> EqParams {
        // A non-finite value (hand-edited / damaged settings) must never reach a coefficient.
        let sane = |v: f32| if v.is_finite() { v.clamp(EQ_MIN, EQ_MAX) } else { 0.0 };
        let mut coeffs = [Biquad::IDENTITY; 10];
        for (i, c) in coeffs.iter_mut().enumerate() {
            let g = sane(eq.bands.get(i).copied().unwrap_or(0.0));
            *c = Biquad::peaking(EQ_FREQS[i], g as f64, EQ_Q, rate as f64);
        }
        EqParams { enabled: eq.enabled, preamp_db: sane(eq.preamp), coeffs, resp: Resp::of(&coeffs, rate as f64) }
    }

    /// True when enabling this EQ changes nothing (all bands and preamp at 0 dB).
    pub fn is_flat(&self) -> bool {
        self.preamp_db == 0.0 && self.coeffs.iter().all(Biquad::is_identity)
    }

    /// Largest gain of the EQ curve in dB (≥ the largest band: neighbours overlap).
    pub fn max_db(&self) -> f32 {
        self.resp.max_db()
    }
}

pub const MAX_CH: usize = 8;

/// A bank of `N` biquads in series with per-channel state (identity sections are skipped).
#[derive(Clone, Copy)]
pub struct FilterBank<const N: usize> {
    pub coeffs: [Biquad; N],
    state: [[[f64; 2]; N]; MAX_CH],
}

/// The 10-band graphic EQ bank (user EQ, per-track auto-EQ).
#[cfg(test)]
pub type EqBank = FilterBank<10>;

impl<const N: usize> Default for FilterBank<N> {
    fn default() -> Self {
        FilterBank { coeffs: [Biquad::IDENTITY; N], state: [[[0.0; 2]; N]; MAX_CH] }
    }
}

impl<const N: usize> FilterBank<N> {
    pub fn reset(&mut self) {
        self.state = [[[0.0; 2]; N]; MAX_CH];
    }

    /// False when a NaN / Inf got into the delay lines of the first `ch` channels. A biquad never
    /// recovers from that on its own (every later output is NaN), so the chain checks once per
    /// block and resets the bank. One addition per state value — no branches in the sample loop.
    #[inline]
    pub fn state_is_finite(&self, ch: usize) -> bool {
        let mut acc = 0.0f64;
        for st in self.state.iter().take(ch) {
            for s in st.iter() {
                acc += s[0] + s[1];
            }
        }
        acc.is_finite()
    }

    #[inline]
    pub fn process(&mut self, ch: usize, x: f64) -> f64 {
        let st = &mut self.state[ch];
        let mut y = x;
        for (c, s) in self.coeffs.iter().zip(st.iter_mut()) {
            if c.is_identity() {
                continue;
            }
            let out = c.b0 * y + s[0];
            s[0] = c.b1 * y - c.a1 * out + s[1];
            s[1] = c.b2 * y - c.a2 * out;
            y = out;
        }
        y
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peaking_gain_at_center() {
        for &fs in &[44100.0, 48000.0, 96000.0, 192000.0] {
            for (i, &f) in EQ_FREQS.iter().enumerate() {
                for &g in &[-12.0, -6.0, 3.0, 6.0, 12.0] {
                    let b = Biquad::peaking(f, g, EQ_Q, fs);
                    let m = b.magnitude_db(f, fs);
                    // 16 kHz at 44.1k is close to Nyquist (bilinear warping) — still within tolerance.
                    assert!((m - g).abs() < 0.5, "fs={fs} band={i} f={f} g={g} got {m}");
                }
            }
        }
    }

    #[test]
    fn far_from_center_is_flat() {
        let b = Biquad::peaking(1000.0, 6.0, EQ_Q, 48000.0);
        assert!(b.magnitude_db(20.0, 48000.0).abs() < 0.2);
        assert!(b.magnitude_db(20000.0, 48000.0).abs() < 0.5);
    }

    #[test]
    fn filter_matches_response() {
        // Run a 1 kHz sine through a +6 dB band, compare steady-state amplitude.
        let fs = 48000.0;
        let mut bank = EqBank::default();
        bank.coeffs[5] = Biquad::peaking(1000.0, 6.0, EQ_Q, fs);
        let mut peak: f64 = 0.0;
        for n in 0..48000 {
            let x = (2.0 * std::f64::consts::PI * 1000.0 * n as f64 / fs).sin() * 0.25;
            let y = bank.process(0, x);
            if n > 24000 {
                peak = peak.max(y.abs());
            }
        }
        let db = 20.0 * (peak / 0.25).log10();
        assert!((db - 6.0).abs() < 0.5, "{db}");
    }

    #[test]
    fn shelves_reach_their_level() {
        for &fs in &[44100.0, 48000.0, 192000.0] {
            for &g in &[-6.0, -3.0, 4.0, 8.0] {
                let ls = Biquad::low_shelf(105.0, g, 0.7, fs);
                // RBJ shelf: half the gain (in dB) at f0, full gain far below, 0 dB far above.
                assert!((ls.magnitude_db(105.0, fs) - g / 2.0).abs() < 0.3, "ls f0 fs={fs} g={g}");
                assert!((ls.magnitude_db(10.0, fs) - g).abs() < 0.3, "ls low fs={fs} g={g}");
                assert!(ls.magnitude_db(5000.0, fs).abs() < 0.1, "ls high fs={fs} g={g}");
                let hs = Biquad::high_shelf(10000.0, g, 0.7, fs);
                assert!((hs.magnitude_db(10000.0, fs) - g / 2.0).abs() < 0.3, "hs f0 fs={fs} g={g}");
                assert!(hs.magnitude_db(200.0, fs).abs() < 0.1, "hs low fs={fs} g={g}");
                if fs > 90000.0 {
                    assert!((hs.magnitude_db(40000.0, fs) - g).abs() < 0.3, "hs top fs={fs} g={g}");
                }
            }
        }
        assert!(Biquad::low_shelf(100.0, 0.0, 0.7, 48000.0).is_identity());
    }

    #[test]
    fn peaking_arbitrary_q_within_tolerance() {
        for &(f, q) in &[(45.0, 1.74), (119.0, 5.83), (3684.0, 2.88), (9561.0, 1.86)] {
            for &g in &[-4.2, 6.8] {
                let b = Biquad::peaking(f, g, q, 48000.0);
                assert!((b.magnitude_db(f, 48000.0) - g).abs() < 0.3, "f={f} q={q} g={g}");
            }
        }
    }

    #[test]
    fn presets_mirror_ui() {
        assert_eq!(EQ_PRESETS.len(), 7);
        assert_eq!(preset("rock").unwrap(), [4.0, 3.0, 1.0, -1.0, -2.0, -1.0, 1.0, 3.0, 4.0, 4.0]);
        assert!(preset("nope").is_none());
    }
}
