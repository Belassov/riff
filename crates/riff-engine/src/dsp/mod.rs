//! DSP: everything between decoded samples and the device sample format.
//!
//! Order (applied per frame in the output thread, see `render.rs`):
//!   ReplayGain gain → headphone correction (parametric) → per-track auto-EQ (10-band) → user
//!   10-band EQ (+ preamp) → volume → soft limiter (only when boost is possible) → transport fade
//!   (pause/seek) → convert/dither to the device format.
//! All scalar gains (RG × correction headroom × EQ preamp × volume) are merged into one value
//! ramped over ~10 ms; every filter stage crossfades coefficient changes over ~10 ms and turns
//! on/off with a 10 ms wet/dry ramp, so no parameter change can click. When every stage is unity
//! the chain is skipped entirely — that is what keeps exclusive mode bit-perfect.

pub mod chain;
pub mod convert;
pub mod eq;
pub mod headphone;

pub use chain::DspChain;
pub use convert::{Converter, SampleFormat};
pub use eq::{EqParams, EQ_FREQS, EQ_PRESETS};
pub use headphone::{parse_apo, parse_autoeq_csv, AutoEq, HpParams, TrackCorr};
pub use riff_core::{ParametricEq, PeqFilter, PeqKind};

use riff_core::ReplayGainMode;

/// Perceptual volume curve: UI slider 0..1 → linear gain. Cubic taper (≈ 60·log10(v) dB):
/// 0.5 → −18 dB, 0.25 → −36 dB, 0.1 → −60 dB. 1.0 is exactly unity (bit-perfect friendly).
pub fn volume_gain(v: f32, muted: bool) -> f32 {
    if muted || v <= 0.0 {
        0.0
    } else if v >= 1.0 {
        1.0
    } else {
        v * v * v
    }
}

pub fn db_to_lin(db: f32) -> f32 {
    10f32.powf(db / 20.0)
}

/// ReplayGain values of one track (dB gains, linear peaks).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct RgInfo {
    pub track_gain: Option<f32>,
    pub album_gain: Option<f32>,
    pub track_peak: Option<f32>,
    pub album_peak: Option<f32>,
}

