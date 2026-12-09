//! Headphone correction + per-track (album) auto-EQ.
//!
//! - Profiles are parametric EQs in the AutoEQ / Equalizer APO text format (`parse_apo`), plus an
//!   optional measured response (AutoEQ CSV, `parse_autoeq_csv`) for the UI graph.
//! - `strength` scales every filter gain, `bass_strength` additionally scales filters below 200 Hz
//!   (keep some of the headphone's own bass). Scaled filters → RBJ biquads at the device rate.
//! - Per-track auto-EQ: 10 peaking bands at the user-EQ frequencies (`AutoEq`, from `TrackSource`).
//! - Headroom: the controller evaluates the combined headphone + auto-EQ response and pre-attenuates
//!   by its maximum positive gain (`correction`), so the corrections themselves can never clip.
//!
//! Everything here runs on the controller thread; the renderer only receives the `Copy` parameter
//! blocks (`HpParams`, `TrackCorr`).

use super::eq::{Biquad, EQ_FREQS, EQ_Q};
#[cfg(test)]
pub use super::response::max_gain_db;
use super::response::{peak_db, Resp};
use riff_core::{FreqCurve, HeadphoneProfile, ParametricEq, PeqFilter, PeqKind};

/// Max headphone filters (AutoEQ profiles use ≤ 10; APO configs beyond this are truncated).
pub const HP_MAX: usize = 16;
/// Filters below this centre frequency are scaled by `bass_strength` as well.
pub const BASS_SPLIT_HZ: f32 = 200.0;

/// Per-track album auto-EQ (filled by the app's resolver from the album spectrum analysis).
/// Bands are dB at [`EQ_FREQS`] (31 Hz … 16 kHz, peaking, Q 1.41 — same as the user EQ).
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct AutoEq {
    pub bands_db: [f32; 10],
    /// Applied only when it is more negative than the automatic headroom (e.g. loudness matching).
    pub preamp_db: f32,
    /// True for a user-pinned album/track override: plays as set even when global auto-EQ strength is 0.
    pub fixed: bool,
}

/// Headphone EQ for the renderer.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HpParams {
    pub coeffs: [Biquad; HP_MAX],
    /// Response of the bank (dB on the `response` grid) for the limiter decision.
    pub resp: Resp,
}

impl HpParams {
    pub const OFF: HpParams = HpParams { coeffs: [Biquad::IDENTITY; HP_MAX], resp: Resp::FLAT };

    /// Not for the audio thread (evaluates the response on the dense grid).
    pub fn from_filters(filters: &[PeqFilter], fs: f64) -> HpParams {
        let mut p = HpParams::OFF;
        for (c, f) in p.coeffs.iter_mut().zip(filters) {
            *c = biquad(f, fs);
        }
        p.resp = Resp::of(&p.coeffs, fs);
        p
    }

    pub fn is_flat(&self) -> bool {
        self.coeffs.iter().all(Biquad::is_identity)
    }
}

/// Per-track correction state for the renderer: the auto-EQ bank and the combined headroom of
/// (headphone EQ + this track's auto-EQ). Travels in the `Start` marker → switches exactly at the
/// audible track boundary (like ReplayGain).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TrackCorr {
    pub coeffs: [Biquad; 10],
    /// ≤ 0 dB: pre-attenuation merged into the scalar gain ramp.
    pub headroom_db: f32,
    /// Max of the combined correction response (headphone + auto-EQ, dB, before headroom).
    pub peak_db: f32,
    /// Response of the auto-EQ bank alone (dB on the `response` grid) for the limiter decision.
    pub resp: Resp,
}

impl TrackCorr {
    pub const OFF: TrackCorr = TrackCorr { coeffs: [Biquad::IDENTITY; 10], headroom_db: 0.0, peak_db: 0.0, resp: Resp::FLAT };

    pub fn auto_flat(&self) -> bool {
        self.coeffs.iter().all(Biquad::is_identity)
    }
}

pub fn biquad(f: &PeqFilter, fs: f64) -> Biquad {
    let (fc, g, q) = (f.freq_hz as f64, f.gain_db as f64, (f.q as f64).max(0.05));
    if !(fc.is_finite() && g.is_finite() && q.is_finite()) || fc <= 0.0 {
        return Biquad::IDENTITY;
    }
    match f.kind {
        PeqKind::Peaking => Biquad::peaking(fc, g, q, fs),
        PeqKind::LowShelf => Biquad::low_shelf(fc, g, q, fs),
        PeqKind::HighShelf => Biquad::high_shelf(fc, g, q, fs),
    }
}

