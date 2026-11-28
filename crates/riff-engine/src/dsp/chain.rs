//! The smoothed DSP chain run by the output thread (no allocation, no locks).
//!
//! State changes (`set_*`) only set targets; `process` walks towards them with ~10 ms linear ramps:
//! - scalar gain = ReplayGain × correction headroom × EQ preamp × volume (one ramp),
//! - three filter stages in series — headphone correction (16 biquads), per-track auto-EQ (10) and
//!   the user EQ (10). Each crossfades coefficient changes (old and new banks run in parallel) and
//!   turns on/off with a wet/dry ramp; a fully dry stage is not computed at all,
//! - headphone crossfeed (`crossfeed.rs`) right after the headphone correction — stereo only, its
//!   amount ramps; level-neutral (L + R preserved),
//! - the peak limiter (`limiter.rs`) and a final clamp: no sample ever leaves above ±1.0.
//!
//! Limiter mode. The chain knows the *true* peak gain of what it is running: scalar gain × the
//! maximum of the summed responses of the three filter banks (each parameter block carries its
//! bank's response on a dense grid, sampled off the audio thread — see `response.rs`). When that
//! is above 0 dB the limiter works with a soft knee from −1 dBFS; otherwise it is a hard threshold
//! at full scale, i.e. bit-transparent for every frame within ±1.0. While any ramp runs the soft
//! knee stays armed if it was (a mix of old and new settings can be louder than either).
//!
//! Robustness: a NaN / Inf that reaches a biquad would stay in its delay line forever (silent
//! channel until the stage is toggled). After every block the stages check their state and reset
//! themselves; non-finite output samples are zeroed.

use super::crossfeed::{Crossfeed, CrossfeedParams};
use super::eq::{Biquad, EqParams, FilterBank, MAX_CH};
use super::headphone::{HpParams, TrackCorr, HP_MAX};
use super::limiter::{Limiter, HARD_KNEE, SOFT_KNEE};
use super::response::peak_db;

/// One crossfaded, wet/dry-ramped filter stage.
struct Stage<const N: usize> {
    bank: FilterBank<N>,
    old: FilterBank<N>,
    /// Coefficients that arrived while a crossfade was running: they start their own crossfade
    /// when it ends (restarting it from the half-faded bank would jump).
    next: Option<[Biquad; N]>,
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
            next: None,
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
        let target = self.next.as_ref().unwrap_or(&self.bank.coeffs);
        if coeffs != target {
            if !was_active {
                self.bank.reset();
                self.bank.coeffs = *coeffs;
                self.next = None;
                self.xfade_left = 0;
            } else if self.xfade_left > 0 {
                self.next = Some(*coeffs); // the running crossfade finishes first (≤ 10 ms)
            } else {
                self.old = self.bank;
                self.xfade_left = ramp;
                self.bank.coeffs = *coeffs;
            }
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

    #[inline]
    fn ramping(&self) -> bool {
        self.mix_left > 0 || self.xfade_left > 0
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
            if self.xfade_left == 0 {
                // This frame is fully the new bank; a queued coefficient set starts fading in next.
                if let Some(n) = self.next.take() {
                    if n != self.bank.coeffs {
                        self.old = self.bank;
                        self.bank.coeffs = n;
                        self.xfade_left = ramp;
                        return (self.mix_cur, Some(0.0));
                    }
                }
            }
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
        } else if m >= 1.0 {
            return y; // steady state: exactly the bank's output
        }
        x + (y - x) * m
    }

    /// Self-heal after a block: reset the delay lines if anything non-finite got in.
    #[inline]
    fn heal(&mut self, ch: usize) -> bool {
        if self.idle() || (self.bank.state_is_finite(ch) && (self.xfade_left == 0 || self.old.state_is_finite(ch))) {
            return false;
        }
        self.bank.reset();
        self.old.reset();
        true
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
    xfeed: Crossfeed,
    lim: Limiter,
    /// Max of the summed filter responses (dB, ≥ 0) of the stages that are on.
    filters_peak_db: f32,
    /// The settings can exceed full scale (true combined gain > 0 dB).
    need_soft: bool,
    /// Soft knee in effect: `need_soft`, or it was needed before a change whose ramps still run.
    soft: bool,
    /// Blocks in which a stage had to be reset because of non-finite state (diagnostics / tests).
    healed: u32,
}

impl DspChain {
    pub fn new(rate: u32, channels: usize, rg: f32, vol: f32, eq: EqParams) -> DspChain {
        Self::with_hp(rate, channels, rg, vol, eq, HpParams::OFF)
    }

    /// Like `new`, with the headphone correction already engaged (no fade-in).
    pub fn with_hp(rate: u32, channels: usize, rg: f32, vol: f32, eq: EqParams, hp: HpParams) -> DspChain {
        Self::with_stages(rate, channels, rg, vol, eq, hp, CrossfeedParams::OFF)
    }

