//! Look-ahead-free peak limiter: the last stage of the DSP chain.
//!
//! One gain for all channels of a frame (the stereo image never moves). The gain drops at once
//! when a frame would pass the ceiling (no look-ahead → no latency), is held for 20 ms and then
//! recovers with a 150 ms time constant. Compared with clipping every crest (what the converter's
//! clamp did when the old limiter decision was wrong) only the first crest of a loud passage is
//! reshaped; everything after it is simply played a little quieter.
//!
//! Two static curves, chosen by the chain:
//! - `knee = 1.0` (hard threshold): frames up to full scale pass **bit-exactly**; anything above
//!   is brought down to exactly full scale. Always on while the chain processes — the safety net
//!   for what no gain estimate can know (filter overshoot on square-ish masters, the crossfeed's
//!   worst case, float sources above 0 dBFS, ramps in progress).
//! - `knee = 0.891` (−1 dBFS, soft): `T + (1 − T)·tanh((p − T)/(1 − T))` — approaches full scale
//!   smoothly. Used when the settings *can* push the signal above full scale (the true combined
//!   gain of the chain is > 0 dB), i.e. when overs are expected rather than accidental.
//!
//! The output never exceeds ±1.0: `|x|·g ≤ curve(p) ≤ 1` for every channel of the frame.

/// Soft-knee threshold (−1 dBFS).
pub const SOFT_KNEE: f64 = 0.891;
/// Hard threshold: transparent up to full scale.
pub const HARD_KNEE: f64 = 1.0;

const HOLD_SEC: f64 = 0.020;
const RELEASE_SEC: f64 = 0.150;
/// Gain this close to 1 snaps to exactly 1 (−140 dB step) so the stage becomes bit-exact again.
const SNAP: f64 = 1e-7;

pub struct Limiter {
    gain: f64,
    hold: u32,
    hold_len: u32,
    release: f64,
}

impl Limiter {
    pub fn new(rate: u32) -> Limiter {
        let fs = rate.max(1) as f64;
        Limiter { gain: 1.0, hold: 0, hold_len: (fs * HOLD_SEC) as u32, release: 1.0 - (-1.0 / (RELEASE_SEC * fs)).exp() }
    }

    /// No gain reduction in progress: a frame at or below the knee passes untouched.
    #[inline]
    pub fn idle(&self) -> bool {
        self.gain >= 1.0
    }

    /// Gain reduction right now in dB (≤ 0) — tests / diagnostics.
    pub fn reduction_db(&self) -> f64 {
        20.0 * self.gain.log10()
    }

    /// Gain for a frame whose largest absolute sample is `peak`. Exactly 1.0 while nothing was
    /// limited recently and `peak <= knee`.
    #[inline]
    pub fn gain(&mut self, peak: f64, knee: f64) -> f64 {
        if peak > knee {
            let ceil = if knee < 1.0 { knee + (1.0 - knee) * ((peak - knee) / (1.0 - knee)).tanh() } else { 1.0 };
            let want = ceil / peak;
            // Above the knee the reduction is "in use": no release until the signal backs off.
            self.hold = self.hold_len;
            if want < self.gain {
                self.gain = want;
            }
        } else if self.gain < 1.0 {
            if self.hold > 0 {
                self.hold -= 1;
            } else {
                self.gain += (1.0 - self.gain) * self.release;
                if self.gain > 1.0 - SNAP {
                    self.gain = 1.0;
                }
            }
        }
        self.gain
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transparent_up_to_the_knee_and_never_above_full_scale() {
        for knee in [HARD_KNEE, SOFT_KNEE] {
            let mut l = Limiter::new(48000);
            for i in 0..1000 {
                let p = knee * i as f64 / 1000.0;
                assert_eq!(l.gain(p, knee), 1.0);
            }
            assert!(l.idle());
            for p in [knee + 1e-9, 1.0, 1.0001, 1.5, 4.0, 1e6] {
                let mut l = Limiter::new(48000);
                let g = l.gain(p, knee);
                assert!(p * g <= 1.0 + 1e-12, "knee {knee} peak {p}: {}", p * g);
                assert!(!l.idle() || p * g == p);
            }
        }
        // hard threshold: an over lands exactly on full scale
        let mut l = Limiter::new(48000);
        assert!((2.0 * l.gain(2.0, HARD_KNEE) - 1.0).abs() < 1e-12);
    }

    #[test]
    fn holds_then_releases_back_to_exact_unity() {
        let fs = 48000;
        let mut l = Limiter::new(fs);
        let g0 = l.gain(2.0, HARD_KNEE);
        assert!((g0 - 0.5).abs() < 1e-12);
        // 20 ms hold: the gain does not move
        for _ in 0..(fs as usize / 50 - 1) {
            assert_eq!(l.gain(0.1, HARD_KNEE), g0);
        }
        // then recovers: ≈ 63 % of the way after 150 ms, exactly 1.0 within a few seconds
        let mut g = g0;
        for _ in 0..(fs as usize * 150 / 1000) {
            g = l.gain(0.1, HARD_KNEE);
        }
        assert!((g - (1.0 - 0.5 * (-1.0f64).exp())).abs() < 0.01, "{g}");
        let mut n = 0;
        while !l.idle() {
            l.gain(0.1, HARD_KNEE);
            n += 1;
            assert!(n < fs as usize * 4, "never released");
        }
        assert_eq!(l.gain(0.9, HARD_KNEE), 1.0);
        assert_eq!(l.reduction_db(), 0.0);
    }

    #[test]
    fn sustained_overs_are_scaled_not_clipped() {
        // A +6 dB sine: after the first crest the gain sits at ≈ −6 dB and the waveform is a clean
        // (scaled) sine — unlike a clipper, which flattens every crest.
        let fs = 48000.0;
        let mut l = Limiter::new(48000);
        let x: Vec<f64> = (0..48000).map(|n| (2.0 * std::f64::consts::PI * 440.0 * n as f64 / fs).sin() * 2.0).collect();
        let y: Vec<f64> = x.iter().map(|v| v * l.gain(v.abs(), HARD_KNEE)).collect();
        assert!(y.iter().all(|v| v.abs() <= 1.0 + 1e-12));
        // steady state (second half): y = x × const within 0.2 %
        let g = y[40000] / x[40000];
        assert!((g - 0.5).abs() < 0.01, "{g}");
        for n in (24000..48000).step_by(7) {
            assert!((y[n] - x[n] * g).abs() < 0.002, "sample {n}: {} vs {}", y[n], x[n] * g);
        }
    }
}