/// Profile filters with `strength` (0..1) and the extra bass scaling applied.
pub fn scaled_filters(eq: &ParametricEq, strength: f32, bass_strength: f32) -> Vec<PeqFilter> {
    let s = strength.clamp(0.0, 1.0);
    let b = bass_strength.clamp(0.0, 1.0);
    eq.filters
        .iter()
        .take(HP_MAX)
        .map(|f| {
            let k = if f.freq_hz < BASS_SPLIT_HZ { s * b } else { s };
            PeqFilter { gain_db: (f.gain_db.clamp(-30.0, 30.0) * k * 100.0).round() / 100.0, ..*f }
        })
        .collect()
}

/// Auto-EQ bands × strength → 10 peaking biquads.
pub fn auto_coeffs(auto: &AutoEq, strength: f32, fs: f64) -> [Biquad; 10] {
    let s = strength.clamp(0.0, 1.0) as f64;
    let mut c = [Biquad::IDENTITY; 10];
    for (i, b) in c.iter_mut().enumerate() {
        let g = auto.bands_db[i] as f64;
        if g.is_finite() {
            *b = Biquad::peaking(EQ_FREQS[i], (g * s).clamp(-24.0, 24.0), EQ_Q, fs);
        }
    }
    c
}

/// Combined per-track correction: auto-EQ bank + headroom over (headphone + auto) response.
/// `hp` must have been built for the same sample rate `fs`.
pub fn correction(hp: &HpParams, auto: Option<(&AutoEq, f32)>, fs: f64) -> TrackCorr {
    let coeffs = auto.map_or([Biquad::IDENTITY; 10], |(a, s)| auto_coeffs(a, s, fs));
    let resp = Resp::of(&coeffs, fs);
    // The same sum the renderer forms for its limiter decision: headroom × peak is exactly unity.
    let peak = peak_db(&hp.resp, &resp, None);
    // Exactly −peak (not rounded): headroom × peak must stay unity for the limiter decision.
    let mut headroom = if peak > 1e-4 { -peak } else { 0.0 };
    if let Some((a, s)) = auto {
        let pre = a.preamp_db * s.clamp(0.0, 1.0);
        if pre.is_finite() && pre < headroom {
            headroom = pre.max(-24.0);
        }
    }
    TrackCorr { coeffs, headroom_db: headroom, peak_db: peak, resp }
}

/// Response in dB of `filters` at `freqs` (for CLI dumps / tests).
pub fn response_db(filters: &[PeqFilter], freqs: &[f64], fs: f64) -> Vec<f64> {
    let bq: Vec<Biquad> = filters.iter().map(|f| biquad(f, fs)).filter(|b| !b.is_identity()).collect();
    freqs.iter().map(|&f| bq.iter().map(|b| b.magnitude_db(f, fs)).sum()).collect()
}

// ---------------------------------------------------------------------------------------------
// Parsing

fn num(s: &str) -> Option<f32> {
    let s = s.trim();
    s.parse::<f32>().ok().or_else(|| s.replace(',', ".").parse::<f32>().ok()).filter(|v| v.is_finite())
}

