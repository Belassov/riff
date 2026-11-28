//! Headphone crossfeed (bs2b-style, mono-compatible).
//!
//! On speakers each ear also hears the opposite speaker: attenuated, low-passed by the head
//! shadow and ≈ 0.3 ms late. Headphones lack that, so hard-panned sounds sit "inside one ear".
//! Crossfeed adds it back:
//!
//! ```text
//!   lp     = LP1(R − L)            one-pole low-pass, fc ≈ 650–700 Hz
//!   L_out  = L + g · lp            ⇔  L · (1 − g·LP) + g · LP(R)
//!   R_out  = R − g · lp            ⇔  R · (1 − g·LP) + g · LP(L)
//! ```
//!
//! - the opposite channel arrives low-passed and attenuated; at low frequencies the cross / direct
//!   ratio is the preset's feed level (`g / (1 − g)`), exactly like bs2b;
//! - the delay is the low-pass's own group delay (1 / 2πfc ≈ 0.23 ms, plus the phase lead of the
//!   direct shelf → ≈ 0.33 ms interaural) — no delay line, as in bs2b;
//! - unlike bs2b (which trims the direct path's treble by ≈ 1.5–2 dB), the direct shelf here is
//!   the exact complement of the cross feed: **L + R is preserved sample-exactly**, so centred
//!   content (vocals, kick, bass) does not change level or tone at all — no loudness jump when
//!   toggling, no make-up gain, no headroom needed. Only the side signal is narrowed below fc.
//!   Worst-case peak growth is < 1 dB (full-scale anti-correlated ≈ 700 Hz content).
//!
//! One multiply-add pair per frame; no allocation. `set` only moves targets: the amount (and the
//! pole on a preset change) ramp linearly, so enable / disable / preset switches cannot click.
//! With the amount at zero the stage is skipped (bit-exact).

use riff_core::CrossfeedLevel;

/// Renderer parameters: feed amount `g` (0 = off) and the low-pass pole for the device rate.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CrossfeedParams {
    pub amount: f64,
    pub pole: f64,
}

impl CrossfeedParams {
    pub const OFF: CrossfeedParams = CrossfeedParams { amount: 0.0, pole: 0.0 };

    /// `fc_hz` = low-pass cut-off of the fed signal, `feed_db` = how far below the direct signal
    /// the opposite channel sits at low frequencies (bs2b's "feed level").
    pub fn new(fc_hz: f64, feed_db: f64, fs: f64) -> CrossfeedParams {
        let r = 10f64.powf(-feed_db.abs() / 20.0);
        CrossfeedParams { amount: r / (1.0 + r), pole: (-2.0 * std::f64::consts::PI * fc_hz / fs.max(8000.0)).exp() }
    }

    /// (cut-off Hz, feed dB) of a preset: Jan Meier / Chu Moy / bs2b default.
    pub fn preset(level: CrossfeedLevel) -> Option<(f64, f64)> {
        match level {
            CrossfeedLevel::Off => None,
            CrossfeedLevel::Light => Some((650.0, 9.5)),
            CrossfeedLevel::Medium => Some((700.0, 6.0)),
            CrossfeedLevel::Strong => Some((700.0, 4.5)),
        }
    }

    pub fn from_level(level: CrossfeedLevel, fs: f64) -> CrossfeedParams {
        Self::preset(level).map_or(Self::OFF, |(fc, db)| Self::new(fc, db, fs))
    }

    pub fn is_off(&self) -> bool {
        self.amount <= 0.0
    }
}

/// The stage (stereo only — the chain bypasses it for other channel counts).
pub struct Crossfeed {
    amount: f64,
    amount_target: f64,
    amount_step: f64,
    pole: f64,
    pole_target: f64,
    pole_step: f64,
    left: u32,
    lp: f64,
}

impl Crossfeed {
    /// Starts already engaged at `p` (no fade-in), like the other stages at renderer creation.
    pub fn new(p: CrossfeedParams) -> Crossfeed {
        Crossfeed {
            amount: p.amount,
            amount_target: p.amount,
            amount_step: 0.0,
            pole: p.pole,
            pole_target: p.pole,
            pole_step: 0.0,
            left: 0,
            lp: 0.0,
        }
    }

    pub fn set(&mut self, p: CrossfeedParams, ramp: u32) {
        let ramp = ramp.max(1);
        if self.idle() {
            // Fading in from nothing: no state worth keeping, take the new filter at once.
            self.lp = 0.0;
            self.pole = if p.is_off() { self.pole } else { p.pole };
        }
        // Turning off keeps the filter where it is (only the amount fades).
        let pole_target = if p.is_off() { self.pole } else { p.pole };
        if p.amount == self.amount_target && pole_target == self.pole_target {
            return;
        }
        self.amount_target = p.amount;
        self.pole_target = pole_target;
        self.left = ramp;
        self.amount_step = (self.amount_target - self.amount) / ramp as f64;
        self.pole_step = (self.pole_target - self.pole) / ramp as f64;
    }