    /// Like `with_hp`, plus the crossfeed already engaged (ignored unless the device is stereo).
    pub fn with_stages(rate: u32, channels: usize, rg: f32, vol: f32, eq: EqParams, hp: HpParams, xfeed: CrossfeedParams) -> DspChain {
        let eq_on = eq.enabled && !eq.is_flat();
        let ch = channels.clamp(1, MAX_CH);
        let mut c = DspChain {
            ch,
            ramp_len: (rate / 100).max(1),
            rg: sane_gain(rg),
            vol: sane_gain(vol),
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
            xfeed: Crossfeed::new(if ch == 2 { xfeed } else { CrossfeedParams::OFF }),
            lim: Limiter::new(rate),
            filters_peak_db: 0.0,
            need_soft: false,
            soft: false,
            healed: 0,
        };
        c.gain_cur = c.target_gain();
        c.gain_target = c.gain_cur;
        c.update_filters_peak();
        c.soft = c.need_soft;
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

    /// A filter bank changed: the true peak of the banks in series (≈ 3 k additions, no alloc).
    fn update_filters_peak(&mut self) {
        let eq = if self.eq_active() { Some(&self.eq.resp) } else { None };
        // Never below 0 dB: the grid ends at 20 Hz / 20 kHz, a cut-only curve is flat beyond it.
        self.filters_peak_db = peak_db(&self.hp.resp, &self.corr.resp, eq).max(0.0);
        self.update_limiter();
    }

    fn update_limiter(&mut self) {
        let boost = self.target_gain() * super::db_to_lin(self.filters_peak_db) as f64;
        self.need_soft = boost > 1.0 + 1e-4;
        // Armed until the ramps of this change have finished (see `process`).
        self.soft = self.soft || self.need_soft;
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
        self.rg = sane_gain(rg);
        self.retarget_gain();
    }

    pub fn set_volume(&mut self, vol: f32) {
        self.vol = sane_gain(vol);
        self.retarget_gain();
    }

    pub fn set_eq(&mut self, eq: EqParams) {
        self.eq = eq;
        let on = self.eq_active();
        self.eq_stage.set(&eq.coeffs, on, self.ramp_len);
        self.update_filters_peak();
        self.retarget_gain();
    }

    /// Headphone correction (global). The controller sends a fresh `TrackCorr` with it (headroom).
    pub fn set_hp(&mut self, hp: HpParams) {
        self.hp = hp;
        self.hp_stage.set(&hp.coeffs, !hp.is_flat(), self.ramp_len);
        self.update_filters_peak();
        self.retarget_gain();
    }

    /// Per-track auto-EQ + combined headroom (at a track boundary or on a settings change).
    pub fn set_corr(&mut self, corr: TrackCorr) {
        self.corr = corr;
        self.auto_stage.set(&corr.coeffs, !corr.auto_flat(), self.ramp_len);
        self.update_filters_peak();
        self.retarget_gain();
    }

    /// Headphone crossfeed (stereo devices only; mono / multichannel keep it bypassed).
    pub fn set_crossfeed(&mut self, p: CrossfeedParams) {
        if self.ch == 2 {
            self.xfeed.set(p, self.ramp_len);
        }
    }

    /// True when `process` would leave samples untouched (all unity, nothing ramping).
    pub fn is_identity(&self) -> bool {
        self.gain_left == 0
            && self.gain_cur == 1.0
            && self.hp_stage.idle()
            && self.auto_stage.idle()
            && self.eq_stage.idle()
            && self.xfeed.idle()
            && !self.soft
            && self.lim.idle()
    }

    /// The settings can push the signal above full scale (true combined gain > 0 dB): the
    /// limiter works with its soft knee. False → hard threshold, transparent within ±1.0.
    pub fn soft_knee_needed(&self) -> bool {
        self.need_soft
    }

    /// True peak gain of the chain in dB: scalar gain × max of the summed filter responses.
    pub fn peak_gain_db(&self) -> f64 {
        20.0 * (self.target_gain() * super::db_to_lin(self.filters_peak_db) as f64).max(1e-12).log10()
    }

    /// Limiter gain reduction right now (dB ≤ 0).
    pub fn gain_reduction_db(&self) -> f64 {
        self.lim.reduction_db()
    }

    /// How many blocks needed a stage reset because of non-finite state.
    pub fn healed_blocks(&self) -> u32 {
        self.healed
    }

    fn ramping(&self) -> bool {
        self.gain_left > 0 || self.hp_stage.ramping() || self.auto_stage.ramping() || self.eq_stage.ramping() || self.xfeed.ramping()
    }

    /// Process interleaved frames in place.
    pub fn process(&mut self, buf: &mut [f32]) {
        if self.is_identity() {
            return;
        }
        let ch = self.ch;
        let ramp = self.ramp_len;
        let knee = if self.soft { SOFT_KNEE } else { HARD_KNEE };
        let mut y = [0f64; MAX_CH];
        for frame in buf.chunks_exact_mut(ch) {
            if self.gain_left > 0 {
                self.gain_left -= 1;
                self.gain_cur = if self.gain_left == 0 { self.gain_target } else { self.gain_cur + self.gain_step };
            }
            let (hm, hx) = self.hp_stage.tick(ramp);
            let (am, ax) = self.auto_stage.tick(ramp);
            let (em, ex) = self.eq_stage.tick(ramp);
            let g = self.gain_cur;
            if !self.xfeed.idle() {
                // Stereo with crossfeed: both channels pass the headphone stage first, then mix.
                let mut l = self.hp_stage.run(0, frame[0] as f64 * g, hm, hx);
                let mut r = self.hp_stage.run(1, frame[1] as f64 * g, hm, hx);
                self.xfeed.process(&mut l, &mut r);
                for (c, x) in [l, r].into_iter().enumerate() {
                    let x = self.auto_stage.run(c, x, am, ax);
                    y[c] = self.eq_stage.run(c, x, em, ex);
                }
            } else {
                for (c, s) in frame.iter().enumerate() {
                    let mut x = *s as f64 * g;
                    x = self.hp_stage.run(c, x, hm, hx);
                    x = self.auto_stage.run(c, x, am, ax);
                    y[c] = self.eq_stage.run(c, x, em, ex);
                }
            }
            // Linked peak limiter (non-finite values are ignored here and zeroed by the clamp below).
            let mut peak = 0f64;
            for v in &y[..ch] {
                let a = v.abs();
                if a > peak && a < f64::INFINITY {
                    peak = a;
                }
            }
            let lg = self.lim.gain(peak, knee);
            if lg < 1.0 {
                for (s, v) in frame.iter_mut().zip(&y) {
                    *s = clamp_unit((v * lg) as f32);
                }
            } else {
                for (s, v) in frame.iter_mut().zip(&y) {
                    *s = clamp_unit(*v as f32);
                }
            }
        }
        // Self-heal: non-finite filter state never clears on its own.
        let healed = self.hp_stage.heal(ch) | self.auto_stage.heal(ch) | self.eq_stage.heal(ch) | self.xfeed.heal();
        if !self.gain_cur.is_finite() {
            self.gain_cur = if self.gain_target.is_finite() { self.gain_target } else { 1.0 };
            self.gain_left = 0;
        }
        if healed {
            self.healed = self.healed.wrapping_add(1);
        }
        if self.soft && !self.need_soft && !self.ramping() {
            self.soft = false; // the change that disarmed the soft knee has finished ramping
        }
    }
}

/// A gain that came from outside (marker / command) must be a sane number.
fn sane_gain(g: f32) -> f32 {
    if g.is_finite() {
        g.clamp(0.0, 64.0)
    } else {
        1.0
    }
}

/// The hard safety at the very end: within ±1.0, NaN / Inf → 0. (`f32::clamp` would keep a NaN.)
#[inline]
fn clamp_unit(x: f32) -> f32 {
    if x.abs() <= 1.0 {
        x
    } else if x.is_finite() {
        1f32.copysign(x)
    } else {
        0.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::eq::{EqBank, EQ_PRESETS};
    use crate::dsp::headphone::{correction, AutoEq};
    use riff_core::{EqState, PeqFilter, PeqKind};

    fn eq_state(bands: &[f32; 10], preamp: f32) -> EqState {
        EqState { enabled: true, preamp, bands: bands.to_vec(), preset: "x".into() }
    }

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

    /// The soft knee is decided from the TRUE combined response, not the largest single band.
    #[test]
    fn soft_knee_follows_the_true_combined_gain() {
        let mut d = DspChain::new(48000, 1, 1.0, 0.5, EqParams::OFF);
        assert!(!d.soft_knee_needed());
        // Ten bands at +6 dB overlap to ≈ +9 dB: at half volume (−6 dB) this CAN clip. The old
        // decision (largest band × gain = unity) said it could not.
        d.set_eq(EqParams::from_state(&eq_state(&[6.0; 10], 0.0), 48000));
        assert!(d.peak_gain_db() > 1.5, "{}", d.peak_gain_db());
        assert!(d.soft_knee_needed());
        // A single +6 dB band really is +6 dB: with −6 dB of volume it is unity → no soft knee.
        let mut one = [0.0; 10];
        one[5] = 6.0;
        let mut d = DspChain::new(48000, 1, 1.0, crate::dsp::db_to_lin(-6.0), EqParams::from_state(&eq_state(&one, 0.0), 48000));
        assert!(d.peak_gain_db().abs() < 0.01, "{}", d.peak_gain_db());
        assert!(!d.soft_knee_needed());
        d.set_volume(0.8);
        assert!(d.soft_knee_needed());
        d.set_eq(EqParams::OFF);
        d.set_volume(0.5);
        d.set_rg(2.0);
        assert!(!d.soft_knee_needed()); // 2.0 × 0.5 = unity
        d.set_volume(1.0);
        assert!(d.soft_knee_needed());
        let mut b = vec![0.9f32; 4000];
        d.process(&mut b);
        assert!(b[3999] <= 1.0 && b[3999] > 0.95); // 0.9 × 2 = 1.8 → limited under full scale
        let mut d = DspChain::new(48000, 1, 2.0, 1.0, EqParams::OFF);
        let mut q = vec![0.3f32; 2000];
        d.process(&mut q);
        assert!(q.iter().all(|v| (*v - 0.6).abs() < 1e-6)); // below the knee: untouched
    }

    /// Every built-in preset with the preamp at +12 dB and full-scale input: nothing above 1.0,
    /// for worst-case material (full-scale square, noise, sines at the band centres).
    #[test]
    fn presets_at_plus_12_never_exceed_full_scale() {
        let fs = 48000u32;
        let mut seed = 0x9E37_79B9_7F4A_7C15u64;
        let mut noise = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed >> 40) as f32 / (1u64 << 23) as f32 - 1.0
        };
        let mut signals: Vec<(String, Vec<f32>)> = vec![
            ("square 55 Hz".into(), (0..fs as usize).map(|n| if (n / 436) % 2 == 0 { 1.0 } else { -1.0 }).collect()),
            ("noise".into(), (0..fs as usize).map(|_| noise()).collect()),
        ];
        for f in crate::dsp::EQ_FREQS {
            signals.push((format!("sine {f} Hz"), (0..fs as usize).map(|n| (2.0 * std::f64::consts::PI * f * n as f64 / fs as f64).sin() as f32).collect()));
        }
        for (name, bands) in EQ_PRESETS {
            for (sig, x) in &signals {
                let mut d = DspChain::new(fs, 2, 1.0, 1.0, EqParams::from_state(&eq_state(bands, 12.0), fs));
                assert!(d.soft_knee_needed(), "{name}");
                let mut b: Vec<f32> = x.iter().flat_map(|v| [*v, -*v]).collect();
                for block in b.chunks_mut(960) {
                    d.process(block);
                }
                let max = b.iter().fold(0f32, |m, v| m.max(v.abs()));
                assert!(max <= 1.0, "{name} / {sig}: peak {max}");
                assert!(b.iter().all(|v| v.is_finite()));
                assert!(max > 0.5, "{name} / {sig}: limited far too much ({max})");
            }
        }
        // … and the same through a mid-ramp settings change (preset switch + volume jump).
        let mut d = DspChain::new(fs, 1, 1.0, 1.0, EqParams::from_state(&eq_state(&EQ_PRESETS[3].1, 12.0), fs));
        let mut b = signals[0].1.clone();
        for (i, block) in b.chunks_mut(480).enumerate() {
            match i % 4 {
                1 => d.set_eq(EqParams::from_state(&eq_state(&EQ_PRESETS[4].1, 12.0), fs)),
                2 => d.set_volume(0.3),
                3 => {
                    d.set_volume(1.0);
                    d.set_eq(EqParams::from_state(&eq_state(&EQ_PRESETS[3].1, 12.0), fs));
                }
                _ => {}
            }
            d.process(block);
        }
        assert!(b.iter().all(|v| v.abs() <= 1.0));
    }