/// Parse an Equalizer APO / AutoEQ `ParametricEQ.txt`:
///
/// ```text
/// Preamp: -6.4 dB
/// Filter 1: ON LSC Fc 105 Hz Gain 6.2 dB Q 0.70
/// Filter 2: ON PK Fc 1000 Hz Gain -3 dB BW Oct 1.0
/// Filter: ON HS 12dB Fc 8 kHz Gain 2 dB
/// ```
/// Types: PK/PEQ/Modal (peaking), LS/LSC/LSQ (low shelf), HS/HSC/HSQ (high shelf); `Q`, `BW Oct`
/// and shelf slope `S` are accepted. `OFF` filters, comments and other APO commands are ignored;
/// unsupported filter types (LP/HP/BP/NO/AP…) are skipped. Several `Preamp:` lines add up.
pub fn parse_apo(text: &str) -> anyhow::Result<ParametricEq> {
    let mut eq = ParametricEq::default();
    let mut skipped = 0usize;
    for raw in text.lines() {
        let line = raw.trim().trim_start_matches('\u{feff}');
        if line.is_empty() || line.starts_with('#') || line.starts_with("//") {
            continue;
        }
        let Some((head, rest)) = line.split_once(':') else { continue };
        let head = head.trim().to_ascii_lowercase();
        if head == "preamp" {
            let v = rest.trim().trim_end_matches(|c: char| c.is_alphabetic() || c.is_whitespace());
            if let Some(v) = num(v) {
                eq.preamp_db += v;
            }
            continue;
        }
        if !head.starts_with("filter") {
            continue;
        }
        match parse_filter(rest) {
            Some(Some(f)) => eq.filters.push(f),
            Some(None) => {} // OFF
            None => skipped += 1,
        }
    }
    if eq.filters.is_empty() {
        anyhow::bail!(if skipped > 0 {
            riff_core::i18n::tr("headphones.noSupportedFilters", "the file has no supported filters (PK / LSC / HSC needed)")
        } else {
            riff_core::i18n::tr("headphones.noFilterLines", "no line «Filter: ON PK Fc … Hz Gain … dB Q …» found")
        });
    }
    if eq.filters.len() > HP_MAX {
        log::warn!("headphone profile: {} filters, only the first {HP_MAX} are used", eq.filters.len());
    }
    Ok(eq)
}

/// `Some(Some(f))` = filter, `Some(None)` = OFF, `None` = unsupported / malformed.
fn parse_filter(rest: &str) -> Option<Option<PeqFilter>> {
    let toks: Vec<&str> = rest.split_whitespace().collect();
    let mut i = 0;
    match toks.first().map(|t| t.to_ascii_uppercase()) {
        Some(t) if t == "ON" => i += 1,
        Some(t) if t == "OFF" => return Some(None),
        _ => {}
    }
    let ty = toks.get(i)?.to_ascii_uppercase();
    i += 1;
    let kind = match ty.as_str() {
        "PK" | "PEQ" | "MODAL" => PeqKind::Peaking,
        "LS" | "LSC" | "LSQ" => PeqKind::LowShelf,
        "HS" | "HSC" | "HSQ" => PeqKind::HighShelf,
        _ => return None,
    };
    // APO: "LS 6dB" / "HS 12dB" (fixed-order shelves), or "LSC 12dB" (slope in dB/oct).
    let mut slope_db: Option<f32> = None;
    if let Some(t) = toks.get(i) {
        let tl = t.to_ascii_lowercase();
        if let Some(v) = tl.strip_suffix("db").and_then(num) {
            slope_db = Some(v);
            i += 1;
        }
    }
    let (mut fc, mut gain, mut q, mut bw, mut s) = (None, 0.0f32, None, None, None);
    while i < toks.len() {
        let key = toks[i].to_ascii_lowercase();
        let val = toks.get(i + 1).and_then(|v| num(v));
        match key.as_str() {
            "fc" => {
                let unit = toks.get(i + 2).map(|u| u.to_ascii_lowercase());
                let k = if unit.as_deref() == Some("khz") { 1000.0 } else { 1.0 };
                fc = val.map(|v| v * k);
                i += 2;
            }
            "gain" => {
                gain = val.unwrap_or(0.0);
                i += 2;
            }
            "q" => {
                q = val;
                i += 2;
            }
            "bw" => {
                // "BW Oct 1.0"
                if toks.get(i + 1).is_some_and(|t| t.eq_ignore_ascii_case("oct")) {
                    bw = toks.get(i + 2).and_then(|v| num(v));
                    i += 3;
                } else {
                    bw = val;
                    i += 2;
                }
            }
            "s" => {
                s = val;
                i += 2;
            }
            _ => i += 1, // units ("Hz", "dB") and unknown words
        }
    }
    let fc = fc.filter(|f| *f > 0.0)?;
    let a = 10f32.powf(gain / 40.0);
    let q = q
        .or_else(|| bw.filter(|b| *b > 0.0).map(|n| { let p = 2f32.powf(n); p.sqrt() / (p - 1.0) }))
        .or_else(|| {
            // Shelf slope S (RBJ): 1/Q = sqrt((A + 1/A)(1/S − 1) + 2)
            s.filter(|s| *s > 0.0).map(|s| 1.0 / ((a + 1.0 / a) * (1.0 / s - 1.0) + 2.0).max(1e-4).sqrt())
        })
        .unwrap_or(match kind {
            PeqKind::Peaking => 1.41,
            // first-order-ish "6dB" shelves are gentler than the default 12 dB/oct (Q 0.707)
            _ if slope_db.is_some_and(|d| d <= 6.0) => 0.5,
            _ => std::f32::consts::FRAC_1_SQRT_2,
        });
    Some(Some(PeqFilter { kind, freq_hz: fc, q: q.clamp(0.05, 40.0), gain_db: gain }))
}

