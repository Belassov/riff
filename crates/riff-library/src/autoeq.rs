//! Per-album Auto-EQ: **tonal balance normalisation**, not "make it sound cool".
//!
//! Input: every track's long-term average spectrum (LTAS, 31 × 1/3-octave band levels, measured
//! by riff-engine in the background analysis pass — `tracks.spectrum`). Per album:
//!
//! 1. Album LTAS = power mean of its tracks' LTAS weighted by gated seconds; normalised to the
//!    median level of the 40 Hz – 10 kHz bands (loudness-independent shape).
//! 2. Reference = per-band median of the normalised album LTAS of the user's own library, per
//!    coarse genre cluster when it has ≥ [`MIN_CLUSTER_ALBUMS`] albums (rock/metal, electronic,
//!    hip-hop, acoustic/classical/jazz, other), else the whole library. Cluster = majority of the
//!    tracks' genre tags (first recognised genre token), else inherited from the album artist's
//!    other albums, else none (→ whole library).
//! 3. Deviation = album − reference; bands < 40 Hz and > 16 kHz are held (they never drive a
//!    correction), a lossy low-pass cliff above 11 kHz is detected and held too; smoothed with a
//!    ≈1-octave triangular kernel; anchored to its median (so only the bands that stick out count).
//! 4. Dead zone: |deviation| below [`DEAD_ZONE_DB`] → 0 (soft threshold), so well-balanced albums
//!    come out flat. Target = −deviation; fitted onto the 10 user-EQ peaking bands (RBJ, Q 1.41 —
//!    mirrors `riff-engine/src/dsp/eq.rs`) by regularised least squares, clamped to ±[`MAX_DB`]
//!    (boosts ≤ +3, 31 Hz ≤ +1, 62 Hz ≤ +2.5, 16 kHz ≤ +2). A large overall mismatch (RMS > 2 dB:
//!    more likely genre than mastering) fades the correction down to 35 %. The dead zone per band
//!    is max(1 dB, the library's median absolute deviation there). Preamp = −(max of the summed
//!    response) for headroom.
//!
//! The stored curve is the 100 % correction; playback scales it by the strength setting.
//! Results live in `album_eq` (rebuilt by [`Library::recompute_auto_eq`]); user overrides in
//! `eq_overrides`. `Library::auto_eq_for` is the cheap lookup the track resolver uses.

use crate::Library;
use anyhow::Result;
use riff_core::i18n::{tr, tr_args, tr_n};
use riff_core::{AlbumAutoEq, AlbumId, AutoEqCurve, AutoEqOverride, TrackId};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

/// 1/3-octave bands of a spectrum (must match `riff_engine::SPECTRUM_BANDS`).
pub const BANDS: usize = 31;
/// Spectrum algorithm version (must match `riff_engine::SPECTRUM_VERSION`; the glue asserts it).
pub const SPECTRUM_VERSION: u32 = 1;
/// Curve algorithm version (settings key `auto_eq_curves_ver`): bump when `compute_curve` /
/// references change so stored curves are rebuilt from the (unchanged) spectra on the next pass.
/// 1 = interim build (plain median, ±4 caps), 2 = spread dead zone, clusters by sound, confidence,
/// 3 = same curves, the explanation stored as data (worded at read time in the UI language).
pub const CURVES_VERSION: u32 = 3;
/// User-EQ band centres (mirror of `EQ_FREQS` in dsp/eq.rs and src/lib/eq.ts).
pub const EQ_FREQS: [f64; 10] = [31.0, 62.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0];
const EQ_Q: f64 = 1.41;
/// Hard cap of every band of the (100 %) correction (cuts; boosts are capped lower, see below).
pub const MAX_DB: f64 = 4.0;
/// Boost caps per EQ band: boosts cost headroom and lift noise/rumble, cuts are safer. Sub-bass
/// (31 Hz) and air (16 kHz) are nearly left alone.
pub const MAX_BOOST_DB: [f64; 10] = [1.0, 2.5, 3.0, 3.0, 3.0, 3.0, 3.0, 3.0, 3.0, 2.0];
/// Overall RMS mismatch (dB) up to which the correction applies fully …
const MISMATCH_OK_DB: f64 = 2.0;
/// … fading linearly to `MIN_CONFIDENCE` at this mismatch.
const MISMATCH_FAR_DB: f64 = 5.0;
const MIN_CONFIDENCE: f64 = 0.35;
/// Deviations smaller than this are ignored (soft threshold).
pub const DEAD_ZONE_DB: f64 = 1.0;
/// Per band, the dead zone grows to this × the library's median absolute deviation there (bass
/// and air vary a lot between good masters, the mids much less).
pub const SPREAD_K: f64 = 1.0;
/// Clusters with at least this many albums blend their median with the whole library.
const MIN_BLEND_ALBUMS: usize = 3;
/// A genre cluster gets its own reference from this many analysed albums on.
pub const MIN_CLUSTER_ALBUMS: usize = 8;
/// Albums need at least this much gated audio for a curve.
const MIN_SECS: f64 = 20.0;
/// Band indices: 3 = 39.8 Hz … 29 = 15.85 kHz are the ones a correction may use.
const LO: usize = 3;
const HI: usize = 29;
/// Index of the 10 kHz band (normalisation range top).
const NORM_HI: usize = 27;
/// Nearest spectrum band per EQ band (31.6, 63, 126, 251, 501, 1k, 2k, 3.98k, 7.94k, 15.85k).
const EQ_BAND_IDX: [usize; 10] = [2, 5, 8, 11, 14, 17, 20, 23, 26, 29];

/// Band centres (base-10 ISO series, as riff-engine measures them).
pub fn centers() -> [f64; BANDS] {
    std::array::from_fn(|i| 1000.0 * 10f64.powf((i as f64 - 17.0) / 10.0))
}

// ---------------------------------------------------------------- genre clusters

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Cluster {
    Rock,
    Electronic,
    HipHop,
    Acoustic,
    Other,
}

impl Cluster {
    /// User-facing name (UI language).
    pub fn label(self) -> String {
        match self {
            Cluster::Rock => tr("autoeq.cluster.rock", "rock / metal"),
            Cluster::Electronic => tr("autoeq.cluster.electronic", "electronic"),
            Cluster::HipHop => tr("autoeq.cluster.hiphop", "hip-hop"),
            Cluster::Acoustic => tr("autoeq.cluster.acoustic", "acoustic / classical / jazz"),
            Cluster::Other => tr("autoeq.cluster.misc", "other"),
        }
    }
    fn key(self) -> &'static str {
        match self {
            Cluster::Rock => "rock",
            Cluster::Electronic => "electronic",
            Cluster::HipHop => "hiphop",
            Cluster::Acoustic => "acoustic",
            Cluster::Other => "other",
        }
    }
    fn from_key(s: &str) -> Option<Cluster> {
        [Cluster::Rock, Cluster::Electronic, Cluster::HipHop, Cluster::Acoustic, Cluster::Other].into_iter().find(|c| c.key() == s)
    }
}