    /// Total gain ≤ 0 dB → the limiter is a bit-exact passthrough: the output is exactly what
    /// gain + filters produce (compared with an independent reference run of the same bank).
    #[test]
    fn limiter_is_bit_transparent_when_gain_is_at_most_unity() {
        let fs = 48000u32;
        // 0.9: the filters' start-up transient must stay within full scale too
        let x: Vec<f32> = (0..fs as usize).map(|n| ((2.0 * std::f64::consts::PI * 997.0 * n as f64 / fs as f64).sin() * 0.9) as f32).collect();
        // gain only
        let mut d = DspChain::new(fs, 1, 1.0, 0.5, EqParams::OFF);
        let mut b = x.clone();
        d.process(&mut b);
        assert!(!d.soft_knee_needed() && d.gain_reduction_db() == 0.0);
        assert!(b.iter().zip(&x).all(|(o, i)| *o == (*i as f64 * 0.5) as f32));
        // every preset, preamp = −(true peak of its curve): unity at the loudest frequency
        for (name, bands) in EQ_PRESETS {
            let flat = EqParams::from_state(&eq_state(bands, 0.0), fs);
            let pre = -(flat.max_db().max(0.0) * 100.0).ceil() / 100.0;
            let p = EqParams::from_state(&eq_state(bands, pre), fs);
            let mut d = DspChain::new(fs, 1, 1.0, 1.0, p);
            assert!(!d.soft_knee_needed(), "{name}: peak gain {} dB", d.peak_gain_db());
            assert!(d.peak_gain_db() < 1e-3 && d.peak_gain_db() > -0.011, "{name}: {}", d.peak_gain_db());
            let mut b = x.clone();
            for block in b.chunks_mut(441) {
                d.process(block);
            }
            assert_eq!(d.gain_reduction_db(), 0.0, "{name}: the limiter worked");
            if p.is_flat() {
                assert_eq!(b, x, "{name}");
                continue;
            }
            let mut bank = EqBank::default();
            bank.coeffs = p.coeffs;
            let g = crate::dsp::db_to_lin(p.preamp_db) as f64;
            for (n, (o, i)) in b.iter().zip(&x).enumerate() {
                let want = bank.process(0, *i as f64 * g) as f32;
                assert_eq!(*o, want, "{name}: sample {n}");
            }
        }
    }