    /// Nothing to do and nothing ramping → the chain may skip the stage (bit-exact).
    #[inline]
    pub fn idle(&self) -> bool {
        self.left == 0 && self.amount == 0.0
    }

    /// The amount / pole are still moving towards their targets.
    #[inline]
    pub fn ramping(&self) -> bool {
        self.left > 0
    }

    /// Self-heal: a NaN / Inf in the low-pass state would otherwise feed both channels forever.
    #[inline]
    pub fn heal(&mut self) -> bool {
        if self.lp.is_finite() {
            return false;
        }
        self.lp = 0.0;
        true
    }

    #[inline]
    pub fn process(&mut self, l: &mut f64, r: &mut f64) {
        if self.left > 0 {
            self.left -= 1;
            if self.left == 0 {
                self.amount = self.amount_target;
                self.pole = self.pole_target;
            } else {
                self.amount += self.amount_step;
                self.pole += self.pole_step;
            }
        }
        let d = *r - *l;
        let mut lp = d + (self.lp - d) * self.pole;
        if lp.abs() < 1e-30 {
            lp = 0.0; // digital silence: don't decay into denormals
        }
        self.lp = lp;
        let x = self.amount * lp;
        *l += x;
        *r -= x;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::PI;

    const FS: f64 = 48000.0;

    fn run(cf: &mut Crossfeed, l: &[f64], r: &[f64]) -> (Vec<f64>, Vec<f64>) {
        let (mut ol, mut or) = (Vec::with_capacity(l.len()), Vec::with_capacity(r.len()));
        for (a, b) in l.iter().zip(r) {
            let (mut x, mut y) = (*a, *b);
            cf.process(&mut x, &mut y);
            ol.push(x);
            or.push(y);
        }
        (ol, or)
    }

    fn sine(f: f64, n: usize) -> Vec<f64> {
        (0..n).map(|i| (2.0 * PI * f * i as f64 / FS).sin() * 0.5).collect()
    }

    fn rms_db(v: &[f64]) -> f64 {
        10.0 * (v.iter().map(|x| x * x).sum::<f64>() / v.len() as f64).max(1e-30).log10()
    }

    /// Deterministic noise in −1..1.
    fn noise(seed: u64, n: usize) -> Vec<f64> {
        let mut x = seed | 1;
        (0..n)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                (x >> 11) as f64 / (1u64 << 52) as f64 - 1.0
            })
            .collect()
    }

    #[test]
    fn presets_have_the_documented_feed_levels() {
        for (level, db) in [(CrossfeedLevel::Light, 9.5), (CrossfeedLevel::Medium, 6.0), (CrossfeedLevel::Strong, 4.5)] {
            let p = CrossfeedParams::from_level(level, FS);
            let ratio_db = 20.0 * (p.amount / (1.0 - p.amount)).log10();
            assert!((ratio_db + db).abs() < 1e-9, "{level:?}: {ratio_db}");
            assert!(p.pole > 0.9 && p.pole < 1.0);
        }
        assert!(CrossfeedParams::from_level(CrossfeedLevel::Off, FS).is_off());
        // stronger preset = more feed
        let g = |l| CrossfeedParams::from_level(l, FS).amount;
        assert!(g(CrossfeedLevel::Light) < g(CrossfeedLevel::Medium) && g(CrossfeedLevel::Medium) < g(CrossfeedLevel::Strong));
    }

    #[test]
    fn mono_and_mono_sum_are_preserved() {
        for level in [CrossfeedLevel::Light, CrossfeedLevel::Medium, CrossfeedLevel::Strong] {
            // Mono input (L = R) passes untouched at every frequency.
            let mut cf = Crossfeed::new(CrossfeedParams::from_level(level, FS));
            for f in [40.0, 200.0, 700.0, 3000.0, 12000.0] {
                let s = sine(f, 9600);
                let (l, r) = run(&mut cf, &s, &s);
                assert!(l.iter().zip(&s).all(|(a, b)| (a - b).abs() < 1e-12), "{level:?} {f} Hz");
                assert!(r.iter().zip(&s).all(|(a, b)| (a - b).abs() < 1e-12));
            }
            // Any stereo signal: the mono sum (L + R) keeps its level (spec: within 0.2 dB).
            let (l, r) = (noise(1, 48000), noise(99, 48000));
            let (ol, or) = run(&mut cf, &l, &r);
            let sum_in: Vec<f64> = l.iter().zip(&r).map(|(a, b)| a + b).collect();
            let sum_out: Vec<f64> = ol.iter().zip(&or).map(|(a, b)| a + b).collect();
            assert!((rms_db(&sum_out) - rms_db(&sum_in)).abs() < 0.2);
            assert!(sum_in.iter().zip(&sum_out).all(|(a, b)| (a - b).abs() < 1e-9));
            // Decorrelated wide-band noise: overall loudness within half a dB (only the bass side
            // signal is narrowed).
            let p_in = 10f64.powf(rms_db(&l) / 10.0) + 10f64.powf(rms_db(&r) / 10.0);
            let p_out = 10f64.powf(rms_db(&ol) / 10.0) + 10f64.powf(rms_db(&or) / 10.0);
            assert!((10.0 * (p_out / p_in).log10()).abs() < 0.5, "{level:?}");
        }
    }

    /// Hard-panned left sine → (direct dB, leak dB) relative to the input, steady state.
    fn panned(level: CrossfeedLevel, f: f64) -> (f64, f64) {
        let mut cf = Crossfeed::new(CrossfeedParams::from_level(level, FS));
        let s = sine(f, 48000);
        let z = vec![0.0; s.len()];
        let (l, r) = run(&mut cf, &s, &z);
        let h = s.len() / 2;
        (rms_db(&l[h..]) - rms_db(&s[h..]), rms_db(&r[h..]) - rms_db(&s[h..]))
    }

    #[test]
    fn hard_panned_input_leaks_low_passed_at_the_feed_level() {
        for (level, fc, feed) in [(CrossfeedLevel::Light, 650.0, 9.5), (CrossfeedLevel::Medium, 700.0, 6.0), (CrossfeedLevel::Strong, 700.0, 4.5)] {
            let g = CrossfeedParams::from_level(level, FS).amount;
            // Bass: the other ear gets the signal `feed` dB below the direct one.
            let (direct, leak) = panned(level, 60.0);
            assert!(((leak - direct) + feed).abs() < 0.3, "{level:?} 60 Hz: {direct} / {leak}");
            assert!((leak - 20.0 * g.log10()).abs() < 0.2);
            // Shape: a first-order low-pass at fc (−3 dB there, −6 dB/octave above).
            for f in [fc, 2000.0, 5000.0, 10000.0] {
                let ratio: f64 = f / fc;
                let want = 20.0 * g.log10() - 10.0 * (1.0 + ratio * ratio).log10();
                let (_, leak) = panned(level, f);
                assert!((leak - want).abs() < 1.0, "{level:?} {f} Hz: leak {leak}, want {want}");
            }
            // Treble stays in its own ear: > 20 dB separation at 5 kHz, direct path at unity.
            let (direct, leak) = panned(level, 5000.0);
            assert!(direct.abs() < 0.3 && leak < -20.0, "{level:?} 5 kHz: {direct} / {leak}");
        }
    }

    #[test]
    fn the_fed_signal_arrives_late() {
        // 100 Hz hard-panned: the leaked channel lags the direct one by ≈ 0.25–0.45 ms.
        let mut cf = Crossfeed::new(CrossfeedParams::from_level(CrossfeedLevel::Medium, FS));
        let s = sine(100.0, 48000);
        let (l, r) = run(&mut cf, &s, &vec![0.0; s.len()]);
        // phase via quadrature correlation over whole periods (the last 0.5 s = 50 periods)
        let phase = |v: &[f64]| {
            let (mut a, mut b) = (0.0, 0.0);
            for (i, x) in v.iter().enumerate().skip(24000) {
                let w = 2.0 * PI * 100.0 * i as f64 / FS;
                a += x * w.sin();
                b += x * w.cos();
            }
            b.atan2(a)
        };
        let lag_ms = (phase(&l) - phase(&r)) / (2.0 * PI * 100.0) * 1000.0;
        assert!((0.25..0.45).contains(&lag_ms), "lag {lag_ms} ms");
    }

    #[test]
    fn toggling_and_preset_changes_are_click_free() {
        let ramp = 480;
        let mut cf = Crossfeed::new(CrossfeedParams::OFF);
        assert!(cf.idle());
        let l = sine(300.0, 4800);
        let r: Vec<f64> = sine(300.0, 4800).iter().map(|v| -v).collect(); // worst case: pure side signal
        let mut out = Vec::new();
        let steps = [
            CrossfeedParams::from_level(CrossfeedLevel::Strong, FS),
            CrossfeedParams::from_level(CrossfeedLevel::Light, FS),
            CrossfeedParams::OFF,
        ];
        for p in steps {
            cf.set(p, ramp);
            out.extend(run(&mut cf, &l, &r).0);
        }
        // A 0.5-amplitude 300 Hz sine moves ≤ 0.0197 per sample; a click would be far above that.
        let max_step = out.windows(2).map(|w| (w[0] - w[1]).abs()).fold(0.0, f64::max);
        assert!(max_step < 0.03, "step {max_step}");
        assert!(cf.idle(), "off again after the ramp");
        // and bit-exact again
        let (mut a, mut b) = (0.123, -0.456);
        cf.process(&mut a, &mut b);
        assert_eq!((a, b), (0.123, -0.456));
    }
}