fn token_cluster(t: &str) -> Option<Cluster> {
    let has = |ws: &[&str]| ws.iter().any(|w| t.contains(w));
    if t.trim().is_empty() {
        return None;
    }
    if has(&["hip-hop", "hip hop", "hiphop", "rap", "trap", "grime"]) {
        return Some(Cluster::HipHop);
    }
    if has(&[
        "electro", "techno", "house", "trance", "idm", "ambient", "breakbeat", "break beat", "breaks", "big beat", "drum",
        "dnb", "dubstep", "edm", "synth", "downtempo", "trip", "garage", "jungle", "dance",
    ]) {
        return Some(Cluster::Electronic);
    }
    if has(&["rock", "metal", "grunge", "punk", "hardcore", "metalcore", "deathcore", "screamo", "alternative", "alt.", "altern", "indie", "emo", "industrial", "shoegaze"]) {
        return Some(Cluster::Rock);
    }
    if has(&[
        "classical", "jazz", "acoustic", "folk", "score", "soundtrack", "orchestr", "piano", "blues", "country", "singer",
        "chamber", "opera", "baroque", "bossa",
    ]) {
        return Some(Cluster::Acoustic);
    }
    Some(Cluster::Other)
}

/// Coarse cluster of a genre tag: the first recognised token ("Jazz, Rock" → acoustic,
/// "Electronic/Breakbeat" → electronic). `None` = no genre.
pub fn cluster_of_genre(genre: &str) -> Option<Cluster> {
    let g = genre.to_lowercase();
    let toks: Vec<&str> = g.split([',', ';', '/', '|', '\0']).map(str::trim).filter(|t| !t.is_empty()).collect();
    let mut other = false;
    for t in toks {
        match token_cluster(t) {
            Some(Cluster::Other) => other = true,
            Some(c) => return Some(c),
            None => {}
        }
    }
    other.then_some(Cluster::Other)
}

// ---------------------------------------------------------------- spectrum math

/// Secs-weighted power mean of track spectra (dB) → album spectrum (dB).
pub fn album_ltas(tracks: &[([f32; BANDS], f32)]) -> Option<[f32; BANDS]> {
    let mut p = [0f64; BANDS];
    let mut w = 0f64;
    for (s, secs) in tracks {
        let secs = *secs as f64;
        if secs <= 0.0 {
            continue;
        }
        for (pb, db) in p.iter_mut().zip(s) {
            *pb += secs * 10f64.powf(*db as f64 / 10.0);
        }
        w += secs;
    }
    (w > 0.0).then(|| std::array::from_fn(|b| if p[b] > 0.0 { (10.0 * (p[b] / w).log10()) as f32 } else { -150.0 }))
}

fn median(v: &mut [f64]) -> f64 {
    if v.is_empty() {
        return 0.0;
    }
    v.sort_by(|a, b| a.total_cmp(b));
    let n = v.len();
    if n % 2 == 1 {
        v[n / 2]
    } else {
        (v[n / 2 - 1] + v[n / 2]) / 2.0
    }
}

/// Shape of a spectrum: dB relative to the median of its 40 Hz – 10 kHz bands.
pub fn normalize(s: &[f32; BANDS]) -> [f64; BANDS] {
    let mut mid: Vec<f64> = s[LO..=NORM_HI].iter().map(|v| *v as f64).collect();
    let m = median(&mut mid);
    std::array::from_fn(|b| s[b] as f64 - m)
}

/// A reference: per-band median shape of a set of albums and how much albums typically differ
/// from it (per-band median absolute deviation of the ≈1-octave smoothed shapes).
#[derive(Debug, Clone, PartialEq)]
pub struct Reference {
    pub shape: [f64; BANDS],
    pub spread: [f64; BANDS],
}

impl Reference {
    /// A reference with no measured spread (dead zone = [`DEAD_ZONE_DB`] everywhere).
    pub fn plain(shape: [f64; BANDS]) -> Reference {
        Reference { shape, spread: [0.0; BANDS] }
    }

    /// `w · self + (1 − w) · other` (small genre clusters lean on the whole library).
    pub fn blend(&self, other: &Reference, w: f64) -> Reference {
        Reference {
            shape: std::array::from_fn(|b| w * self.shape[b] + (1.0 - w) * other.shape[b]),
            spread: std::array::from_fn(|b| w * self.spread[b] + (1.0 - w) * other.spread[b]),
        }
    }

    /// RMS distance (dB, 40 Hz – 16 kHz) between an album shape and this reference after the
    /// same smoothing/level anchoring the correction uses — "how unusual it sounds against it".
    pub fn distance(&self, album: &[f64; BANDS]) -> f64 {
        let sm = smooth(&std::array::from_fn(|b| album[b] - self.shape[b]));
        let mut v: Vec<f64> = sm[LO..=HI].to_vec();
        let a = median(&mut v);
        (sm[LO..=HI].iter().map(|d| (d - a) * (d - a)).sum::<f64>() / (HI - LO + 1) as f64).sqrt()
    }
}

/// Per-band median of normalised spectra (+ spread).
pub fn reference(albums: &[&[f64; BANDS]]) -> Option<Reference> {
    if albums.is_empty() {
        return None;
    }
    let shape = std::array::from_fn(|b| median(&mut albums.iter().map(|a| a[b]).collect::<Vec<_>>()));
    let sm: Vec<[f64; BANDS]> = albums.iter().map(|a| smooth(a)).collect();
    let center: [f64; BANDS] = std::array::from_fn(|b| median(&mut sm.iter().map(|a| a[b]).collect::<Vec<_>>()));
    let spread = std::array::from_fn(|b| median(&mut sm.iter().map(|a| (a[b] - center[b]).abs()).collect::<Vec<_>>()));
    Some(Reference { shape, spread })
}

/// ≈1-octave triangular smoothing (weights 1 2 3 2 1 over 1/3-octave bands).
fn smooth(d: &[f64; BANDS]) -> [f64; BANDS] {
    const K: [f64; 5] = [1.0, 2.0, 3.0, 2.0, 1.0];
    std::array::from_fn(|i| {
        let (mut s, mut w) = (0.0, 0.0);
        for (o, k) in K.iter().enumerate() {
            let j = i as isize + o as isize - 2;
            if (0..BANDS as isize).contains(&j) {
                s += k * d[j as usize];
                w += k;
            }
        }
        s / w
    })
}

/// |H| (dB) of the RBJ peaking biquad the engine uses (fs 48 kHz model) at `f`.
pub fn peaking_db(f0: f64, gain_db: f64, f: f64) -> f64 {
    const FS: f64 = 48000.0;
    if gain_db.abs() < 1e-9 {
        return 0.0;
    }
    let a = 10f64.powf(gain_db / 40.0);
    let w0 = 2.0 * std::f64::consts::PI * f0 / FS;
    let (sn, cs) = w0.sin_cos();
    let alpha = sn / (2.0 * EQ_Q);
    let (b0, b1, b2) = (1.0 + alpha * a, -2.0 * cs, 1.0 - alpha * a);
    let (a0, a1, a2) = (1.0 + alpha / a, -2.0 * cs, 1.0 - alpha / a);
    let w = 2.0 * std::f64::consts::PI * f / FS;
    let (c1, s1) = (w.cos(), w.sin());
    let (c2, s2) = ((2.0 * w).cos(), (2.0 * w).sin());
    let (nr, ni) = (b0 + b1 * c1 + b2 * c2, -(b1 * s1 + b2 * s2));
    let (dr, di) = (a0 + a1 * c1 + a2 * c2, -(a1 * s1 + a2 * s2));
    10.0 * ((nr * nr + ni * ni) / (dr * dr + di * di)).log10()
}