    /// The measured numbers of the audit: full-scale sine, preamp = −(largest band). The old
    /// decision left the limiter off and the converter hard-clipped up to +1.39 dB.
    #[test]
    fn preset_overshoot_is_limited_not_clipped() {
        let fs = 48000u32;
        for (name, bands) in EQ_PRESETS {
            let max_band = bands.iter().copied().fold(0f32, f32::max);
            let p = EqParams::from_state(&eq_state(bands, -max_band), fs);
            let over = p.max_db() - max_band; // what the single-band estimate missed
            let d = DspChain::new(fs, 1, 1.0, 1.0, p);
            assert_eq!(d.soft_knee_needed(), over > 0.001, "{name}: overshoot {over:.2} dB");
            if *name == "Vocal" {
                assert!((over - 1.39).abs() < 0.05, "Vocal overshoot {over}");
            }
        }
    }

    #[test]
    fn soft_knee_stays_armed_until_the_ramp_has_finished() {
        // ReplayGain +6 dB, then the volume is cut to half: the gain is still above unity while
        // it ramps down — the old code switched the limiter off at once (1.898 peaks, hard clip).
        let mut d = DspChain::new(48000, 1, 2.0, 1.0, EqParams::OFF);
        assert!(d.soft_knee_needed());
        d.set_volume(0.5);
        assert!(!d.soft_knee_needed());
        assert!(d.soft, "armed while the gain ramps");
        let mut b = vec![0.95f32; 2400];
        d.process(&mut b[..240]);
        assert!(d.soft, "still ramping (10 ms = 480 frames)");
        d.process(&mut b[240..]);
        assert!(!d.soft, "ramp finished → disarmed");
        assert!(b.iter().all(|v| *v <= 1.0), "peak {}", b.iter().fold(0f32, |m, v| m.max(*v)));
        // steady state afterwards: 0.95 × 1.0 once the limiter has released
        let mut c = vec![0.95f32; 48000 * 3];
        d.process(&mut c);
        assert_eq!(*c.last().unwrap(), 0.95);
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
        assert!(!d.soft_knee_needed(), "headroom compensates the boost: no soft knee ({} dB)", d.peak_gain_db());
        // At 1 kHz: +6 dB filter − 6 dB headroom = unity; at 100 Hz: −6 dB.
        let at = |d: &mut DspChain, f| 20.0 * (sine_peak(d, f, fs, 0.5, 24000) / 0.5).log10();
        assert!(at(&mut d, 1000.0).abs() < 0.2);
        assert!((at(&mut d, 100.0) + 6.0).abs() < 0.3);
        // The user EQ on top of the correction is counted in full: +4 dB where the headphone
        // curve is at its (compensated) maximum → +4 dB total → soft knee.
        let mut one = [0.0; 10];
        one[5] = 4.0;
        d.set_eq(EqParams::from_state(&eq_state(&one, 0.0), 48000));
        assert!((d.peak_gain_db() - 4.0).abs() < 0.1, "{}", d.peak_gain_db());
        assert!(d.soft_knee_needed());
        // … a user-EQ cut at the same place cancels the headphone boost instead: the true peak
        // of the sum is what counts, not the sum of the stages' own peaks.
        one[5] = -6.0;
        d.set_eq(EqParams::from_state(&eq_state(&one, 0.0), 48000));
        assert!(!d.soft_knee_needed(), "{}", d.peak_gain_db());
        d.set_eq(EqParams::OFF);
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
        // Switching the auto-EQ mid-sine (very different curves) must not jump — also when the
        // next change arrives while the first crossfade is still running.
        let fs = 48000.0;
        let band = |db: f32| {
            let mut a = AutoEq::default();
            a.bands_db[5] = db;
            correction(&HpParams::OFF, Some((&a, 1.0)), fs)
        };
        let mut d = DspChain::new(48000, 1, 1.0, 1.0, EqParams::OFF);
        d.set_corr(band(9.0));
        let gen = |n: usize| ((2.0 * std::f64::consts::PI * 1000.0 * n as f64 / fs).sin() * 0.3) as f32;
        let mut b: Vec<f32> = (0..9600).map(gen).collect();
        d.process(&mut b[..4800]);
        d.set_corr(band(-9.0));
        d.process(&mut b[4800..5000]); // 200 of the 480 crossfade frames
        d.set_corr(band(3.0)); // queued: starts when the running crossfade ends
        d.process(&mut b[5000..5100]);
        d.set_corr(band(-3.0)); // replaces the queued one
        d.process(&mut b[5100..]);
        // Max sample-to-sample step of a 0.3-amplitude 1 kHz sine ≈ 0.04; allow small slack.
        let max_step = b[4000..7000].windows(2).map(|w| (w[0] - w[1]).abs()).fold(0f32, f32::max);
        assert!(max_step < 0.06, "step {max_step}");
        // settles on the last request: −3 dB band − 0 headroom
        let tail = b[9000..].iter().fold(0f32, |m, v| m.max(v.abs()));
        assert!((20.0 * (tail / 0.3).log10() + 3.0).abs() < 0.1, "{tail}");
    }

