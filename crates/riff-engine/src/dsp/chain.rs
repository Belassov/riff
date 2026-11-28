//! The smoothed DSP chain run by the output thread (no allocation, no locks).
//!
//! State changes (`set_*`) only set targets; `process` walks towards them with ~10 ms linear ramps:
//! - scalar gain = ReplayGain × correction headroom × EQ preamp × volume (one ramp),
//! - three filter stages in series — headphone correction (16 biquads), per-track auto-EQ (10) and
//!   the user EQ (10). Each crossfades coefficient changes (old and new banks run in parallel) and
//!   turns on/off with a wet/dry ramp; a fully dry stage is not computed at all.
//!
//! A soft limiter (transparent below −1 dBFS) is engaged only when the settings can push the signal
//! above full scale (RG/preamp boost or a positive EQ band). The corrections pre-attenuate by their
//! own max boost (headroom), so they never engage it on their own.

use super::eq::{Biquad, EqParams, FilterBank, MAX_CH};
use super::headphone::{HpParams, TrackCorr, HP_MAX};

const LIMIT_T: f64 = 0.891; // −1 dBFS knee

/// One crossfaded, wet/dry-ramped filter stage.
struct Stage<const N: usize> {
    bank: FilterBank<N>,
    old: FilterBank<N>,
    xfade_left: u32,
    mix_cur: f64,
    mix_target: f64,
    mix_step: f64,
    mix_left: u32,
}

impl<const N: usize> Stage<N> {
    fn new(coeffs: &[Biquad; N], active: bool) -> Self {
        let mut s = Stage {
            bank: FilterBank::default(),
            old: FilterBank::default(),
            xfade_left: 0,
            mix_cur: if active { 1.0 } else { 0.0 },
            mix_target: 0.0,
            mix_step: 0.0,
            mix_left: 0,
        };
        s.mix_target = s.mix_cur;
        s.bank.coeffs = *coeffs;
        s
    }

    fn set(&mut self, coeffs: &[Biquad; N], active: bool, ramp: u32) {
        let was_active = self.mix_cur > 0.0 || self.mix_left > 0;
        if *coeffs != self.bank.coeffs {
            if was_active {
                self.old = self.bank;
                self.xfade_left = ramp;
            } else {
                self.bank.reset();
            }
            self.bank.coeffs = *coeffs;
        }
        let mt = if active { 1.0 } else { 0.0 };
        if mt != self.mix_target {
            self.mix_target = mt;
            self.mix_left = ramp;
            self.mix_step = (mt - self.mix_cur) / ramp as f64;
        }
    }

    #[inline]
    fn idle(&self) -> bool {
        self.mix_left == 0 && self.mix_cur == 0.0
    }

    /// Advance the ramps by one frame → (wet mix, crossfade position).
    #[inline]
    fn tick(&mut self, ramp: u32) -> (f64, Option<f64>) {
        if self.mix_left > 0 {
            self.mix_left -= 1;
            self.mix_cur = if self.mix_left == 0 { self.mix_target } else { self.mix_cur + self.mix_step };
        }
        let xf = if self.xfade_left > 0 {
            self.xfade_left -= 1;
            Some(1.0 - self.xfade_left as f64 / ramp as f64)
        } else {
            None
        };
        (self.mix_cur, xf)
    }

    #[inline]
    fn run(&mut self, c: usize, x: f64, m: f64, xf: Option<f64>) -> f64 {
        if m <= 0.0 {
            return x;
        }
        let mut y = self.bank.process(c, x);
        if let Some(t) = xf {
            let yo = self.old.process(c, x);
            y = yo + (y - yo) * t;
        }
        x + (y - x) * m
    }
}

pub struct DspChain {
    ch: usize,
    ramp_len: u32,
    rg: f32,
    vol: f32,
    eq: EqParams,
    hp: HpParams,
    corr: TrackCorr,
    gain_cur: f64,
    gain_target: f64,
    gain_step: f64,
    gain_left: u32,
    hp_stage: Stage<HP_MAX>,
    auto_stage: Stage<10>,
    eq_stage: Stage<10>,
    limiter: bool,
}