/// Summed response (dB) of 10 bands at `f`.
pub fn response_db(gains: &[f64; 10], f: f64) -> f64 {
    EQ_FREQS.iter().zip(gains).map(|(f0, g)| peaking_db(*f0, *g, f)).sum()
}

/// Solve `a · x = b` (n ≤ 10, symmetric positive definite after regularisation).
fn solve(mut a: [[f64; 10]; 10], mut b: [f64; 10]) -> [f64; 10] {
    for c in 0..10 {
        let p = (c..10).max_by(|&i, &j| a[i][c].abs().total_cmp(&a[j][c].abs())).unwrap_or(c);
        a.swap(c, p);
        b.swap(c, p);
        let d = a[c][c];
        if d.abs() < 1e-12 {
            continue;
        }
        for r in c + 1..10 {
            let f = a[r][c] / d;
            if f == 0.0 {
                continue;
            }
            let (top, bot) = a.split_at_mut(r);
            for (x, y) in bot[0][c..].iter_mut().zip(&top[c][c..]) {
                *x -= f * y;
            }
            b[r] -= f * b[c];
        }
    }
    let mut x = [0.0; 10];
    for c in (0..10).rev() {
        let s: f64 = (c + 1..10).map(|k| a[c][k] * x[k]).sum();
        x[c] = if a[c][c].abs() < 1e-12 { 0.0 } else { (b[c] - s) / a[c][c] };
    }
    x
}

/// Regularised weighted least-squares fit of the 10 peaking gains to `target` (dB per band),
/// a few Gauss-Newton steps on the exact (slightly non-linear) responses.
fn fit_gains(target: &[f64; BANDS], weight: &[f64; BANDS]) -> [f64; 10] {
    const LAMBDA: f64 = 0.15; // gain size
    const MU: f64 = 0.4; // neighbour differences (no zig-zag)
    let c = centers();
    let mut g = [0.0f64; 10];
    for _ in 0..4 {
        let mut jac = [[0.0f64; 10]; BANDS];
        let mut r = [0.0f64; BANDS];
        for j in 0..BANDS {
            if weight[j] == 0.0 {
                continue;
            }
            r[j] = target[j] - response_db(&g, c[j]);
            for k in 0..10 {
                jac[j][k] = peaking_db(EQ_FREQS[k], g[k] + 0.5, c[j]) - peaking_db(EQ_FREQS[k], g[k] - 0.5, c[j]);
            }
        }
        let mut a = [[0.0f64; 10]; 10];
        let mut b = [0.0f64; 10];
        for j in 0..BANDS {
            for k in 0..10 {
                b[k] += weight[j] * jac[j][k] * r[j];
                for l in 0..10 {
                    a[k][l] += weight[j] * jac[j][k] * jac[j][l];
                }
            }
        }
        // regulariser R = λI + μDᵀD on the total gains: (JᵀWJ + R) δ = JᵀW r − R g
        let mut reg = [[0.0f64; 10]; 10];
        for (k, row) in reg.iter_mut().enumerate() {
            row[k] += LAMBDA;
        }
        for k in 0..9 {
            reg[k][k] += MU;
            reg[k + 1][k + 1] += MU;
            reg[k][k + 1] -= MU;
            reg[k + 1][k] -= MU;
        }
        for k in 0..10 {
            for l in 0..10 {
                a[k][l] += reg[k][l];
                b[k] -= reg[k][l] * g[l];
            }
        }
        let d = solve(a, b);
        for k in 0..10 {
            g[k] += d[k];
        }
    }
    g
}

/// Result of [`compute_curve`].
#[derive(Debug, Clone, PartialEq)]
pub struct Correction {
    /// 100 % correction (rounded to 0.1 dB); all zeros = balanced.
    pub curve: AutoEqCurve,
    /// Deviation per EQ band (album − reference, smoothed, anchored), dB.
    pub deviation: [f32; 10],
    pub reasons: Vec<Reason>,
    /// Detected lossy low-pass: no content above this frequency (Hz).
    pub band_limit_hz: Option<f32>,
    /// RMS deviation from the reference (dB) and the resulting correction factor (0.3..1).
    pub mismatch_db: f32,
    pub confidence: f32,
}

/// One line of the explanation of a curve. Stored as data (album_eq.explain) and worded at read
/// time ([`Reason::text`]), so it follows the UI language.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "k", rename_all = "camelCase")]
pub enum Reason {
    /// Nothing to correct.
    Balanced,
    /// Close to the reference: a light adjustment.
    NearReference,
    /// A band region deviates by `db` (≥ 1.5 dB either way).
    Band { zone: Zone, db: f32 },
    /// Lossy low-pass detected at `khz`: the top is not boosted.
    BandLimit { khz: f32 },
    /// Far from the reference: correction reduced to `pct` %.
    Weakened { pct: f32 },
}

/// Regions of the spectrum the explanation talks about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Zone {
    Bass,
    LowMids,
    Mids,
    Presence,
    Top,
}

impl Reason {
    /// The sentence in the UI language.
    pub fn text(&self) -> String {
        match *self {
            Reason::Balanced => tr("autoeq.reason.balanced", "tonal balance is fine"),
            Reason::NearReference => tr("autoeq.reason.near", "balance is close to the reference — a light adjustment"),
            Reason::Band { zone, db } => {
                let hi = db > 0.0;
                let what = match (zone, hi) {
                    (Zone::Bass, true) => tr("autoeq.reason.boomyBass", "boomy bass"),
                    (Zone::Bass, false) => tr("autoeq.reason.thinBass", "thin bass"),
                    (Zone::LowMids, true) => tr("autoeq.reason.muddyLowMids", "muddy lower mids"),
                    (Zone::LowMids, false) => tr("autoeq.reason.lowMidsDip", "dip in the lower mids"),
                    (Zone::Mids, true) => tr("autoeq.reason.forwardMids", "forward mids"),
                    (Zone::Mids, false) => tr("autoeq.reason.midsDip", "dip in the mids"),
                    (Zone::Presence, true) => tr("autoeq.reason.harshUpperMids", "harsh upper mids"),
                    (Zone::Presence, false) => tr("autoeq.reason.lowPresence", "little presence"),
                    (Zone::Top, true) => tr("autoeq.reason.brightTop", "bright top"),
                    (Zone::Top, false) => tr("autoeq.reason.dullTop", "dull top"),
                };
                format!("{what} ({} dB)", fmt_db(db as f64))
            }
            Reason::BandLimit { khz } => {
                tr_args("autoeq.reason.bandLimit", "cut-off above {khz} kHz — the top is not boosted", &[("khz", &format!("{khz:.0}"))])
            }
            Reason::Weakened { pct } => tr_args(
                "autoeq.reason.weakened",
                "the sound is far from the reference (genre?) — correction reduced to {pct} %",
                &[("pct", &format!("{pct:.0}"))],
            ),
        }
    }
}

/// What a curve was measured against. Stored as data and worded at read time ([`RefInfo::text`]).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RefInfo {
    /// None = the whole library.
    cluster: Option<Cluster>,
    /// Albums in the reference (of the cluster, or of the library).
    albums: usize,
    /// A small cluster blended with the whole library.
    blended: bool,
    /// An untagged album matched to the cluster by its sound.
    by_sound: bool,
}