/// Linear ReplayGain factor.
///
/// - `Track` uses track gain (falls back to album), `Album` the reverse, `Auto` = track gain while
///   shuffling, album gain otherwise.
/// - `preamp_db` applies to tagged files; files without any gain tag get `no_tags_preamp_db`
///   instead (foobar2000's "preamp without RG info"; 0 dB = untouched, bit-perfect friendly).
/// - `prevent_clip` caps the gain at 1/peak so the loudest sample never exceeds full scale.
pub fn replaygain_gain(
    mode: ReplayGainMode,
    preamp_db: f32,
    no_tags_preamp_db: f32,
    prevent_clip: bool,
    rg: &RgInfo,
    shuffle: bool,
) -> f32 {
    let use_album = match mode {
        ReplayGainMode::Off => return 1.0,
        ReplayGainMode::Track => false,
        ReplayGainMode::Album => true,
        ReplayGainMode::Auto => !shuffle,
    };
    let (gain, peak) = if use_album {
        (rg.album_gain.or(rg.track_gain), if rg.album_gain.is_some() { rg.album_peak } else { rg.track_peak })
    } else {
        (rg.track_gain.or(rg.album_gain), if rg.track_gain.is_some() { rg.track_peak } else { rg.album_peak })
    };
    let db = match gain {
        Some(g) if g.is_finite() => g + preamp_db,
        _ => no_tags_preamp_db,
    };
    if db == 0.0 {
        return 1.0;
    }
    let mut lin = db_to_lin(db.clamp(-60.0, 24.0));
    if prevent_clip {
        // Untagged files rarely carry a peak; with none known the soft limiter guards a boost.
        let peak = peak.or(rg.track_peak).or(rg.album_peak);
        if let Some(p) = peak.filter(|p| p.is_finite() && *p > 0.0) {
            lin = lin.min(1.0 / p);
        }
    }
    lin
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn volume_curve() {
        assert_eq!(volume_gain(1.0, false), 1.0);
        assert_eq!(volume_gain(0.0, false), 0.0);
        assert_eq!(volume_gain(0.8, true), 0.0);
        let db = |v: f32| 20.0 * volume_gain(v, false).log10();
        assert!((db(0.5) + 18.06).abs() < 0.1);
        assert!((db(0.1) + 60.0).abs() < 0.1);
        // Monotonic.
        let mut last = -1.0;
        for i in 0..=100 {
            let g = volume_gain(i as f32 / 100.0, false);
            assert!(g >= last);
            last = g;
        }
    }

    #[test]
    fn rg_math() {
        let rg = RgInfo { track_gain: Some(-8.0), album_gain: Some(-6.0), track_peak: Some(0.9), album_peak: Some(1.0) };
        let db = |x: f32| 20.0 * x.log10();
        let g = |m, pre, clip, rg: &RgInfo, sh| replaygain_gain(m, pre, 0.0, clip, rg, sh);
        assert_eq!(g(ReplayGainMode::Off, 0.0, true, &rg, false), 1.0);
        assert!((db(g(ReplayGainMode::Track, 0.0, true, &rg, false)) + 8.0).abs() < 1e-3);
        assert!((db(g(ReplayGainMode::Album, 0.0, true, &rg, false)) + 6.0).abs() < 1e-3);
        assert!((db(g(ReplayGainMode::Auto, 0.0, true, &rg, true)) + 8.0).abs() < 1e-3);
        assert!((db(g(ReplayGainMode::Auto, 0.0, true, &rg, false)) + 6.0).abs() < 1e-3);
        // Preamp +10 on album (-6) = +4 dB, but peak 1.0 → clamp to 0 dB.
        assert!((g(ReplayGainMode::Album, 10.0, true, &rg, false) - 1.0).abs() < 1e-6);
        // Without prevent-clip the boost goes through.
        assert!((db(g(ReplayGainMode::Album, 10.0, false, &rg, false)) - 4.0).abs() < 1e-3);
        // Track +10 dB preamp → +2 dB wanted, peak 0.9 caps at 1/0.9 (+0.915 dB).
        assert!((g(ReplayGainMode::Track, 10.0, true, &rg, false) - 1.0 / 0.9).abs() < 1e-5);
        // Fallback: album mode with only track tags.
        let t = RgInfo { track_gain: Some(-3.0), ..Default::default() };
        assert!((db(g(ReplayGainMode::Album, 0.0, true, &t, false)) + 3.0).abs() < 1e-3);
        // Untagged → the tagged-file preamp does not apply.
        assert_eq!(g(ReplayGainMode::Album, 6.0, true, &RgInfo::default(), false), 1.0);
    }

    #[test]
    fn rg_preamp_for_untagged_files() {
        let none = RgInfo::default();
        let db = |x: f32| 20.0 * x.log10();
        // −6 dB for files without RG info; tagged files ignore it.
        assert!((db(replaygain_gain(ReplayGainMode::Album, 0.0, -6.0, true, &none, false)) + 6.0).abs() < 1e-3);
        let tagged = RgInfo { album_gain: Some(-3.0), ..Default::default() };
        assert!((db(replaygain_gain(ReplayGainMode::Album, 0.0, -6.0, true, &tagged, false)) + 3.0).abs() < 1e-3);
        // RG off → never applied.
        assert_eq!(replaygain_gain(ReplayGainMode::Off, 0.0, -6.0, true, &none, false), 1.0);
        // A boost for untagged files still honours a known peak.
        let peak_only = RgInfo { track_peak: Some(0.5), ..Default::default() };
        assert!((replaygain_gain(ReplayGainMode::Track, 0.0, 12.0, true, &peak_only, false) - 2.0).abs() < 1e-5);
        // 0 dB is exact unity (bit-perfect friendly), NaN gains are ignored.
        let nan = RgInfo { track_gain: Some(f32::NAN), ..Default::default() };
        assert_eq!(replaygain_gain(ReplayGainMode::Track, 3.0, 0.0, true, &nan, false), 1.0);
    }
}