/// AutoEQ results CSV (`frequency,raw,…,target`) → log-thinned curve (≤ ~200 points).
/// Older CSVs without `target` derive it as `raw − error`.
pub fn parse_autoeq_csv(text: &str) -> Option<FreqCurve> {
    let mut lines = text.lines().filter(|l| !l.trim().is_empty());
    let head: Vec<String> = lines.next()?.split(',').map(|h| h.trim().to_ascii_lowercase()).collect();
    let col = |n: &str| head.iter().position(|h| h == n);
    let (fi, ri) = (col("frequency")?, col("raw")?);
    let (ti, ei) = (col("target"), col("error"));
    let mut c = FreqCurve::default();
    let mut last = 0f32;
    let rows: Vec<Vec<&str>> = lines.map(|l| l.split(',').collect()).collect();
    for (k, r) in rows.iter().enumerate() {
        let Some(f) = r.get(fi).and_then(|v| num(v)) else { continue };
        let Some(raw) = r.get(ri).and_then(|v| num(v)) else { continue };
        let target = match (ti.and_then(|i| r.get(i)).and_then(|v| num(v)), ei.and_then(|i| r.get(i)).and_then(|v| num(v))) {
            (Some(t), _) => t,
            (None, Some(e)) => raw - e,
            _ => continue,
        };
        let is_last = k + 1 == rows.len();
        if c.freqs.is_empty() || f >= last * 1.035 || is_last {
            c.freqs.push(f);
            c.raw.push(raw);
            c.target.push(target);
            last = f;
        }
    }
    (c.freqs.len() >= 8).then_some(c)
}

// ---------------------------------------------------------------------------------------------
// Bundled profiles

pub struct BundledProfile {
    pub key: &'static str,
    pub name: &'static str,
    pub source: &'static str,
    pub apo: &'static str,
    pub csv: Option<&'static str>,
}

/// Profiles shipped with the app (AutoEQ results, github.com/jaakkopasanen/AutoEq, MIT).
pub const BUNDLED: &[BundledProfile] = &[
    BundledProfile {
        key: "dt770pro_oratory1990",
        name: "Beyerdynamic DT 770 PRO",
        source: "oratory1990",
        apo: include_str!("profiles/dt770pro_oratory1990.txt"),
        csv: Some(include_str!("profiles/dt770pro_oratory1990.csv")),
    },
    BundledProfile {
        key: "dt770pro250_crinacle",
        name: "Beyerdynamic DT 770 PRO (250 Ohm)",
        source: "crinacle",
        apo: include_str!("profiles/dt770pro250_crinacle.txt"),
        csv: None,
    },
];

/// The suggested default (the user's DT 770 PRO 250 Ω; oratory1990 measurement preferred).
pub const DEFAULT_PROFILE: &str = "dt770pro_oratory1990";