impl RefInfo {
    fn text(&self) -> String {
        let albums = tr_n("autoeq.albums", self.albums as i64, "{n} album", "{n} albums", &[]);
        match self.cluster {
            None => tr_args("autoeq.ref.library", "whole library · {albums}", &[("albums", &albums)]),
            Some(c) if self.blended => {
                tr_args("autoeq.ref.blended", "{cluster} ({albums}) + whole library", &[("cluster", &c.label()), ("albums", &albums)])
            }
            Some(c) if self.by_sound => {
                tr_args("autoeq.ref.bySound", "{cluster} (by sound) · {albums}", &[("cluster", &c.label()), ("albums", &albums)])
            }
            Some(c) => tr_args("autoeq.ref.cluster", "{cluster} · {albums}", &[("cluster", &c.label()), ("albums", &albums)]),
        }
    }
}

fn fmt_db(v: f64) -> String {
    let s = format!("{:.1}", v.abs());
    if v >= 0.05 {
        format!("+{s}")
    } else if v <= -0.05 {
        format!("−{s}")
    } else {
        s
    }
}

/// Album shape vs. reference (from [`normalize`]/[`reference`]) → correction curve.
pub fn compute_curve(album: &[f64; BANDS], reference: &Reference) -> Correction {
    let c = centers();
    let mut dev: [f64; BANDS] = std::array::from_fn(|b| album[b] - reference.shape[b]);
    let mut weight = [0.0f64; BANDS];
    for w in weight.iter_mut().take(HI + 1).skip(LO) {
        *w = 1.0;
    }
    weight[HI] = 0.5;
    // lossy low-pass: a cliff > 8 dB below the 6.3–10 kHz deviation from 11 kHz up
    let shelf = (dev[25] + dev[26] + dev[27]) / 3.0;
    let mut band_limit = None;
    if let Some(cut) = (28..BANDS).find(|&j| dev[j] < shelf - 8.0) {
        band_limit = Some((c[cut] / 2f64.powf(1.0 / 6.0)) as f32);
        for j in cut..BANDS {
            dev[j] = dev[cut - 1];
            weight[j] = 0.0;
        }
    }
    // < 40 Hz and > 16 kHz never drive the correction: hold the neighbouring value
    for j in 0..LO {
        dev[j] = dev[LO];
    }
    for j in HI + 1..BANDS {
        dev[j] = dev[HI];
    }
    let sm = smooth(&dev);
    let mut used: Vec<f64> = (LO..=HI).filter(|&j| weight[j] > 0.0).map(|j| sm[j]).collect();
    let anchor = median(&mut used);
    let sm: [f64; BANDS] = std::array::from_fn(|j| sm[j] - anchor);
    let deviation: [f32; 10] = std::array::from_fn(|k| (sm[EQ_BAND_IDX[k].max(LO)] * 10.0).round() as f32 / 10.0);
    // How different the album sounds overall. Mastering slips are a few dB; a much larger,
    // broad mismatch is more likely genre/arrangement (solo acoustic, orchestral, ambient …)
    // than a fault, so the correction fades towards MIN_CONFIDENCE instead of growing.
    let (mut ss, mut ws) = (0.0, 0.0);
    for j in LO..=HI {
        ss += weight[j] * sm[j] * sm[j];
        ws += weight[j];
    }
    let mismatch = if ws > 0.0 { (ss / ws).sqrt() } else { 0.0 };
    let confidence = 1.0 - (1.0 - MIN_CONFIDENCE) * ((mismatch - MISMATCH_OK_DB) / (MISMATCH_FAR_DB - MISMATCH_OK_DB)).clamp(0.0, 1.0);
    let target: [f64; BANDS] = std::array::from_fn(|j| {
        let d = sm[j];
        // only what sticks out beyond the library's typical album-to-album variation counts
        let dz = DEAD_ZONE_DB.max(SPREAD_K * reference.spread[j]);
        -(d.signum() * (d.abs() - dz).max(0.0)) * confidence
    });
    let mut g = if target.iter().zip(&weight).any(|(t, w)| *w > 0.0 && t.abs() > 0.05) {
        fit_gains(&target, &weight)
    } else {
        [0.0; 10]
    };
    for (k, v) in g.iter_mut().enumerate() {
        let hi = if k == 9 && band_limit.is_some() { 0.0 } else { MAX_BOOST_DB[k] };
        *v = v.clamp(-MAX_DB, hi);
        *v = (*v * 10.0).round() / 10.0;
        if v.abs() < 0.2 {
            *v = 0.0;
        }
    }
    let peak = (0..=120).map(|i| response_db(&g, 20.0 * 1000f64.powf(i as f64 / 120.0))).fold(0.0f64, f64::max);
    let preamp = if peak > 0.0 { -(peak * 10.0).ceil() / 10.0 } else { 0.0 };

    // explanation
    let avg = |ks: &[usize]| ks.iter().map(|k| deviation[*k] as f64).sum::<f64>() / ks.len() as f64;
    let mut reasons = Vec::new();
    let mut say = |v: f64, zone: Zone| {
        if v >= 1.5 || v <= -1.5 {
            reasons.push(Reason::Band { zone, db: v as f32 });
        }
    };
    say(avg(&[1, 2]), Zone::Bass);
    say(avg(&[3, 4]), Zone::LowMids);
    say(avg(&[5, 6]), Zone::Mids);
    say(avg(&[7]), Zone::Presence);
    say(if band_limit.is_some() { avg(&[8]) } else { avg(&[8, 9]) }, Zone::Top);
    if let Some(f) = band_limit {
        reasons.push(Reason::BandLimit { khz: (f / 1000.0).floor() });
    }
    if confidence < 0.85 && g.iter().any(|v| *v != 0.0) {
        reasons.push(Reason::Weakened { pct: (confidence * 100.0) as f32 });
    }
    if reasons.iter().all(|r| matches!(r, Reason::BandLimit { .. })) {
        let ok = if g.iter().all(|v| *v == 0.0) { Reason::Balanced } else { Reason::NearReference };
        reasons.insert(0, ok);
    }
    Correction {
        curve: AutoEqCurve { bands_db: g.iter().map(|v| *v as f32).collect(), preamp_db: preamp as f32 },
        deviation,
        reasons,
        band_limit_hz: band_limit,
        mismatch_db: (mismatch * 10.0).round() as f32 / 10.0,
        confidence: confidence as f32,
    }
}


// ---------------------------------------------------------------- storage

/// Spectrum blob: 31 × f32 LE.
pub fn encode_spectrum(s: &[f32; BANDS]) -> Vec<u8> {
    s.iter().flat_map(|v| v.to_le_bytes()).collect()
}

pub fn decode_spectrum(b: &[u8]) -> Option<[f32; BANDS]> {
    (b.len() == BANDS * 4).then(|| std::array::from_fn(|i| f32::from_le_bytes([b[i * 4], b[i * 4 + 1], b[i * 4 + 2], b[i * 4 + 3]])))
}

/// One track's measured spectrum (from riff-engine).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TrackSpectrum {
    pub bands_db: [f32; BANDS],
    pub secs: f32,
}