impl DspChain {
    pub fn new(rate: u32, channels: usize, rg: f32, vol: f32, eq: EqParams) -> DspChain {
        Self::with_hp(rate, channels, rg, vol, eq, HpParams::OFF)
    }

    /// Like `new`, with the headphone correction already engaged (no fade-in).
    pub fn with_hp(rate: u32, channels: usize, rg: f32, vol: f32, eq: EqParams, hp: HpParams) -> DspChain {
        let eq_on = eq.enabled && !eq.is_flat();
        let mut c = DspChain {
            ch: channels.clamp(1, MAX_CH),
            ramp_len: (rate / 100).max(1),
            rg,
            vol,
            eq,
            hp,
            corr: TrackCorr::OFF,
            gain_cur: 1.0,
            gain_target: 1.0,
            gain_step: 0.0,
            gain_left: 0,
            hp_stage: Stage::new(&hp.coeffs, !hp.is_flat()),
            auto_stage: Stage::new(&TrackCorr::OFF.coeffs, false),
            eq_stage: Stage::new(&eq.coeffs, eq_on),
            limiter: false,
        };
        c.gain_cur = c.target_gain();
        c.gain_target = c.gain_cur;
        c.update_limiter();
        c
    }

    fn eq_active(&self) -> bool {
        self.eq.enabled && !self.eq.is_flat()
    }

    fn corr_active(&self) -> bool {
        !self.hp.is_flat() || !self.corr.auto_flat()
    }

    fn target_gain(&self) -> f64 {
        let pre = if self.eq.enabled { super::db_to_lin(self.eq.preamp_db) } else { 1.0 };
        let head = if self.corr_active() && self.corr.headroom_db != 0.0 { super::db_to_lin(self.corr.headroom_db) } else { 1.0 };
        self.rg as f64 * self.vol as f64 * pre as f64 * head as f64
    }

    fn update_limiter(&mut self) {
        let mut boost = self.target_gain();
        if self.eq_active() && self.eq.max_band_db > 0.0 {
            boost *= super::db_to_lin(self.eq.max_band_db) as f64;
        }
        if self.corr_active() && self.corr.peak_db > 1e-4 {
            boost *= super::db_to_lin(self.corr.peak_db) as f64;
        }
        self.limiter = boost > 1.0 + 1e-5;
    }

    fn retarget_gain(&mut self) {
        let t = self.target_gain();
        if t != self.gain_target || self.gain_left > 0 {
            self.gain_target = t;
            self.gain_left = self.ramp_len;
            self.gain_step = (t - self.gain_cur) / self.ramp_len as f64;
        }
        self.update_limiter();
    }

    pub fn set_rg(&mut self, rg: f32) {
        self.rg = rg;
        self.retarget_gain();
    }

    pub fn set_volume(&mut self, vol: f32) {
        self.vol = vol;
        self.retarget_gain();
    }

    pub fn set_eq(&mut self, eq: EqParams) {
        self.eq = eq;
        let on = self.eq_active();
        self.eq_stage.set(&eq.coeffs, on, self.ramp_len);
        self.retarget_gain();
    }

    /// Headphone correction (global). The controller sends a fresh `TrackCorr` with it (headroom).
    pub fn set_hp(&mut self, hp: HpParams) {
        self.hp = hp;
        self.hp_stage.set(&hp.coeffs, !hp.is_flat(), self.ramp_len);
        self.retarget_gain();
    }

    /// Per-track auto-EQ + combined headroom (at a track boundary or on a settings change).
    pub fn set_corr(&mut self, corr: TrackCorr) {
        self.corr = corr;
        self.auto_stage.set(&corr.coeffs, !corr.auto_flat(), self.ramp_len);
        self.retarget_gain();
    }

    /// True when `process` would leave samples untouched (all unity, nothing ramping).
    pub fn is_identity(&self) -> bool {
        self.gain_left == 0
            && self.gain_cur == 1.0
            && self.hp_stage.idle()
            && self.auto_stage.idle()
            && self.eq_stage.idle()
            && !self.limiter
    }