    /// One NaN / Inf sample must not silence the channel: the block that contains it comes out
    /// finite, and the next block is clean audio again.
    #[test]
    fn non_finite_input_self_heals() {
        let fs = 48000u32;
        // 480 stereo frames of a 440 Hz sine starting at frame `n`; `poison` = (index, value).
        fn block(d: &mut DspChain, n: &mut usize, poison: Option<(usize, f32)>) -> Vec<f32> {
            let sine = |i: usize| ((2.0 * std::f64::consts::PI * 440.0 * i as f64 / 48000.0).sin() * 0.25) as f32;
            let mut b: Vec<f32> = (*n..*n + 480).flat_map(|i| [sine(i), sine(i)]).collect();
            *n += 480;
            if let Some((k, v)) = poison {
                b[k] = v;
            }
            d.process(&mut b);
            b
        }
        for poison in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let eq = EqParams::from_state(&eq_state(&[3.0; 10], 0.0), fs);
            let hp = HpParams::from_filters(&[PeqFilter { kind: PeqKind::LowShelf, freq_hz: 105.0, q: 0.7, gain_db: 4.0 }], fs as f64);
            let mut d = DspChain::with_stages(fs, 2, 1.0, 0.5, eq, hp, CrossfeedParams::from_level(riff_core::CrossfeedLevel::Medium, fs as f64));
            d.set_corr(correction(&hp, None, fs as f64));
            let mut clean = DspChain::with_stages(fs, 2, 1.0, 0.5, eq, hp, CrossfeedParams::from_level(riff_core::CrossfeedLevel::Medium, fs as f64));
            clean.set_corr(correction(&hp, None, fs as f64));
            let mut n = 0usize;
            for _ in 0..10 {
                block(&mut d, &mut n, None);
            }
            let bad = block(&mut d, &mut n, Some((200, poison))); // left channel only
            assert!(bad.iter().all(|v| v.is_finite() && v.abs() <= 1.0), "{poison}: the poisoned block leaked");
            assert!(d.healed_blocks() >= 1, "{poison}: no reset happened");
            let next = block(&mut d, &mut n, None);
            assert!(next.iter().all(|v| v.is_finite()), "{poison}: next block not clean");
            assert!(next.iter().step_by(2).fold(0f32, |m, v| m.max(v.abs())) > 0.05, "{poison}: no audio in the next block");
            // … and it is the right audio again (the filters restarted from zero state: compare
            // once they have settled, 0.5 s later, with a chain that never saw the poison).
            for _ in 0..50 {
                block(&mut d, &mut n, None);
            }
            let healed = block(&mut d, &mut n, None);
            let mut n = 0usize;
            for _ in 0..62 {
                block(&mut clean, &mut n, None);
            }
            let want = block(&mut clean, &mut n, None);
            for (a, b) in healed.iter().zip(&want) {
                assert!((a - b).abs() < 2e-3, "{poison}: {a} vs {b}");
            }
            assert!(healed.iter().step_by(2).fold(0f32, |m, v| m.max(v.abs())) > 0.1, "{poison}: left channel stayed silent");
        }
        // A non-finite gain from a marker / command is ignored as well.
        let mut d = DspChain::new(fs, 1, f32::NAN, 0.5, EqParams::OFF);
        d.set_rg(f32::INFINITY);
        d.set_volume(f32::NAN);
        let mut b = vec![0.5f32; 2000];
        d.process(&mut b);
        assert!(b.iter().all(|v| v.is_finite()));
    }
}