/// A track of an analysis job and what it needs.
#[derive(Debug, Clone, PartialEq)]
pub struct AnalysisTrack {
    pub id: TrackId,
    pub path: PathBuf,
    pub cue_start: Option<f64>,
    pub cue_end: Option<f64>,
    pub duration: f64,
    /// Needs loudness (no ReplayGain tags, not analysed yet).
    pub loudness: bool,
    /// Needs a (current-version) spectrum.
    pub spectrum: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AnalysisJob {
    pub album_id: AlbumId,
    pub tracks: Vec<AnalysisTrack>,
}

/// Stored explanation (album_eq.explain JSON). Curves v3+ store the reference and the reasons as
/// data (`ref_info`, `why`) worded at read time in the UI language; `reference` / `reasons` are the
/// ready-made Russian texts of older rows (shown as they are until the curves are recomputed).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
struct Explain {
    #[serde(skip_serializing_if = "String::is_empty")]
    reference: String,
    deviation_db: Vec<f32>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    reasons: Vec<String>,
    band_limit_hz: Option<f32>,
    mismatch_db: f32,
    ref_info: Option<RefInfo>,
    why: Option<Vec<Reason>>,
}

impl Explain {
    fn reference_text(&self) -> String {
        self.ref_info.as_ref().map_or_else(|| self.reference.clone(), RefInfo::text)
    }

    fn reason_texts(&self) -> Vec<String> {
        self.why.as_ref().map_or_else(|| self.reasons.clone(), |w| w.iter().map(Reason::text).collect())
    }
}

/// In-memory lookup for the resolver.
#[derive(Debug, Default)]
pub struct AutoEqCache {
    curves: HashMap<AlbumId, AutoEqCurve>,
    albums: HashMap<AlbumId, AutoEqOverride>,
    tracks: HashMap<TrackId, AutoEqOverride>,
}

/// What applies to a track.
#[derive(Debug, Clone, PartialEq)]
pub enum AutoEqPick {
    /// Computed album correction (100 %; scale by the strength setting).
    Auto(AutoEqCurve),
    /// User curve (album or track override) — apply as is.
    User(AutoEqCurve),
}

const NEEDS_LOUDNESS: &str = "(loudness_at IS NULL AND (rg_track_gain IS NULL OR rg_album_gain IS NULL))";

/// The database part of `put_spectra` (inside the caller's transaction).
pub(crate) fn store_spectra(conn: &rusqlite::Connection, results: &[(TrackId, Option<TrackSpectrum>)]) -> Result<()> {
    let mut st = conn.prepare_cached("UPDATE tracks SET spectrum=?2, spectrum_secs=?3, spectrum_ver=?4 WHERE id=?1")?;
    for (id, s) in results {
        st.execute(params![id, s.map(|s| encode_spectrum(&s.bands_db)), s.map(|s| s.secs), SPECTRUM_VERSION])?;
    }
    Ok(())
}

fn is_flat(c: &AutoEqCurve) -> bool {
    c.bands_db.iter().all(|v| *v == 0.0) && c.preamp_db == 0.0
}

impl Library {
    fn eq_cache(&self) -> Result<Arc<AutoEqCache>> {
        if let Some(c) = self.auto_eq.read().as_ref() {
            return Ok(c.clone());
        }
        let mut cache = AutoEqCache::default();
        {
            let c = self.reader();
            let mut st = c.prepare("SELECT album_id, curve FROM album_eq WHERE curve IS NOT NULL")?;
            let rows = st.query_map([], |r| Ok((r.get::<_, AlbumId>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                let (id, json) = row?;
                if let Ok(curve) = serde_json::from_str::<AutoEqCurve>(&json) {
                    if !is_flat(&curve) {
                        cache.curves.insert(id, curve);
                    }
                }
            }
            let mut st = c.prepare("SELECT kind, id, value FROM eq_overrides")?;
            let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?)))?;
            for row in rows {
                let (kind, id, json) = row?;
                let Ok(o) = serde_json::from_str::<AutoEqOverride>(&json) else { continue };
                if kind == "track" {
                    cache.tracks.insert(id, o);
                } else {
                    cache.albums.insert(id, o);
                }
            }
        }
        let cache = Arc::new(cache);
        *self.auto_eq.write() = Some(cache.clone());
        Ok(cache)
    }

    /// Auto-EQ for a track: track override → album override → computed album curve.
    /// `None` = nothing to apply (off, flat, or not analysed). Cheap (in-memory).
    pub fn auto_eq_for(&self, track: TrackId, album: Option<AlbumId>) -> Option<AutoEqPick> {
        let c = self.eq_cache().ok()?;
        let user = |o: &AutoEqOverride| match o {
            AutoEqOverride::Off => None,
            AutoEqOverride::Curve { bands_db, preamp_db } => {
                Some(AutoEqPick::User(AutoEqCurve { bands_db: bands_db.clone(), preamp_db: *preamp_db }))
            }
        };
        if let Some(o) = c.tracks.get(&track) {
            return user(o);
        }
        let album = album?;
        if let Some(o) = c.albums.get(&album) {
            return user(o);
        }
        c.curves.get(&album).cloned().map(AutoEqPick::Auto)
    }

    /// Set (`Some`) or clear (`None`) the user override of an album (`kind = "album"`) or track.
    fn set_override(&self, kind: &str, id: i64, o: Option<&AutoEqOverride>) -> Result<()> {
        let w = self.writer();
        match o {
            Some(o) => {
                let o = sanitize_override(o);
                w.execute(
                    "INSERT INTO eq_overrides(kind,id,value) VALUES(?1,?2,?3) ON CONFLICT(kind,id) DO UPDATE SET value=excluded.value",
                    params![kind, id, serde_json::to_string(&o)?],
                )?
            }
            None => w.execute("DELETE FROM eq_overrides WHERE kind=?1 AND id=?2", params![kind, id])?,
        };
        drop(w);
        *self.auto_eq.write() = None;
        Ok(())
    }

    pub fn set_album_auto_eq_override(&self, album: AlbumId, o: Option<&AutoEqOverride>) -> Result<()> {
        self.set_override("album", album, o)
    }

    pub fn set_track_auto_eq_override(&self, track: TrackId, o: Option<&AutoEqOverride>) -> Result<()> {
        self.set_override("track", track, o)
    }

    /// Curve, override and explanation of one album. `strength` scales `effective` for auto curves.
    pub fn album_auto_eq(&self, album: AlbumId, strength: f32) -> Result<AlbumAutoEq> {
        let cache = self.eq_cache()?;
        let c = self.reader();
        let (curve, explain): (Option<String>, Option<String>) = c
            .query_row("SELECT curve, explain FROM album_eq WHERE album_id=?1", [album], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?
            .unwrap_or((None, None));
        let (done, total): (u32, u32) = c.query_row(
            "SELECT COUNT(CASE WHEN spectrum_ver=?2 THEN 1 END), COUNT(*) FROM tracks WHERE album_id=?1 AND missing=0",
            params![album, SPECTRUM_VERSION],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        drop(c);
        let auto: Option<AutoEqCurve> = curve.and_then(|j| serde_json::from_str(&j).ok());
        let ex: Explain = explain.and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default();
        let user = cache.albums.get(&album).cloned();
        let effective = match &user {
            Some(AutoEqOverride::Off) => None,
            Some(AutoEqOverride::Curve { bands_db, preamp_db }) => Some(AutoEqCurve { bands_db: bands_db.clone(), preamp_db: *preamp_db }),
            None => auto.as_ref().filter(|a| !is_flat(a)).map(|a| scale(a, strength)),
        };
        Ok(AlbumAutoEq {
            album_id: album,
            auto,
            user,
            effective,
            reasons: ex.reason_texts(),
            reference: ex.reference_text(),
            deviation_db: ex.deviation_db,
            band_limit_hz: ex.band_limit_hz,
            tracks_analyzed: done,
            tracks_total: total,
        })
    }

    // ------------------------------------------------------------ analysis pass (with loudness)

    /// `(analysed, total)` spectra over present in-library tracks.
    pub fn spectrum_status(&self) -> Result<(u64, u64)> {
        let c = self.reader();
        Ok(c.query_row(
            "SELECT COUNT(CASE WHEN spectrum_ver=?1 THEN 1 END), COUNT(*) FROM tracks WHERE in_library=1 AND missing=0",
            [SPECTRUM_VERSION],
            |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64)),
        )?)
    }