    /// Process interleaved frames in place.
    pub fn process(&mut self, buf: &mut [f32]) {
        if self.is_identity() {
            return;
        }
        let ch = self.ch;
        let ramp = self.ramp_len;
        for frame in buf.chunks_exact_mut(ch) {
            if self.gain_left > 0 {
                self.gain_left -= 1;
                self.gain_cur = if self.gain_left == 0 { self.gain_target } else { self.gain_cur + self.gain_step };
            }
            let (hm, hx) = self.hp_stage.tick(ramp);
            let (am, ax) = self.auto_stage.tick(ramp);
            let (em, ex) = self.eq_stage.tick(ramp);
            let g = self.gain_cur;
            for (c, s) in frame.iter_mut().enumerate() {
                let mut x = *s as f64 * g;
                x = self.hp_stage.run(c, x, hm, hx);
                x = self.auto_stage.run(c, x, am, ax);
                x = self.eq_stage.run(c, x, em, ex);
                if self.limiter {
                    let a = x.abs();
                    if a > LIMIT_T {
                        let y = LIMIT_T + (1.0 - LIMIT_T) * ((a - LIMIT_T) / (1.0 - LIMIT_T)).tanh();
                        x = y.copysign(x);
                    }
                }
                *s = x as f32;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::headphone::{correction, AutoEq};
    use riff_core::{EqState, PeqFilter, PeqKind};

    #[test]
    fn identity_is_bit_exact() {
        let mut d = DspChain::new(48000, 2, 1.0, 1.0, EqParams::OFF);
        assert!(d.is_identity());
        let mut b = vec![0.123_456_79f32, -0.987_654_3, 1.0, -1.0];
        let orig = b.clone();
        d.process(&mut b);
        assert_eq!(b, orig);
        // Flat corrections keep it bit-exact too.
        d.set_hp(HpParams::OFF);
        d.set_corr(TrackCorr::OFF);
        assert!(d.is_identity());
    }

    #[test]
    fn gain_ramps_without_jump() {
        let mut d = DspChain::new(48000, 1, 1.0, 1.0, EqParams::OFF);
        d.set_volume(0.0);
        let mut b = vec![1.0f32; 960];
        d.process(&mut b);
        // Ramp over 480 frames: first sample barely below 1, sample 480+ is 0.
        assert!(b[0] > 0.99 && b[0] < 1.0);
        assert!(b[240] > 0.4 && b[240] < 0.6);
        assert_eq!(b[500], 0.0);
        for w in b.windows(2) {
            assert!((w[0] - w[1]).abs() < 0.01);
        }
    }

    #[test]
    fn limiter_only_when_boosting() {
        let mut d = DspChain::new(48000, 1, 1.0, 0.5, EqParams::OFF);
        assert!(!d.limiter);
        let eq = EqState { enabled: true, preamp: 0.0, bands: vec![6.0; 10], preset: "x".into() };
        d.set_eq(EqParams::from_state(&eq, 48000));
        assert!(!d.limiter); // +6 dB EQ × 0.5 volume = unity: cannot clip
        d.set_volume(0.8);
        assert!(d.limiter);
        d.set_eq(EqParams::OFF);
        d.set_volume(0.5);
        d.set_rg(2.0);
        assert!(!d.limiter); // 2.0 × 0.5 = unity
        d.set_volume(1.0);
        assert!(d.limiter);
        let mut b = vec![0.9f32; 2000];
        d.process(&mut b);
        assert!(b[1999] <= 1.0 && b[1999] > 0.95); // 0.9 × 2 = 1.8 → soft-limited under full scale
        let mut q = vec![0.3f32; 2000];
        d.process(&mut q);
        assert!((q[1999] - 0.6).abs() < 1e-6); // below the knee: untouched
    }

    fn sine_peak(d: &mut DspChain, f: f64, fs: f64, amp: f64, frames: usize) -> f64 {
        let mut b: Vec<f32> = (0..frames).map(|n| ((2.0 * std::f64::consts::PI * f * n as f64 / fs).sin() * amp) as f32).collect();
        d.process(&mut b);
        b[frames / 2..].iter().fold(0f64, |m, v| m.max(v.abs() as f64))
    }

    #[test]
    fn headphone_stage_applies_curve_and_headroom() {
        let fs = 48000.0;
        let filters = [PeqFilter { kind: PeqKind::Peaking, freq_hz: 1000.0, q: 1.41, gain_db: 6.0 }];
        let hp = HpParams::from_filters(&filters, fs);
        let corr = correction(&hp, None, fs);
        let mut d = DspChain::new(48000, 1, 1.0, 1.0, EqParams::OFF);
        d.set_hp(hp);
        d.set_corr(corr);
        assert!(!d.limiter, "headroom compensates the boost: no limiter");
        // At 1 kHz: +6 dB filter − 6 dB headroom = unity; at 100 Hz: −6 dB.
        let at = |d: &mut DspChain, f| 20.0 * (sine_peak(d, f, fs, 0.5, 24000) / 0.5).log10();
        assert!(at(&mut d, 1000.0).abs() < 0.2);
        assert!((at(&mut d, 100.0) + 6.0).abs() < 0.3);
        // Turning it off ramps back to unity and becomes bit-exact identity again.
        d.set_hp(HpParams::OFF);
        d.set_corr(correction(&HpParams::OFF, None, fs));
        let mut b = vec![0.25f32; 2000];
        d.process(&mut b);
        assert!(d.is_identity());
        let mut c = vec![0.25f32; 16];
        d.process(&mut c);
        assert!(c.iter().all(|v| *v == 0.25));
    }

    #[test]
    fn stage_switch_is_click_free() {
        // Switching the auto-EQ mid-sine (very different curves) must not jump.
        let fs = 48000.0;
        let mut d = DspChain::new(48000, 1, 1.0, 1.0, EqParams::OFF);
        let mut a = AutoEq::default();
        a.bands_db[5] = 9.0;
        d.set_corr(correction(&HpParams::OFF, Some((&a, 1.0)), fs));
        let gen = |n: usize| ((2.0 * std::f64::consts::PI * 1000.0 * n as f64 / fs).sin() * 0.3) as f32;
        let mut b: Vec<f32> = (0..9600).map(gen).collect();
        d.process(&mut b[..4800]);
        let mut a2 = AutoEq::default();
        a2.bands_db[5] = -9.0;
        d.set_corr(correction(&HpParams::OFF, Some((&a2, 1.0)), fs));
        d.process(&mut b[4800..]);
        // Max sample-to-sample step of a 0.3-amplitude 1 kHz sine ≈ 0.04; allow small slack.
        let max_step = b[4000..6000].windows(2).map(|w| (w[0] - w[1]).abs()).fold(0f32, f32::max);
        assert!(max_step < 0.06, "step {max_step}");
    }
}

#[cfg(test)]
mod bench {
    use super::*;
    use crate::dsp::headphone::{bundled_profile, correction, scaled_filters, DEFAULT_PROFILE};

    /// `cargo test -p riff-engine --release dsp_chain_bench -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn dsp_chain_bench() {
        let fs = 192000.0;
        let p = bundled_profile(DEFAULT_PROFILE).unwrap();
        let hp = HpParams::from_filters(&scaled_filters(&p.eq, 1.0, 1.0), fs);
        let mut d = DspChain::new(192000, 2, 1.0, 0.5, EqParams::OFF);
        d.set_hp(hp);
        d.set_corr(correction(&hp, None, fs));
        let mut buf: Vec<f32> = (0..2 * 1920).map(|i| ((i * 7919) % 1000) as f32 / 1000.0 - 0.5).collect();
        let t = std::time::Instant::now();
        let blocks = 1000; // 10 s of 192 kHz stereo
        for _ in 0..blocks {
            d.process(&mut buf);
        }
        let el = t.elapsed().as_secs_f64();
        println!("hp chain: 10 s @ 192 kHz stereo in {:.1} ms → {:.2} % of one core", el * 1000.0, el / 10.0 * 100.0);
    }
}