#[cfg(test)]
mod crossfeed_tests {
    use super::*;
    use riff_core::CrossfeedLevel;

    fn stereo(n: usize) -> Vec<f32> {
        // L: 220 Hz, R: silence (hard-panned)
        (0..n).flat_map(|i| [((2.0 * std::f64::consts::PI * 220.0 * i as f64 / 48000.0).sin() * 0.5) as f32, 0.0]).collect()
    }

    #[test]
    fn crossfeed_stage_in_chain() {
        let p = CrossfeedParams::from_level(CrossfeedLevel::Strong, 48000.0);
        let mut d = DspChain::new(48000, 2, 1.0, 1.0, EqParams::OFF);
        assert!(d.is_identity());
        d.set_crossfeed(p);
        assert!(!d.is_identity() && !d.soft_knee_needed(), "active, but no soft knee / headroom needed");
        let src = stereo(48000);
        let mut b = src.clone();
        d.process(&mut b);
        // After the 10 ms fade-in the right channel carries the leak; L + R is untouched throughout.
        let leak = b[48000..].as_chunks::<2>().0.iter().map(|f| f[1].abs()).fold(0f32, f32::max);
        assert!(leak > 0.15 && leak < 0.2, "leak peak {leak}"); // 0.5 × g(0.373) × |LP(220 Hz)|
        for (o, i) in b.as_chunks::<2>().0.iter().zip(src.as_chunks::<2>().0) {
            assert!(((o[0] + o[1]) - (i[0] + i[1])).abs() < 1e-6);
        }
        // The fade-in itself does not jump.
        let right: Vec<f32> = b[..2000].as_chunks::<2>().0.iter().map(|f| f[1]).collect();
        let step = right.windows(2).map(|w| (w[0] - w[1]).abs()).fold(0f32, f32::max);
        assert!(step < 0.01, "step {step}");
        // Off → fades out and the chain is bit-exact again.
        d.set_crossfeed(CrossfeedParams::OFF);
        let mut c = src[..4000].to_vec();
        d.process(&mut c);
        assert!(d.is_identity());
        let mut e = src[..64].to_vec();
        d.process(&mut e);
        assert_eq!(e, src[..64]);
    }