    /// `(fully analysed, total)` over present in-library tracks — the overall progress of the
    /// analysis pass. A track is fully analysed when the pass has nothing left to do for it: it
    /// has a current spectrum, and its loudness is measured or not needed (the file carries
    /// ReplayGain tags). Counts whole tracks, so the number moves with every analysed track whichever
    /// of the two measurements that file was missing; `total` is the same as `spectrum_status().1`.
    pub fn analysis_status(&self) -> Result<(u64, u64)> {
        let c = self.reader();
        Ok(c.query_row(
            &format!("SELECT COUNT(CASE WHEN NOT ({NEEDS_LOUDNESS} OR spectrum_ver IS NOT ?1) THEN 1 END), COUNT(*) FROM tracks WHERE in_library=1 AND missing=0"),
            [SPECTRUM_VERSION],
            |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64)),
        )?)
    }

    /// Albums (ascending) with in-library tracks that need loudness and/or a spectrum.
    pub fn analysis_pending_albums(&self) -> Result<Vec<AlbumId>> {
        let c = self.reader();
        let mut st = c.prepare(&format!(
            "SELECT DISTINCT album_id FROM tracks WHERE in_library=1 AND missing=0 AND album_id>0
             AND ({NEEDS_LOUDNESS} OR spectrum_ver IS NOT ?1) ORDER BY album_id"
        ))?;
        let v = st.query_map([SPECTRUM_VERSION], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        Ok(v)
    }

    /// The album's present tracks that need loudness and/or a spectrum (`None` = nothing).
    pub fn analysis_job(&self, album_id: AlbumId) -> Result<Option<AnalysisJob>> {
        let c = self.reader();
        let mut st = c.prepare_cached(&format!(
            "SELECT id, path, cue_start, cue_end, duration, {NEEDS_LOUDNESS}, spectrum_ver IS NOT ?2 FROM tracks
             WHERE album_id=?1 AND missing=0 AND ({NEEDS_LOUDNESS} OR spectrum_ver IS NOT ?2) ORDER BY disc_no, track_no, id"
        ))?;
        let tracks: Vec<AnalysisTrack> = st
            .query_map(params![album_id, SPECTRUM_VERSION], |r| {
                Ok(AnalysisTrack {
                    id: r.get(0)?,
                    path: PathBuf::from(r.get::<_, String>(1)?),
                    cue_start: r.get(2)?,
                    cue_end: r.get(3)?,
                    duration: r.get(4)?,
                    loudness: r.get(5)?,
                    spectrum: r.get(6)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok((!tracks.is_empty()).then_some(AnalysisJob { album_id, tracks }))
    }

    /// Store spectra (`None` = could not be analysed / silent: marked done until the file changes).
    pub fn put_spectra(&self, results: &[(TrackId, Option<TrackSpectrum>)]) -> Result<()> {
        let mut conn = self.writer();
        let tx = conn.transaction()?;
        store_spectra(&tx, results)?;
        tx.commit()?;
        Ok(())
    }

    /// Forget all spectra (full re-analysis on the next pass). Curves stay until recomputed.
    pub fn reset_spectra(&self) -> Result<()> {
        self.writer().execute("UPDATE tracks SET spectrum_ver=NULL", [])?;
        Ok(())
    }

    /// Rebuild the references and every album's curve from the stored spectra.
    /// Returns the number of albums with a curve (flat ones included).
    pub fn recompute_auto_eq(&self) -> Result<usize> {
        struct Acc {
            spectra: Vec<([f32; BANDS], f32)>,
            votes: HashMap<Cluster, usize>,
            artist: String,
        }
        let mut albums: HashMap<AlbumId, Acc> = HashMap::new();
        {
            let c = self.reader();
            let mut st = c.prepare(
                "SELECT t.album_id, t.genre, t.spectrum, t.spectrum_secs, COALESCE(a.artist, t.album_artist, t.artist)
                 FROM tracks t LEFT JOIN albums a ON a.id=t.album_id
                 WHERE t.in_library=1 AND t.missing=0 AND t.album_id>0 AND t.spectrum IS NOT NULL AND t.spectrum_ver=?1",
            )?;
            let mut rows = st.query([SPECTRUM_VERSION])?;
            while let Some(r) = rows.next()? {
                let album: AlbumId = r.get(0)?;
                let genre: String = r.get(1)?;
                let Some(s) = decode_spectrum(&r.get::<_, Vec<u8>>(2)?) else { continue };
                let secs: f64 = r.get::<_, Option<f64>>(3)?.unwrap_or(0.0);
                let a = albums.entry(album).or_insert_with(|| Acc { spectra: vec![], votes: HashMap::new(), artist: String::new() });
                if a.artist.is_empty() {
                    a.artist = r.get::<_, Option<String>>(4)?.unwrap_or_default().to_lowercase();
                }
                a.spectra.push((s, secs as f32));
                if let Some(cl) = cluster_of_genre(&genre) {
                    *a.votes.entry(cl).or_default() += 1;
                }
            }
        }
        // album shape + own cluster
        struct Album {
            id: AlbumId,
            shape: [f64; BANDS],
            ltas: [f32; BANDS],
            cluster: Option<Cluster>,
            artist: String,
        }
        let vote = |v: &HashMap<Cluster, usize>| v.iter().max_by_key(|(c, n)| (**n, std::cmp::Reverse(**c))).map(|(c, _)| *c);
        let mut list: Vec<Album> = albums
            .into_iter()
            .filter_map(|(id, a)| {
                let secs: f64 = a.spectra.iter().map(|s| s.1 as f64).sum();
                if secs < MIN_SECS {
                    return None;
                }
                let ltas = album_ltas(&a.spectra)?;
                Some(Album { id, shape: normalize(&ltas), ltas, cluster: vote(&a.votes), artist: a.artist })
            })
            .collect();
        list.sort_by_key(|a| a.id);
        // untagged albums inherit the artist's cluster
        let mut by_artist: HashMap<String, HashMap<Cluster, usize>> = HashMap::new();
        for a in &list {
            if let Some(c) = a.cluster {
                *by_artist.entry(a.artist.clone()).or_default().entry(c).or_default() += 1;
            }
        }
        for a in list.iter_mut() {
            if a.cluster.is_none() && !a.artist.is_empty() {
                a.cluster = by_artist.get(&a.artist).and_then(vote);
            }
        }
        // references: whole library, genre clusters (own ≥ MIN_CLUSTER_ALBUMS, blended with the
        // library from MIN_BLEND_ALBUMS), untagged albums → the closest-sounding reference
        let all: Vec<&[f64; BANDS]> = list.iter().map(|a| &a.shape).collect();
        let Some(global) = reference(&all) else {
            self.writer().execute("DELETE FROM album_eq", [])?;
            *self.auto_eq.write() = None;
            return Ok(0);
        };
        // labels are stored as data (`RefInfo`) and worded when read, in the UI language
        let global_label = RefInfo { cluster: None, albums: all.len(), blended: false, by_sound: false };
        // (reference, label, own = usable for untagged albums)
        let mut refs: HashMap<Cluster, (Reference, RefInfo, bool)> = HashMap::new();
        for cl in [Cluster::Rock, Cluster::Electronic, Cluster::HipHop, Cluster::Acoustic, Cluster::Other] {
            let members: Vec<&[f64; BANDS]> = list.iter().filter(|a| a.cluster == Some(cl)).map(|a| &a.shape).collect();
            let n = members.len();
            if n < MIN_BLEND_ALBUMS {
                continue;
            }
            let Some(r) = reference(&members) else { continue };
            if n >= MIN_CLUSTER_ALBUMS {
                refs.insert(cl, (r, RefInfo { cluster: Some(cl), albums: n, blended: false, by_sound: false }, true));
            } else {
                let w = n as f64 / MIN_CLUSTER_ALBUMS as f64;
                let label = RefInfo { cluster: Some(cl), albums: n, blended: true, by_sound: false };
                refs.insert(cl, (r.blend(&global, w), label, false));
            }
        }
        let pick = |a: &Album| -> (Option<Cluster>, Reference, RefInfo) {
            if let Some((r, l, _)) = a.cluster.and_then(|c| refs.get(&c)) {
                return (a.cluster, r.clone(), l.clone());
            }
            if a.cluster.is_none() {
                let best = refs
                    .iter()
                    .filter(|(_, (_, _, own))| *own)
                    .map(|(c, (r, l, _))| (r.distance(&a.shape), *c, r, l))
                    .min_by(|x, y| x.0.total_cmp(&y.0));
                if let Some((d, c, r, l)) = best {
                    if d < global.distance(&a.shape) {
                        return (Some(c), r.clone(), RefInfo { by_sound: true, ..l.clone() });
                    }
                }
            }
            (a.cluster, global.clone(), global_label.clone())
        };
        let now = crate::util::now_ms();
        // All the fitting happens here, before the writer is locked: the transaction below only
        // writes rows that are already computed.
        type EqRow = (AlbumId, &'static str, Vec<u8>, String, String);
        let mut rows: Vec<EqRow> = Vec::with_capacity(list.len());
        for a in &list {
            let (cluster, r, label) = pick(a);
            let fix = compute_curve(&a.shape, &r);
            let ex = Explain {
                deviation_db: fix.deviation.to_vec(),
                band_limit_hz: fix.band_limit_hz,
                mismatch_db: fix.mismatch_db,
                ref_info: Some(label),
                why: Some(fix.reasons),
                ..Default::default()
            };
            rows.push((
                a.id,
                cluster.map(|c| c.key()).unwrap_or(""),
                encode_spectrum(&a.ltas),
                serde_json::to_string(&fix.curve)?,
                serde_json::to_string(&ex)?,
            ));
        }
        {
            let mut conn = self.writer();
            let tx = conn.transaction()?;
            tx.execute("DELETE FROM album_eq", [])?;
            {
                let mut st = tx.prepare(
                    "INSERT INTO album_eq(album_id, cluster, spectrum, curve, explain, computed_at) VALUES(?1,?2,?3,?4,?5,?6)",
                )?;
                for (id, cluster, ltas, curve, explain) in &rows {
                    st.execute(params![id, cluster, ltas, curve, explain, now])?;
                }
            }
            crate::db::set_setting(&tx, "auto_eq_curves_ver", Some(&CURVES_VERSION.to_string()))?;
            tx.commit()?;
        }
        *self.auto_eq.write() = None;
        // the end of an analysis batch is an idle moment: keep the -wal file small
        self.maintain();
        Ok(list.len())
    }

    /// True when stored curves come from an older curve algorithm (or were never computed) while
    /// spectra exist → the analysis pass recomputes them first.
    pub fn auto_eq_curves_stale(&self) -> Result<bool> {
        let ver = self.get_setting("auto_eq_curves_ver")?.and_then(|v| v.parse::<u32>().ok());
        Ok(ver != Some(CURVES_VERSION) && self.spectrum_status()?.0 > 0)
    }

    /// Number of albums with a stored curve.
    pub fn auto_eq_curve_count(&self) -> Result<u64> {
        Ok(self.reader().query_row("SELECT COUNT(*) FROM album_eq WHERE curve IS NOT NULL", [], |r| r.get::<_, i64>(0))? as u64)
    }

    /// Stored cluster of an album (None = whole library) and its RMS mismatch (dB) — tools/debugging.
    pub fn album_eq_debug(&self, album: AlbumId) -> Result<(Option<Cluster>, f32)> {
        let r: Option<(String, Option<String>)> = self
            .read
            .lock()
            .query_row("SELECT cluster, explain FROM album_eq WHERE album_id=?1", [album], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        let Some((k, ex)) = r else { return Ok((None, 0.0)) };
        let m = ex.and_then(|j| serde_json::from_str::<Explain>(&j).ok()).map_or(0.0, |e| e.mismatch_db);
        Ok((Cluster::from_key(&k), m))
    }
}

/// Scale a curve (bands and preamp) by `s` (0..1), rounded to 0.1 dB.
pub fn scale(c: &AutoEqCurve, s: f32) -> AutoEqCurve {
    let s = s.clamp(0.0, 1.0);
    let r = |v: f32| (v * s * 10.0).round() / 10.0;
    AutoEqCurve { bands_db: c.bands_db.iter().map(|v| r(*v)).collect(), preamp_db: r(c.preamp_db) }
}

/// User curves: exactly 10 finite bands within ±12 dB, preamp within ±12 dB.
fn sanitize_override(o: &AutoEqOverride) -> AutoEqOverride {
    match o {
        AutoEqOverride::Off => AutoEqOverride::Off,
        AutoEqOverride::Curve { bands_db, preamp_db } => {
            let f = |v: f32| if v.is_finite() { v.clamp(-12.0, 12.0) } else { 0.0 };
            let mut b: Vec<f32> = bands_db.iter().map(|v| f(*v)).take(10).collect();
            b.resize(10, 0.0);
            AutoEqOverride::Curve { bands_db: b, preamp_db: f(*preamp_db) }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Pink-ish music-like spectrum: flat in band power with a gentle top roll-off.
    fn base() -> [f32; BANDS] {
        let c = centers();
        std::array::from_fn(|i| -20.0 - if c[i] > 5000.0 { 4.0 * (c[i] / 5000.0).log2() as f32 } else { 0.0 })
    }

    fn tilt(s: &[f32; BANDS], f: impl Fn(f64) -> f64) -> [f32; BANDS] {
        let c = centers();
        std::array::from_fn(|i| s[i] + f(c[i]) as f32)
    }

    #[test]
    fn genre_clusters() {
        assert_eq!(cluster_of_genre("Alternative Metal"), Some(Cluster::Rock));
        assert_eq!(cluster_of_genre("Electronic/Breakbeat"), Some(Cluster::Electronic));
        assert_eq!(cluster_of_genre("Ambient Techno, IDM, Ambient"), Some(Cluster::Electronic));
        assert_eq!(cluster_of_genre("Midwest Rap, Hip-Hop"), Some(Cluster::HipHop));
        assert_eq!(cluster_of_genre("Jazz, Rock, Stage & Screen"), Some(Cluster::Acoustic));
        assert_eq!(cluster_of_genre("Alternative-Rock, Alternative-Hip-Hop, Pop-Rock"), Some(Cluster::Rock));
        assert_eq!(cluster_of_genre("Pop"), Some(Cluster::Other));
        assert_eq!(cluster_of_genre("Pop, Rock"), Some(Cluster::Rock));
        assert_eq!(cluster_of_genre("Score"), Some(Cluster::Acoustic));
        assert_eq!(cluster_of_genre(""), None);
    }

    #[test]
    fn album_mean_is_power_weighted() {
        let a = [-10.0f32; BANDS];
        let b = [-20.0f32; BANDS];
        let m = album_ltas(&[(a, 100.0), (b, 100.0)]).unwrap();
        assert!((m[5] - (-12.6)).abs() < 0.1, "{}", m[5]);
        assert!(album_ltas(&[]).is_none());
    }

    #[test]
    fn balanced_album_is_flat() {
        let r = Reference::plain(normalize(&base()));
        // small random-ish wiggles (< dead zone) and a level offset: no correction
        let wig = tilt(&base(), |f| 0.6 * (f.ln() * 3.0).sin() - 7.0);
        let fix = compute_curve(&normalize(&wig), &r);
        assert!(fix.curve.bands_db.iter().all(|v| *v == 0.0), "{fix:?}");
        assert_eq!(fix.curve.preamp_db, 0.0);
        assert_eq!(fix.reasons, vec![Reason::Balanced]);
        assert_eq!(fix.reasons[0].text(), "tonal balance is fine");
    }

    #[test]
    fn bass_heavy_album_gets_a_gentle_bass_cut() {
        let r = Reference::plain(normalize(&base()));
        let boomy = tilt(&base(), |f| if f < 150.0 { 5.0 } else if f < 300.0 { 5.0 * (300.0 / f).log2() } else { 0.0 });
        let fix = compute_curve(&normalize(&boomy), &r);
        let g = &fix.curve.bands_db;
        assert!(g[1] < -2.5 && g[2] < -2.0, "{g:?}");
        assert!(g[5..].iter().all(|v| v.abs() < 0.6), "{g:?}");
        assert!(g.iter().all(|v| v.abs() <= MAX_DB as f32));
        assert!(fix.curve.preamp_db <= 0.0);
        assert!(fix.reasons.iter().any(|r| r.text().starts_with("boomy bass (+")), "{:?}", fix.reasons);
    }

    #[test]
    fn dull_album_gets_treble_and_headroom() {
        let r = Reference::plain(normalize(&base()));
        let dull = tilt(&base(), |f| if f > 2000.0 { -3.0 * (f / 2000.0).log2().min(3.0) } else { 0.0 });
        let fix = compute_curve(&normalize(&dull), &r);
        let g = &fix.curve.bands_db;
        assert!(g[8] > 2.0, "{g:?}");
        assert!(g[0..5].iter().all(|v| v.abs() < 0.6), "{g:?}");
        // headroom: preamp covers the summed boost
        let peak = (0..=120).map(|i| response_db(&g.map_f64(), 20.0 * 1000f64.powf(i as f64 / 120.0))).fold(0.0, f64::max);
        assert!(fix.curve.preamp_db as f64 <= -peak + 1e-6, "{} vs {peak}", fix.curve.preamp_db);
        assert!(fix.reasons.iter().any(|r| r.text().starts_with("dull top (−")), "{:?}", fix.reasons);
    }

    #[test]
    fn extreme_deviation_is_capped_and_lowpass_is_left_alone() {
        let r = Reference::plain(normalize(&base()));
        // −12 dB of treble + an MP3-style 16 kHz cliff
        let c = centers();
        let mut s = tilt(&base(), |f| if f > 3000.0 { -12.0 } else { 0.0 });
        for (i, v) in s.iter_mut().enumerate() {
            if c[i] > 15000.0 {
                *v = -120.0;
            }
        }
        let fix = compute_curve(&normalize(&s), &r);
        assert!(fix.curve.bands_db.iter().all(|v| v.abs() <= MAX_DB as f32), "{fix:?}");
        assert!(fix.band_limit_hz.is_some(), "{fix:?}");
        assert!(fix.curve.bands_db[9] <= 0.0, "no boost into a low-passed top: {fix:?}");
        // sub-bass only differences (< 40 Hz) never drive the curve
        let sub = tilt(&base(), |f| if f < 35.0 { 10.0 } else { 0.0 });
        assert!(compute_curve(&normalize(&sub), &r).curve.bands_db.iter().all(|v| *v == 0.0));
    }

    #[test]
    fn genre_sized_mismatch_is_attenuated_and_spread_widens_the_dead_zone() {
        let r = Reference::plain(normalize(&base()));
        // moderate fault vs. a whole different balance (orchestral-dark: −14 dB top, +6 dB low-mids)
        let mild = tilt(&base(), |f| if f > 4000.0 { -3.5 } else { 0.0 });
        let far = tilt(&base(), |f| if f > 4000.0 { -14.0 } else if (150.0..600.0).contains(&f) { 6.0 } else { 0.0 });
        let a = compute_curve(&normalize(&mild), &r);
        let b = compute_curve(&normalize(&far), &r);
        assert!(a.confidence > 0.99 && b.confidence < 0.5, "{} {}", a.confidence, b.confidence);
        assert!(b.curve.bands_db.iter().all(|v| *v <= 3.0), "boost cap: {b:?}");
        assert!(b.reasons.iter().any(|x| x.text().contains("correction reduced to")), "{:?}", b.reasons);
        // the same mild fault inside the library's normal spread → no correction
        let wide = Reference { spread: [4.0; BANDS], ..r.clone() };
        assert!(compute_curve(&normalize(&mild), &wide).curve.bands_db.iter().all(|v| *v == 0.0));
    }

    #[test]
    fn reference_is_the_median() {
        let a = normalize(&base());
        let b = normalize(&tilt(&base(), |f| if f < 100.0 { 6.0 } else { 0.0 }));
        let r = reference(&[&a, &a, &b]).unwrap();
        assert!((r.shape[5] - a[5]).abs() < 1e-9);
        assert!(r.spread[5].abs() < 1e-9, "two of three agree → MAD 0");
        assert!(r.distance(&a) < 1e-9 && r.distance(&b) > 1.0);
    }

    trait MapF64 {
        fn map_f64(&self) -> [f64; 10];
    }
    impl MapF64 for Vec<f32> {
        fn map_f64(&self) -> [f64; 10] {
            std::array::from_fn(|i| self[i] as f64)
        }
    }
}