pub fn bundled_profile(key: &str) -> Option<HeadphoneProfile> {
    let b = BUNDLED.iter().find(|b| b.key == key)?;
    Some(HeadphoneProfile {
        id: format!("bundled:{}", b.key),
        name: b.name.into(),
        source: b.source.into(),
        eq: parse_apo(b.apo).ok()?,
        curve: b.csv.and_then(parse_autoeq_csv),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const FS: f64 = 48000.0;

    #[test]
    fn parses_autoeq_parametric_eq() {
        let eq = parse_apo(
            "Preamp: -6.4 dB\r\nFilter 1: ON LSC Fc 105 Hz Gain 6.2 dB Q 0.70\nFilter 2: ON PK Fc 3684 Hz Gain -4.2 dB Q 2.88\n\
             Filter 3: ON HSC Fc 10000 Hz Gain -5.4 dB Q 0.70\nFilter 4: OFF PK Fc 50 Hz Gain 3 dB Q 1\n",
        )
        .unwrap();
        assert_eq!(eq.preamp_db, -6.4);
        assert_eq!(eq.filters.len(), 3);
        assert_eq!(eq.filters[0], PeqFilter { kind: PeqKind::LowShelf, freq_hz: 105.0, q: 0.7, gain_db: 6.2 });
        assert_eq!(eq.filters[1].kind, PeqKind::Peaking);
        assert_eq!(eq.filters[2], PeqFilter { kind: PeqKind::HighShelf, freq_hz: 10000.0, q: 0.7, gain_db: -5.4 });
    }

    #[test]
    fn parses_apo_variants() {
        let eq = parse_apo(
            "# Equalizer APO config\nDevice: Speakers\nChannel: all\nPreamp: -3 dB\nPreamp: -1.5 dB\n\
             Filter: ON PK Fc 1000 Hz Gain 3 dB BW Oct 1.0\nFilter 2: ON LS Fc 80 Hz Gain 4 dB\n\
             Filter 3: ON HS 12dB Fc 8 kHz Gain -2 dB\nFilter 4: ON LS 6dB Fc 100 Hz Gain 2 dB\n\
             Filter 5: ON LP Fc 20000 Hz\nFilter 6: ON LSC Fc 105 Hz Gain -3 dB S 1\nFilter 7: ON PEQ Fc 500 Hz Gain 1,5 dB Q 2\n",
        )
        .unwrap();
        assert_eq!(eq.preamp_db, -4.5);
        assert_eq!(eq.filters.len(), 6, "LP is skipped: {:?}", eq.filters);
        let q1 = eq.filters[0].q;
        assert!((q1 - std::f32::consts::SQRT_2).abs() < 1e-3, "BW 1 oct = Q 1.414, got {q1}");
        assert_eq!(eq.filters[1].kind, PeqKind::LowShelf);
        assert!((eq.filters[1].q - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-3);
        assert_eq!(eq.filters[2].freq_hz, 8000.0);
        assert_eq!(eq.filters[2].kind, PeqKind::HighShelf);
        assert_eq!(eq.filters[3].q, 0.5);
        // S = 1 → Q = 1/sqrt(2)
        assert!((eq.filters[4].q - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-3, "{}", eq.filters[4].q);
        assert_eq!(eq.filters[5].gain_db, 1.5);
        assert!(parse_apo("Preamp: -3 dB\n").is_err());
        assert!(parse_apo("Filter 1: ON LP Fc 100 Hz\n").is_err());
    }

    #[test]
    fn bundled_dt770_profile() {
        let p = bundled_profile(DEFAULT_PROFILE).unwrap();
        assert_eq!(p.eq.filters.len(), 10);
        assert_eq!(p.eq.preamp_db, -5.1);
        assert_eq!(p.eq.filters[0], PeqFilter { kind: PeqKind::LowShelf, freq_hz: 105.0, q: 0.7, gain_db: -3.0 });
        let c = p.curve.unwrap();
        assert!(c.freqs.len() > 100 && c.freqs.len() <= 200, "{}", c.freqs.len());
        assert_eq!(c.freqs.len(), c.raw.len());
        assert!(c.freqs[0] <= 20.5 && *c.freqs.last().unwrap() >= 19000.0);
        assert!(bundled_profile("dt770pro250_crinacle").is_some_and(|p| p.eq.filters.len() == 10 && p.curve.is_none()));
        // The computed headroom agrees with AutoEQ's own preamp (−5.1 dB) within 0.3 dB.
        let hp = HpParams::from_filters(&scaled_filters(&p.eq, 1.0, 1.0), FS);
        let corr = correction(&hp, None, FS);
        assert!((corr.headroom_db + 5.1).abs() < 0.3, "{}", corr.headroom_db);
    }

    #[test]
    fn filter_response_at_f0() {
        let fs = [PeqFilter { kind: PeqKind::Peaking, freq_hz: 3684.0, q: 2.88, gain_db: 6.8 }];
        let r = response_db(&fs, &[3684.0, 40.0], FS);
        assert!((r[0] - 6.8).abs() < 0.3 && r[1].abs() < 0.05, "{r:?}");
        let ls = [PeqFilter { kind: PeqKind::LowShelf, freq_hz: 105.0, q: 0.7, gain_db: -3.0 }];
        let r = response_db(&ls, &[105.0, 15.0, 3000.0], FS);
        assert!((r[0] + 1.5).abs() < 0.3 && (r[1] + 3.0).abs() < 0.3 && r[2].abs() < 0.05, "{r:?}");
        let hs = [PeqFilter { kind: PeqKind::HighShelf, freq_hz: 10000.0, q: 0.7, gain_db: -5.4 }];
        let r = response_db(&hs, &[10000.0, 300.0], 96000.0);
        assert!((r[0] + 2.7).abs() < 0.3 && r[1].abs() < 0.05, "{r:?}");
    }

    #[test]
    fn strength_scaling() {
        let eq = ParametricEq {
            preamp_db: -6.0,
            filters: vec![
                PeqFilter { kind: PeqKind::LowShelf, freq_hz: 105.0, q: 0.7, gain_db: -4.0 },
                PeqFilter { kind: PeqKind::Peaking, freq_hz: 3684.0, q: 2.88, gain_db: 6.0 },
            ],
        };
        let half = scaled_filters(&eq, 0.5, 1.0);
        assert_eq!(half[0].gain_db, -2.0);
        assert_eq!(half[1].gain_db, 3.0);
        let keep_bass = scaled_filters(&eq, 1.0, 0.25);
        assert_eq!(keep_bass[0].gain_db, -1.0, "bass filter × bass_strength");
        assert_eq!(keep_bass[1].gain_db, 6.0, "treble untouched by bass_strength");
        let off = scaled_filters(&eq, 0.0, 1.0);
        assert!(HpParams::from_filters(&off, FS).is_flat());
        let r = response_db(&half, &[3684.0], FS)[0];
        assert!((r - 3.0).abs() < 0.3, "{r}");
    }

    #[test]
    fn headroom_covers_combined_boost() {
        let hp = HpParams::from_filters(&[PeqFilter { kind: PeqKind::Peaking, freq_hz: 1000.0, q: 1.41, gain_db: 4.0 }], FS);
        // No auto-EQ: headroom = −4 dB.
        let c = correction(&hp, None, FS);
        assert!((c.headroom_db + 4.0).abs() < 0.05 && (c.peak_db - 4.0).abs() < 0.05, "{c:?}");
        // + auto band at 1 kHz +3 dB → ≈ −7 dB (both peaks coincide).
        let mut auto = AutoEq::default();
        auto.bands_db[5] = 3.0;
        let c = correction(&hp, Some((&auto, 1.0)), FS);
        assert!((c.headroom_db + 7.0).abs() < 0.1, "{c:?}");
        // Strength 0 → auto-EQ is flat again.
        let c0 = correction(&hp, Some((&auto, 0.0)), FS);
        assert!(c0.auto_flat() && (c0.headroom_db + 4.0).abs() < 0.05);
        // Only cuts → no attenuation; an explicit auto preamp is honoured when lower.
        let cut = HpParams::from_filters(&[PeqFilter { kind: PeqKind::Peaking, freq_hz: 1000.0, q: 1.41, gain_db: -6.0 }], FS);
        assert_eq!(correction(&cut, None, FS).headroom_db, 0.0);
        let quiet = AutoEq { bands_db: [0.0; 10], preamp_db: -2.0, fixed: false };
        assert_eq!(correction(&cut, Some((&quiet, 1.0)), FS).headroom_db, -2.0);
        assert_eq!(correction(&HpParams::OFF, None, FS), TrackCorr::OFF);
    }

    #[test]
    fn csv_parse_and_thin() {
        let mut s = String::from("frequency,raw,error,target\n");
        let mut f = 20.0f32;
        while f < 20000.0 {
            s.push_str(&format!("{f:.2},{:.2},0.5,{:.2}\n", 1.0, 0.5));
            f *= 1.01;
        }
        let c = parse_autoeq_csv(&s).unwrap();
        assert!(c.freqs.len() < 220 && c.freqs.len() > 150, "{}", c.freqs.len());
        assert_eq!(c.target[0], 0.5);
        let old = "frequency,raw,error\n20,3,1\n40,3,1\n80,3,1\n160,3,1\n320,3,1\n640,3,1\n1280,3,1\n2560,3,1\n";
        assert_eq!(parse_autoeq_csv(old).unwrap().target[0], 2.0);
    }
}