    /// The crossfeed's documented worst case — full-scale L / R in quadrature near the cut-off —
    /// grows a channel by up to ≈ 0.8 dB. It used to be hard-clipped by the converter; now the
    /// limiter's hard threshold catches it (and normal material is not touched at all).
    #[test]
    fn crossfeed_worst_case_is_limited_to_full_scale() {
        let fs = 48000.0;
        let p = CrossfeedParams::from_level(CrossfeedLevel::Strong, fs);
        let mut d = DspChain::with_stages(48000, 2, 1.0, 1.0, EqParams::OFF, HpParams::OFF, p);
        let w = 2.0 * std::f64::consts::PI * 700.0 / fs;
        let src: Vec<f32> = (0..48000).flat_map(|i| [(w * i as f64).sin() as f32, (w * i as f64).cos() as f32]).collect();
        // without the limiter this content peaks above full scale …
        let mut raw = Crossfeed::new(p);
        let over = src.as_chunks::<2>().0.iter().fold(0f64, |m, f| {
            let (mut l, mut r) = (f[0] as f64, f[1] as f64);
            raw.process(&mut l, &mut r);
            m.max(l.abs()).max(r.abs())
        });
        assert!(over > 1.05 && over < 1.12, "worst case {over}");
        // … the chain keeps it within ±1.0
        let mut b = src;
        d.process(&mut b);
        assert!(b.iter().all(|v| v.abs() <= 1.0));
        assert!(d.gain_reduction_db() < -0.3);
    }

    #[test]
    fn crossfeed_is_bypassed_for_mono_and_multichannel() {
        let p = CrossfeedParams::from_level(CrossfeedLevel::Strong, 48000.0);
        for ch in [1usize, 6] {
            let mut d = DspChain::with_stages(48000, ch, 1.0, 1.0, EqParams::OFF, HpParams::OFF, p);
            d.set_crossfeed(p);
            assert!(d.is_identity(), "{ch} channels");
            let src: Vec<f32> = (0..ch * 64).map(|i| (i % 13) as f32 / 13.0 - 0.5).collect();
            let mut b = src.clone();
            d.process(&mut b);
            assert_eq!(b, src);
        }
        // stereo created with it engaged: active from the first sample
        let d = DspChain::with_stages(48000, 2, 1.0, 1.0, EqParams::OFF, HpParams::OFF, p);
        assert!(!d.is_identity());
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
        // the same with crossfeed on top → the difference is the crossfeed's cost
        d.set_crossfeed(CrossfeedParams::from_level(riff_core::CrossfeedLevel::Medium, fs));
        let t = std::time::Instant::now();
        for _ in 0..blocks {
            d.process(&mut buf);
        }
        let el2 = t.elapsed().as_secs_f64();
        println!("hp chain + crossfeed: {:.1} ms → {:.2} % (crossfeed {:+.3} %)", el2 * 1000.0, el2 / 10.0 * 100.0, (el2 - el) / 10.0 * 100.0);
        // crossfeed alone (volume at 0.5 keeps the gain path busy like a typical session)
        let mut d = DspChain::new(192000, 2, 1.0, 0.5, EqParams::OFF);
        let t = std::time::Instant::now();
        for _ in 0..blocks {
            d.process(&mut buf);
        }
        let base = t.elapsed().as_secs_f64();
        d.set_crossfeed(CrossfeedParams::from_level(riff_core::CrossfeedLevel::Medium, fs));
        let t = std::time::Instant::now();
        for _ in 0..blocks {
            d.process(&mut buf);
        }
        let with = t.elapsed().as_secs_f64();
        println!("gain only: {:.2} %, gain + crossfeed: {:.2} % of one core (10 s @ 192 kHz stereo)", base / 10.0 * 100.0, with / 10.0 * 100.0);
    }

