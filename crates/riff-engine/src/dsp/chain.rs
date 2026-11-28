//! The smoothed DSP chain run by the output thread (no allocation, no locks).
//!
//! State changes (`set_*`) only set targets; `process` walks towards them with ~10 ms linear ramps:
//! - scalar gain = ReplayGain × EQ preamp × volume (one ramp),
//! - EQ coefficient changes: old and new filter banks run in parallel and are crossfaded,
//! - EQ enable/disable: wet/dry mix ramp; when fully dry the EQ is not computed at all.
//!
//! A soft limiter (transparent below −1 dBFS) is engaged only when the settings can push the signal
//! above full scale (RG/preamp boost or a positive EQ band).

use super::eq::{EqBank, EqParams, MAX_CH};

const LIMIT_T: f64 = 0.891; // −1 dBFS knee

pub struct DspChain {
    ch: usize,
    ramp_len: u32,
    rg: f32,
    vol: f32,
    eq: EqParams,
    gain_cur: f64,
    gain_target: f64,
    gain_step: f64,
    gain_left: u32,
    bank: EqBank,
    old_bank: EqBank,
    xfade_left: u32,
    mix_cur: f64,
    mix_target: f64,
    mix_step: f64,
    mix_left: u32,
    limiter: bool,
}

impl DspChain {
    pub fn new(rate: u32, channels: usize, rg: f32, vol: f32, eq: EqParams) -> DspChain {
        let mut c = DspChain {
            ch: channels.clamp(1, MAX_CH),
            ramp_len: (rate / 100).max(1),
            rg,
            vol,
            eq,
            gain_cur: 1.0,
            gain_target: 1.0,
            gain_step: 0.0,
            gain_left: 0,
            bank: EqBank::default(),
            old_bank: EqBank::default(),
            xfade_left: 0,
            mix_cur: 0.0,
            mix_target: 0.0,
            mix_step: 0.0,
            mix_left: 0,
            limiter: false,
        };
        c.bank.coeffs = eq.coeffs;
        c.mix_cur = if c.eq_active() { 1.0 } else { 0.0 };
        c.mix_target = c.mix_cur;
        c.gain_cur = c.target_gain();
        c.gain_target = c.gain_cur;
        c.update_limiter();
        c
    }

    fn eq_active(&self) -> bool {
        self.eq.enabled && !self.eq.is_flat()
    }

    fn target_gain(&self) -> f64 {
        let pre = if self.eq.enabled { super::db_to_lin(self.eq.preamp_db) } else { 1.0 };
        self.rg as f64 * self.vol as f64 * pre as f64
    }

    fn update_limiter(&mut self) {
        let mut boost = self.target_gain();
        if self.eq_active() && self.eq.max_band_db > 0.0 {
            boost *= super::db_to_lin(self.eq.max_band_db) as f64;
        }
        self.limiter = boost > 1.0 + 1e-6;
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
        let was_active = self.mix_cur > 0.0 || self.mix_left > 0;
        let coeffs_changed = eq.coeffs != self.bank.coeffs;
        self.eq = eq;
        if coeffs_changed {
            if was_active {
                self.old_bank = self.bank;
                self.xfade_left = self.ramp_len;
            } else {
                self.bank.reset();
            }
            self.bank.coeffs = eq.coeffs;
        }
        let mt = if self.eq_active() { 1.0 } else { 0.0 };
        if mt != self.mix_target {
            self.mix_target = mt;
            self.mix_left = self.ramp_len;
            self.mix_step = (mt - self.mix_cur) / self.ramp_len as f64;
        }
        self.retarget_gain();
    }

    /// True when `process` would leave samples untouched (all unity, nothing ramping).
    pub fn is_identity(&self) -> bool {
        self.gain_left == 0
            && self.gain_cur == 1.0
            && self.mix_left == 0
            && self.mix_cur == 0.0
            && !self.limiter
    }

    /// Process interleaved frames in place.
    pub fn process(&mut self, buf: &mut [f32]) {
        if self.is_identity() {
            return;
        }
        let ch = self.ch;
        for frame in buf.chunks_exact_mut(ch) {
            if self.gain_left > 0 {
                self.gain_left -= 1;
                self.gain_cur = if self.gain_left == 0 { self.gain_target } else { self.gain_cur + self.gain_step };
            }
            if self.mix_left > 0 {
                self.mix_left -= 1;
                self.mix_cur = if self.mix_left == 0 { self.mix_target } else { self.mix_cur + self.mix_step };
            }
            let xf = if self.xfade_left > 0 {
                self.xfade_left -= 1;
                Some(1.0 - self.xfade_left as f64 / self.ramp_len as f64)
            } else {
                None
            };
            let g = self.gain_cur;
            let m = self.mix_cur;
            for (c, s) in frame.iter_mut().enumerate() {
                let mut x = *s as f64 * g;
                if m > 0.0 {
                    let mut y = self.bank.process(c, x);
                    if let Some(t) = xf {
                        let yo = self.old_bank.process(c, x);
                        y = yo + (y - yo) * t;
                    }
                    x += (y - x) * m;
                }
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
    use riff_core::EqState;

    #[test]
    fn identity_is_bit_exact() {
        let mut d = DspChain::new(48000, 2, 1.0, 1.0, EqParams::OFF);
        assert!(d.is_identity());
        let mut b = vec![0.123_456_79f32, -0.987_654_3, 1.0, -1.0];
        let orig = b.clone();
        d.process(&mut b);
        assert_eq!(b, orig);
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
}