    /// Cost of the limiter path and of the per-change peak evaluation.
    /// `cargo test -p riff-engine --release limiter_bench -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn limiter_bench() {
        let fs = 192000u32;
        let blocks = 1000; // 10 s of 192 kHz stereo
        let run = |d: &mut DspChain, amp: f32| {
            let mut buf: Vec<f32> = (0..2 * 1920).map(|i| (((i * 7919) % 1000) as f32 / 500.0 - 1.0) * amp).collect();
            let src = buf.clone();
            let t = std::time::Instant::now();
            for _ in 0..blocks {
                buf.copy_from_slice(&src);
                d.process(&mut buf);
            }
            t.elapsed().as_secs_f64() / 10.0 * 100.0
        };
        // gain only, signal far below the threshold: limiter = one compare per frame
        let mut d = DspChain::new(fs, 2, 1.0, 0.5, EqParams::OFF);
        println!("gain + idle limiter (hard threshold): {:.3} % of one core", run(&mut d, 1.0));
        // +6 dB: soft knee, the limiter is working on every crest
        let mut d = DspChain::new(fs, 2, 2.0, 1.0, EqParams::OFF);
        println!("gain + working limiter (soft knee, +6 dB over): {:.3} %", run(&mut d, 1.0));
        // user EQ preset at +12 dB preamp: 10 biquads + working limiter
        let eq = riff_core::EqState { enabled: true, preamp: 12.0, bands: crate::dsp::EQ_PRESETS[1].1.to_vec(), preset: "Rock".into() };
        let p = EqParams::from_state(&eq, fs);
        let mut d = DspChain::new(fs, 2, 1.0, 1.0, p);
        println!("EQ (Rock, +12 dB preamp) + working limiter: {:.3} %", run(&mut d, 1.0));
        let mut d = DspChain::new(fs, 2, 1.0, 1.0, EqParams::from_state(&riff_core::EqState { preamp: -6.0, ..eq.clone() }, fs));
        println!("EQ (Rock, −6 dB preamp), limiter idle: {:.3} %", run(&mut d, 1.0));
        // the limiter stage by itself (one call per frame), idle and working on every frame
        let frames = fs as usize * 10;
        let mut l = Limiter::new(fs);
        let t = std::time::Instant::now();
        let mut acc = 0.0;
        for i in 0..frames {
            acc += l.gain(std::hint::black_box(0.4 + (i % 7) as f64 * 0.05), HARD_KNEE);
        }
        println!("limiter stage alone, idle: {:.3} % of one core ({acc:.0})", t.elapsed().as_secs_f64() / 10.0 * 100.0);
        let t = std::time::Instant::now();
        for i in 0..frames {
            acc += l.gain(std::hint::black_box(0.8 + (i % 7) as f64 * 0.2), SOFT_KNEE);
        }
        println!("limiter stage alone, soft knee, over on most frames: {:.3} % ({acc:.0})", t.elapsed().as_secs_f64() / 10.0 * 100.0);
        // parameter change: building the block (controller thread) and applying it (audio thread)
        let t = std::time::Instant::now();
        let n = 2000;
        for i in 0..n {
            let mut e = eq.clone();
            e.bands[5] = (i % 12) as f32;
            std::hint::black_box(EqParams::from_state(&e, fs));
        }
        println!("EqParams::from_state (controller thread, incl. response grid): {:.1} µs", t.elapsed().as_secs_f64() * 1e6 / n as f64);
        let a = EqParams::from_state(&eq, fs);
        let b = EqParams::from_state(&riff_core::EqState { preamp: 3.0, ..eq.clone() }, fs);
        let t = std::time::Instant::now();
        for i in 0..n {
            d.set_eq(if i % 2 == 0 { a } else { b });
        }
        println!("DspChain::set_eq (audio thread: combined peak of 3 banks): {:.2} µs", t.elapsed().as_secs_f64() * 1e6 / n as f64);
    }
}
