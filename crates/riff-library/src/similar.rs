//! "Sounds like this": similar tracks for «Радио по треку» and «Автопродолжение похожими»
//! (plus the per-track facts the smart shuffle needs, [`Library::shuffle_info`]).
//!
//! No extra analysis and no schema: everything comes from what the library already stores —
//! the long-term average spectrum (31 third-octave bands, `tracks.spectrum`), loudness (LUFS,
//! measured or implied by ReplayGain), the genre tag (coarse cluster from `autoeq`, plus the
//! exact tokens), the year, the artist and the user's own playlists.
//!
//! Distance between a seed and a candidate (lower = more similar):
//!
//! ```text
//!   1.00 · spectrum   RMS difference of the tonal shapes, each band z-scored over the library
//!                     (≈ 0.5 for sister tracks, ≈ 1.4 for two random tracks)
//! + 0.30 · loudness   |ΔLUFS| / 3 dB (capped): crushed masters vs dynamic ones
//! + 1.00 · genre      0 = same tags … 0.25 same cluster … 0.5 unknown … 1 different cluster
//!                     (0 for everybody when the seed's genre is unknown)
//! + 0.30 · year       |Δyear| / 12 (capped)
//! − 0.45 · playlists  1 = both tracks sit in one of the user's playlists; up to 0.6 when their
//!                     artists share playlists (hand-made playlists are the best genre hint)
//! − 0.12              same artist
//! + small noise       so a mix is not the same list every time
//! ```
//!
//! Genre cluster of a track: its own tag → the artist's usual cluster → what the artist's
//! playlist neighbours mostly are → the album's cluster by sound (auto-EQ). With several seeds
//! (auto-continue passes the last few played tracks) the distances are averaged, the newest seed
//! counting most.
//!
//! Candidates are in-library, present tracks **with a spectrum** within [`MAX_DISTANCE`]; the
//! ranking then goes through a diversity filter: at most two tracks of one artist in a row, never
//! the same album back-to-back (the newest seed counts as the track right before the list), and
//! a growing penalty / cap per artist and album so one band cannot take over the mix. If that
//! yields fewer than `n` (analysis still running, the seeds have no spectrum, or nothing close
//! enough), the list is topped up with related tracks — same artist, same genre cluster, shared
//! playlists, or (genre unknown on both sides) the same decade — ranked by the remaining terms.
//! Nothing related left → the list simply ends shorter than `n`.
//!
//! Speed: the features live in a compact in-memory matrix (27 f32 per track + a few scalars),
//! built on demand (≈ 15 ms for 4.4k tracks) and rebuilt only when the library changed (one cheap
//! fingerprint query). A warm query over 5k tracks takes 1–2 ms.

use crate::autoeq::{cluster_of_genre, decode_spectrum, normalize, Cluster, BANDS};
use crate::Library;
use anyhow::Result;
use parking_lot::Mutex;
use riff_core::TrackId;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::Arc;

/// Spectrum bands used for the shape: 40 Hz … 16 kHz (same range the auto-EQ trusts).
const LO: usize = 3;
const HI: usize = 29;
const NB: usize = HI - LO + 1;

const W_SPEC: f32 = 1.0;
const W_LOUD: f32 = 0.30;
const W_GENRE: f32 = 1.0;
const W_YEAR: f32 = 0.30;
const W_PLAYLIST: f32 = 0.45;
const ARTIST_BONUS: f32 = 0.12;
/// Uniform noise amplitude (±) added to every candidate's distance.
const NOISE: f32 = 0.10;
/// Spectrum candidates farther than this are not "similar": they only come back through the
/// related-tracks top-up (a far-off track that merely has a spectrum is a worse pick than an
/// unanalysed one of the same genre).
pub const MAX_DISTANCE: f32 = 1.5;
/// Spectrum term assumed for tracks without a spectrum in the top-up tier ("average").
const NO_SPEC: f32 = 1.0;

/// Stable artist identity for diversity rules and shuffle hints: the track artist (album artist
/// when empty), case/space-insensitive. 0 = unknown.
pub fn artist_key(artist: &str, album_artist: &str) -> u64 {
    let a = if artist.trim().is_empty() { album_artist } else { artist };
    let norm: String = a.trim().to_lowercase().split_whitespace().collect::<Vec<_>>().join(" ");
    if norm.is_empty() {
        return 0;
    }
    let mut h = std::collections::hash_map::DefaultHasher::new();
    norm.hash(&mut h);
    h.finish() | 1
}

fn token_hash(t: &str) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    t.hash(&mut h);
    h.finish()
}

/// Exact genre tokens ("Alternative Metal", "nu metal" …), normalised and hashed.
fn genre_tokens(genre: &str) -> Vec<u64> {
    let mut v: Vec<u64> = genre
        .to_lowercase()
        .split([',', ';', '/', '|', '\0'])
        .map(|t| t.trim().replace(['-', '_'], " "))
        .filter(|t| !t.is_empty())
        .map(|t| token_hash(&t))
        .collect();
    v.sort_unstable();
    v.dedup();
    v.truncate(6);
    v
}

/// One track's row in the feature matrix.
#[derive(Debug, Clone)]
struct Row {
    id: TrackId,
    album: i64,
    artist: u64,
    cluster: Option<Cluster>,
    tokens: Vec<u64>,
    year: Option<i32>,
    lufs: Option<f32>,
    /// Index into `Features::shapes` (× NB) or `u32::MAX`.
    shape: u32,
    /// User playlists containing the track (small sorted ids).
    playlists: Vec<u16>,
    /// Index into `Features::artist_playlists` or `u32::MAX`.
    artist_slot: u32,
    /// In the library and present on disk (may be suggested).
    candidate: bool,
}

/// The in-memory feature matrix.
#[derive(Debug, Default)]
pub struct Features {
    rows: Vec<Row>,
    index: HashMap<TrackId, u32>,
    /// z-scored tonal shapes, `NB` values per track that has a spectrum.
    shapes: Vec<f32>,
    /// Per artist: the user playlists any of their tracks is in (sorted).
    artist_playlists: Vec<Vec<u16>>,
    with_spectrum: usize,
    with_cluster: usize,
    candidates: usize,
}

impl Features {
    fn shape(&self, r: &Row) -> Option<&[f32]> {
        (r.shape != u32::MAX).then(|| &self.shapes[r.shape as usize * NB..(r.shape as usize + 1) * NB])
    }

    fn artist_lists(&self, r: &Row) -> &[u16] {
        if r.artist_slot == u32::MAX { &[] } else { &self.artist_playlists[r.artist_slot as usize] }
    }

    /// (candidate tracks with a spectrum, all candidate tracks).
    pub fn coverage(&self) -> (usize, usize) {
        (self.with_spectrum, self.candidates)
    }

    /// Candidate tracks whose genre cluster is known (tagged or inferred).
    pub fn with_cluster(&self) -> usize {
        self.with_cluster
    }
}

type Fingerprint = [i64; 7];

/// Lazy cache of the matrix (field of [`Library`]).
#[derive(Default)]
pub struct SimilarCache(Mutex<Option<(Fingerprint, Arc<Features>)>>);

/// Shape of a spectrum for comparison: level-independent (relative to its mid-band median),
/// lightly smoothed (1-2-1 over third-octaves), 40 Hz – 16 kHz.
fn raw_shape(spectrum: &[f32; BANDS]) -> [f32; NB] {
    let n = normalize(spectrum);
    std::array::from_fn(|k| {
        let b = LO + k;
        let (a, c) = (n[b.saturating_sub(1)], n[(b + 1).min(BANDS - 1)]);
        // a lossy low-pass cliff or digital silence must not dominate the distance
        ((a + 2.0 * n[b] + c) / 4.0).clamp(-60.0, 30.0) as f32
    })
}

#[derive(Default)]
struct Loaded {
    id: TrackId,
    artist: String,
    album_artist: String,
    album: i64,
    genre: String,
    year: Option<i32>,
    spectrum: Option<Vec<u8>>,
    lufs: Option<f64>,
    gain: Option<f64>,
    candidate: bool,
}

/// The best-supported cluster of a vote: a real genre beats "other"; ties → the smaller enum.
fn winner(votes: &HashMap<Cluster, u32>) -> Option<(Cluster, u32)> {
    votes.iter().map(|(c, n)| (*c, *n)).max_by_key(|(c, n)| (*c != Cluster::Other, *n, std::cmp::Reverse(*c)))
}

/// `memberships` = (playlist, track) pairs of the user's normal playlists.
fn build(rows: Vec<Loaded>, album_cluster: &HashMap<i64, Cluster>, memberships: &[(u16, TrackId)]) -> Features {
    let keys: Vec<u64> = rows.iter().map(|r| artist_key(&r.artist, &r.album_artist)).collect();
    let pos: HashMap<TrackId, usize> = rows.iter().enumerate().map(|(i, r)| (r.id, i)).collect();

    // Playlists per track and per artist. A playlist holding a big part of the library ("all my
    // favourites") says nothing about what goes together → ignored.
    let mut sizes: HashMap<u16, usize> = HashMap::new();
    for (p, _) in memberships {
        *sizes.entry(*p).or_default() += 1;
    }
    let too_big = (rows.len() / 4).max(400);
    let mut track_lists: Vec<Vec<u16>> = vec![Vec::new(); rows.len()];
    for (p, id) in memberships {
        if sizes[p] > too_big {
            continue;
        }
        if let Some(&i) = pos.get(id) {
            if !track_lists[i].contains(p) {
                track_lists[i].push(*p);
            }
        }
    }
    let mut artist_slot: HashMap<u64, u32> = HashMap::new();
    let mut artist_playlists: Vec<Vec<u16>> = Vec::new();
    for (i, lists) in track_lists.iter_mut().enumerate() {
        lists.sort_unstable();
        if keys[i] == 0 || lists.is_empty() {
            continue;
        }
        let slot = *artist_slot.entry(keys[i]).or_insert_with(|| {
            artist_playlists.push(Vec::new());
            artist_playlists.len() as u32 - 1
        });
        let set = &mut artist_playlists[slot as usize];
        for p in lists.iter() {
            if !set.contains(p) {
                set.push(*p);
            }
        }
    }
    for set in artist_playlists.iter_mut() {
        set.sort_unstable();
    }

    // Genre cluster: own tag → the artist's usual one → what the artist's playlist neighbours
    // mostly are → the album's cluster by sound (auto-EQ; a guess, so it comes last).
    let own: Vec<Option<Cluster>> = rows.iter().map(|r| cluster_of_genre(&r.genre)).collect();
    let mut votes: HashMap<u64, HashMap<Cluster, u32>> = HashMap::new();
    for (k, c) in keys.iter().zip(&own) {
        if let (true, Some(c)) = (*k != 0, c) {
            *votes.entry(*k).or_default().entry(*c).or_default() += 1;
        }
    }
    let usual: HashMap<u64, Cluster> = votes.iter().filter_map(|(k, v)| winner(v).map(|(c, _)| (*k, c))).collect();
    let direct = |i: usize| own[i].filter(|c| *c != Cluster::Other).or_else(|| usual.get(&keys[i]).copied()).or(own[i]);
    let mut per_playlist: HashMap<u16, HashMap<Cluster, u32>> = HashMap::new();
    for (i, lists) in track_lists.iter().enumerate() {
        if let Some(c) = direct(i).filter(|c| *c != Cluster::Other) {
            for p in lists {
                *per_playlist.entry(*p).or_default().entry(c).or_default() += 1;
            }
        }
    }
    let neighbours: HashMap<u64, Cluster> = artist_slot
        .iter()
        .filter_map(|(k, slot)| {
            let mut v: HashMap<Cluster, u32> = HashMap::new();
            for p in &artist_playlists[*slot as usize] {
                for (c, n) in per_playlist.get(p).into_iter().flatten() {
                    *v.entry(*c).or_default() += n;
                }
            }
            let total: u32 = v.values().sum();
            // a clear majority of at least a handful of tagged tracks
            winner(&v).filter(|(_, n)| *n >= 4 && *n * 2 > total).map(|(c, _)| (*k, c))
        })
        .collect();

    let shapes_raw: Vec<Option<[f32; NB]>> =
        rows.iter().map(|r| r.spectrum.as_deref().and_then(decode_spectrum).map(|s| raw_shape(&s))).collect();
    // Per-band mean / spread over the library → z-scores (bands that vary a lot between masters,
    // like sub-bass and air, do not drown out the mids).
    let n_shapes = shapes_raw.iter().flatten().count().max(1) as f32;
    let mut mean = [0f32; NB];
    for s in shapes_raw.iter().flatten() {
        for (m, v) in mean.iter_mut().zip(s) {
            *m += v / n_shapes;
        }
    }
    let mut sd = [0f32; NB];
    for s in shapes_raw.iter().flatten() {
        for k in 0..NB {
            sd[k] += (s[k] - mean[k]).powi(2) / n_shapes;
        }
    }
    for v in sd.iter_mut() {
        *v = v.sqrt().max(1.0); // ≥ 1 dB: tiny libraries / identical files
    }

    let mut f = Features { artist_playlists, ..Default::default() };
    f.rows.reserve(rows.len());
    for (i, r) in rows.iter().enumerate() {
        let shape = match &shapes_raw[i] {
            Some(s) => {
                f.shapes.extend((0..NB).map(|k| ((s[k] - mean[k]) / sd[k]).clamp(-3.0, 3.0)));
                (f.shapes.len() / NB - 1) as u32
            }
            None => u32::MAX,
        };
        let cluster = match direct(i) {
            Some(Cluster::Other) | None => neighbours.get(&keys[i]).copied().or_else(|| album_cluster.get(&r.album).copied()).or(direct(i)),
            c => c,
        };
        // measured loudness, else what the ReplayGain tag implies (RG 2.0: −18 LUFS reference)
        let lufs = r.lufs.or(r.gain.map(|g| crate::loudness::REF_LUFS - g)).filter(|l| l.is_finite()).map(|l| l as f32);
        if r.candidate {
            f.candidates += 1;
            f.with_spectrum += usize::from(shape != u32::MAX);
            f.with_cluster += usize::from(cluster.is_some());
        }
        f.index.insert(r.id, f.rows.len() as u32);
        f.rows.push(Row {
            id: r.id,
            album: r.album,
            artist: keys[i],
            cluster,
            tokens: genre_tokens(&r.genre),
            year: r.year.filter(|y| (1900..2100).contains(y)),
            lufs,
            shape,
            playlists: std::mem::take(&mut track_lists[i]),
            artist_slot: artist_slot.get(&keys[i]).copied().unwrap_or(u32::MAX),
            candidate: r.candidate,
        });
    }
    f
}

/// Genre term seed → candidate: 0 (same tags) … 1 (different cluster). A seed of unknown genre
/// says nothing about anybody → 0.
fn genre_distance(seed: &Row, cand: &Row) -> f32 {
    let Some(cs) = seed.cluster else { return 0.0 };
    let Some(cc) = cand.cluster else { return 0.5 };
    if cs != cc {
        return 1.0;
    }
    if seed.tokens.is_empty() || cand.tokens.is_empty() {
        return 0.2; // cluster inherited from the album / artist / playlists
    }
    let common = seed.tokens.iter().filter(|t| cand.tokens.contains(t)).count();
    let union = seed.tokens.len() + cand.tokens.len() - common;
    0.25 * (1.0 - common as f32 / union.max(1) as f32)
}

/// 0..1: how strongly the user's playlists tie two tracks together.
fn playlist_affinity(f: &Features, seed: &Row, cand: &Row) -> f32 {
    if seed.playlists.iter().any(|p| cand.playlists.contains(p)) {
        return 1.0;
    }
    if seed.artist == cand.artist {
        return 0.0; // the artist bonus covers it
    }
    let (a, b) = (f.artist_lists(seed), f.artist_lists(cand));
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let common = a.iter().filter(|p| b.contains(p)).count();
    0.6 * common as f32 / a.len().min(b.len()) as f32
}

/// Distance without the spectrum term.
fn meta_distance(f: &Features, seed: &Row, cand: &Row) -> f32 {
    let loud = match (seed.lufs, cand.lufs) {
        (Some(x), Some(y)) => ((x - y).abs() / 3.0).min(2.0),
        _ => 0.7,
    };
    let year = match (seed.year, cand.year) {
        (Some(x), Some(y)) => ((x - y).abs() as f32 / 12.0).min(1.5),
        _ => 0.6,
    };
    let artist = if seed.artist != 0 && seed.artist == cand.artist { ARTIST_BONUS } else { 0.0 };
    W_LOUD * loud + W_GENRE * genre_distance(seed, cand) + W_YEAR * year - W_PLAYLIST * playlist_affinity(f, seed, cand) - artist
}

fn spectrum_distance(a: &[f32], b: &[f32]) -> f32 {
    (a.iter().zip(b).map(|(x, y)| (x - y) * (x - y)).sum::<f32>() / NB as f32).sqrt()
}

/// One suggestion with its distance (for inspection / tests).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Similar {
    pub id: TrackId,
    /// Total distance including noise (lower = closer).
    pub distance: f32,
    /// Spectrum term alone (`None` = no spectrum on one side).
    pub spectrum: Option<f32>,
    /// Came from the related-tracks top-up (not within [`MAX_DISTANCE`] by sound).
    pub top_up: bool,
}

#[derive(Clone, Copy)]
struct Cand {
    row: u32,
    dist: f32,
    spec: Option<f32>,
}

/// xorshift64* → uniform −1..1.
fn noise(state: &mut u64) -> f32 {
    let mut x = *state;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    *state = x;
    ((x.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 40) as f32 / (1u64 << 23) as f32) - 1.0
}

/// The ranking + diversity selection on a built matrix (pure; `rng_seed` fixes the noise).
pub fn rank(f: &Features, seeds: &[TrackId], n: usize, exclude: &[TrackId], rng_seed: u64) -> Vec<Similar> {
    let seed_rows: Vec<&Row> = seeds.iter().filter_map(|id| f.index.get(id).map(|i| &f.rows[*i as usize])).collect();
    if seed_rows.is_empty() || n == 0 {
        return Vec::new();
    }
    // Newest seed (last) counts most: weights 1, 2, … n.
    let weights: Vec<f32> = (1..=seed_rows.len()).map(|k| k as f32).collect();
    let wsum: f32 = weights.iter().sum();
    let seed_shapes: Vec<(f32, &[f32])> = seed_rows.iter().zip(&weights).filter_map(|(r, w)| f.shape(r).map(|s| (*w, s))).collect();
    let shape_w: f32 = seed_shapes.iter().map(|(w, _)| w).sum();

    let skip: HashSet<TrackId> = seeds.iter().chain(exclude).copied().collect();
    let mut state = rng_seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    let meta = |r: &Row| seed_rows.iter().zip(&weights).map(|(s, w)| w * meta_distance(f, s, r)).sum::<f32>() / wsum;

    // Tier 1: close by sound. Tier 2 (top-up): related tracks, a spectrum is not required.
    let mut tier1: Vec<Cand> = Vec::new();
    let mut tier2: Vec<Cand> = Vec::new();
    let seed_clusters: Vec<Cluster> = seed_rows.iter().filter_map(|s| s.cluster).collect();
    for (i, r) in f.rows.iter().enumerate() {
        if !r.candidate || skip.contains(&r.id) {
            continue;
        }
        let jitter = NOISE * noise(&mut state);
        // A similar spectrum is weak evidence: a track of another genre never counts as "close".
        let other_genre = !seed_clusters.is_empty() && r.cluster.is_some_and(|c| !seed_clusters.contains(&c));
        let related = || {
            seed_rows.iter().any(|s| {
                let tie = playlist_affinity(f, s, r);
                // same artist · same playlist · artists sharing playlists (within the genre)
                (s.artist != 0 && s.artist == r.artist) || tie >= 1.0 || (tie > 0.0 && !other_genre)
            }) || r.cluster.is_some_and(|c| seed_clusters.contains(&c))
                // nobody knows the genre: at least the same era
                || (seed_clusters.is_empty() && r.cluster.is_none() && seed_rows.iter().any(|s| matches!((s.year, r.year), (Some(a), Some(b)) if (a - b).abs() <= 10)))
        };
        match (f.shape(r), shape_w > 0.0) {
            (Some(shape), true) => {
                let spec = seed_shapes.iter().map(|(w, s)| w * spectrum_distance(s, shape)).sum::<f32>() / shape_w;
                let dist = W_SPEC * spec + meta(r) + jitter;
                if dist <= MAX_DISTANCE && !other_genre {
                    tier1.push(Cand { row: i as u32, dist, spec: Some(spec) });
                } else if related() {
                    tier2.push(Cand { row: i as u32, dist, spec: Some(spec) });
                }
            }
            _ if related() => tier2.push(Cand { row: i as u32, dist: W_SPEC * NO_SPEC + meta(r) + jitter, spec: None }),
            _ => {}
        }
    }
    tier1.sort_by(|a, b| a.dist.total_cmp(&b.dist));
    tier2.sort_by(|a, b| a.dist.total_cmp(&b.dist));

    // Diversity selection: walk the ranking, the newest seed being the track right before.
    let last = seed_rows[seed_rows.len() - 1];
    let mut prev_artist = last.artist;
    let mut prev_album = last.album;
    let mut run = 1usize;
    let mut per_artist: HashMap<u64, usize> = HashMap::new();
    let mut per_album: HashMap<i64, usize> = HashMap::new();
    let artist_cap = (n / 6).max(3);
    let album_cap = (n / 12).max(2);
    let mut out: Vec<Similar> = Vec::with_capacity(n);
    // Looking further than a few screens down a ranking only trades similarity away.
    tier1.truncate((n * 8).max(200));
    tier2.truncate((n * 8).max(200));
    let pools = [tier1, tier2];
    let mut used = [vec![false; pools[0].len()], vec![false; pools[1].len()]];
    'fill: while out.len() < n {
        // Close tracks first at every step; the top-up only when no close one fits the rules
        // (e.g. the only close ones left are from the album that just played).
        for (tier, pool) in pools.iter().enumerate() {
            // pass 0: all rules; pass 1: the per-artist/album totals may be exceeded
            for relaxed in [false, true] {
                let mut best: Option<(usize, f32)> = None;
                for (k, c) in pool.iter().enumerate() {
                    if used[tier][k] {
                        continue;
                    }
                    if best.is_some_and(|(_, b)| c.dist >= b) {
                        break; // sorted: nothing further down can beat the adjusted best
                    }
                    let r = &f.rows[c.row as usize];
                    let seen_artist = if r.artist != 0 { per_artist.get(&r.artist).copied().unwrap_or(0) } else { 0 };
                    let seen_album = if r.album > 0 { per_album.get(&r.album).copied().unwrap_or(0) } else { 0 };
                    if r.album > 0 && r.album == prev_album {
                        continue; // never the same album back-to-back
                    }
                    if r.artist != 0 && r.artist == prev_artist && run >= 2 {
                        continue; // at most two in a row by one artist
                    }
                    if !relaxed && (seen_artist >= artist_cap || seen_album >= album_cap) {
                        continue;
                    }
                    let adj = c.dist + 0.08 * seen_artist as f32 + 0.06 * seen_album as f32;
                    if best.is_none_or(|(_, b)| adj < b) {
                        best = Some((k, adj));
                    }
                }
                if let Some((k, _)) = best {
                    used[tier][k] = true;
                    let c = pool[k];
                    let r = &f.rows[c.row as usize];
                    run = if r.artist != 0 && r.artist == prev_artist { run + 1 } else { 1 };
                    prev_artist = r.artist;
                    prev_album = r.album;
                    if r.artist != 0 {
                        *per_artist.entry(r.artist).or_default() += 1;
                    }
                    if r.album > 0 {
                        *per_album.entry(r.album).or_default() += 1;
                    }
                    out.push(Similar { id: r.id, distance: c.dist, spectrum: c.spec, top_up: tier == 1 });
                    continue 'fill;
                }
            }
        }
        break; // nothing left that fits the rules
    }
    out
}

/// What the shuffle modes need to know about a track (→ `riff_engine::ShuffleHint` in the glue).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ShuffleInfo {
    /// [`artist_key`]; 0 = unknown.
    pub artist: u64,
    /// Album id; 0 = none.
    pub album: u64,
    /// Disc × 1000 + track number.
    pub album_pos: u32,
    /// Smart-shuffle preference, see [`recency_weight`].
    pub weight: f32,
}

/// Smart shuffle "slightly prefers what was not played recently": never played 1.25 · long ago
/// (> 3 months) 1.15 · normal 1.0 · within two weeks 0.85 · two days 0.65 · six hours 0.45.
pub fn recency_weight(last_played: Option<i64>, play_count: u32, now_ms: i64) -> f32 {
    const HOUR: i64 = 3_600_000;
    match last_played {
        None if play_count == 0 => 1.25,
        None => 1.0,
        Some(t) => match now_ms - t {
            d if d < 6 * HOUR => 0.45,
            d if d < 48 * HOUR => 0.65,
            d if d < 14 * 24 * HOUR => 0.85,
            d if d > 90 * 24 * HOUR => 1.15,
            _ => 1.0,
        },
    }
}

impl Library {
    /// The feature matrix (cached; rebuilt when tracks, spectra, loudness or playlists changed).
    pub fn similar_features(&self) -> Result<Arc<Features>> {
        let conn = self.reader();
        let fp: Fingerprint = conn.query_row(
            "SELECT COUNT(*), COUNT(spectrum), COUNT(loudness_lufs), COALESCE(SUM(id),0), COALESCE(SUM(file_mtime),0),
                    COALESCE(SUM(missing),0) + 3*COALESCE(SUM(in_library),0) + 7*(SELECT COUNT(*) FROM album_eq),
                    (SELECT COUNT(*) + COALESCE(SUM(track_id),0) FROM playlist_items)
             FROM tracks",
            [],
            |r| Ok([r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?]),
        )?;
        if let Some((k, f)) = self.similar.0.lock().as_ref() {
            if *k == fp {
                return Ok(f.clone());
            }
        }
        let rows: Vec<Loaded> = conn
            .prepare(
                "SELECT id, artist, album_artist, album_id, genre, year, spectrum, loudness_lufs,
                        COALESCE(rg_track_gain, rg_calc_track_gain),
                        -- duration 0 = a file the scanner could not read (unfinished download): never suggest it
                        missing=0 AND in_library=1 AND duration > 0
                 FROM tracks",
            )?
            .query_map([], |r| {
                Ok(Loaded {
                    id: r.get(0)?,
                    artist: r.get(1)?,
                    album_artist: r.get(2)?,
                    album: r.get(3)?,
                    genre: r.get(4)?,
                    year: r.get(5)?,
                    spectrum: r.get(6)?,
                    lufs: r.get(7)?,
                    gain: r.get(8)?,
                    candidate: r.get(9)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        let album_cluster: HashMap<i64, Cluster> = conn
            .prepare("SELECT album_id, cluster FROM album_eq WHERE cluster != ''")?
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
            .filter_map(|x| x.ok())
            .filter_map(|(id, c)| cluster_from_key(&c).map(|c| (id, c)))
            .collect();
        // the user's own (normal) playlists; ids → small numbers
        let mut playlist_no: HashMap<String, u16> = HashMap::new();
        let memberships: Vec<(u16, TrackId)> = conn
            .prepare("SELECT i.playlist_id, i.track_id FROM playlist_items i JOIN playlists p ON p.id = i.playlist_id WHERE p.kind = 'normal'")?
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, TrackId>(1)?)))?
            .filter_map(|x| x.ok())
            .map(|(p, t)| {
                let next = playlist_no.len() as u16;
                (*playlist_no.entry(p).or_insert(next), t)
            })
            .collect();
        drop(conn);
        let f = Arc::new(build(rows, &album_cluster, &memberships));
        *self.similar.0.lock() = Some((fp, f.clone()));
        Ok(f)
    }

    /// Up to `n` tracks that sound like `seeds` (oldest → newest; the newest counts most and is
    /// treated as the track playing right before the list). Seeds and `exclude` never come back.
    /// Different on every call (small randomness); see the module docs for the rules.
    pub fn similar_tracks(&self, seeds: &[TrackId], n: usize, exclude: &[TrackId]) -> Result<Vec<TrackId>> {
        let seed = crate::util::now_ms() as u64 ^ (seeds.first().copied().unwrap_or(0) as u64).rotate_left(32);
        Ok(self.similar_ranked(seeds, n, exclude, seed)?.into_iter().map(|s| s.id).collect())
    }

    /// Like [`Library::similar_tracks`] with a fixed noise seed and the distances (tests, tools).
    pub fn similar_ranked(&self, seeds: &[TrackId], n: usize, exclude: &[TrackId], rng_seed: u64) -> Result<Vec<Similar>> {
        Ok(rank(&*self.similar_features()?, seeds, n, exclude, rng_seed))
    }

    /// Artist / album / recency per track for the shuffle modes, in the order of `ids`
    /// (in-memory snapshot lookup). Unknown ids (Spotify tracks …) get neutral values.
    pub fn shuffle_info(&self, ids: &[TrackId]) -> Result<Vec<ShuffleInfo>> {
        let (snap, index) = self.cache()?;
        let now = crate::util::now_ms();
        Ok(ids
            .iter()
            .map(|id| match index.get(id) {
                Some(i) => {
                    let t = &snap.tracks[*i];
                    ShuffleInfo {
                        artist: artist_key(&t.artist, &t.album_artist),
                        album: t.album_id.max(0) as u64,
                        album_pos: t.disc_no.unwrap_or(1).min(999) * 1000 + t.track_no.unwrap_or(0).min(999),
                        weight: recency_weight(t.last_played, t.play_count, now),
                    }
                }
                None => ShuffleInfo { artist: 0, album: 0, album_pos: 0, weight: 1.0 },
            })
            .collect())
    }
}

/// `album_eq.cluster` stores the cluster key ("rock", "hiphop" …) — the same spelling as the
/// enum's serde names.
fn cluster_from_key(stored: &str) -> Option<Cluster> {
    serde_json::from_value(serde_json::Value::String(stored.to_lowercase())).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A synthetic spectrum: `tilt` dB/octave from 1 kHz, plus a bass shelf.
    fn spectrum(tilt: f32, bass: f32) -> Vec<u8> {
        let s: [f32; BANDS] = std::array::from_fn(|b| {
            let oct = (b as f32 - 17.0) / 3.0;
            -30.0 + tilt * oct + if b < 8 { bass } else { 0.0 }
        });
        crate::autoeq::encode_spectrum(&s)
    }

    struct T {
        id: TrackId,
        artist: &'static str,
        album: i64,
        genre: &'static str,
        year: i32,
        tilt: f32,
        bass: f32,
        lufs: f64,
        spec: bool,
    }

    fn loaded(t: &T) -> Loaded {
        Loaded {
            id: t.id,
            artist: t.artist.into(),
            album_artist: String::new(),
            album: t.album,
            genre: t.genre.into(),
            year: Some(t.year),
            spectrum: t.spec.then(|| spectrum(t.tilt, t.bass)),
            lufs: Some(t.lufs),
            gain: None,
            candidate: true,
        }
    }

    /// 6 "metal" bands × 2 albums × 5 tracks (bright, loud; ids 1..=60), 6 "ambient" artists
    /// likewise (dark, quiet; ids 61..=120), 20 metal tracks without a spectrum (ids 121..=140).
    fn world_rows() -> Vec<Loaded> {
        let mut v: Vec<T> = Vec::new();
        let metal = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"];
        let ambient = ["Mist", "Fog", "Haze", "Dew", "Rime", "Frost"];
        let mut id = 0;
        for (a, name) in metal.iter().enumerate() {
            for al in 0..2 {
                for t in 0..5 {
                    id += 1;
                    v.push(T { id, artist: name, album: (a * 2 + al + 1) as i64, genre: "Metal", year: 2004 + a as i32, tilt: -3.0 - 0.1 * t as f32 - 0.05 * a as f32, bass: 2.0, lufs: -8.0 - 0.2 * t as f64, spec: true });
                }
            }
        }
        for (a, name) in ambient.iter().enumerate() {
            for al in 0..2 {
                for t in 0..5 {
                    id += 1;
                    v.push(T { id, artist: name, album: (100 + a * 2 + al) as i64, genre: "Ambient", year: 1996 + a as i32, tilt: -6.5 - 0.1 * t as f32, bass: 8.0, lufs: -17.0 - 0.2 * t as f64, spec: true });
                }
            }
        }
        for t in 0..20 {
            id += 1;
            v.push(T { id, artist: if t % 2 == 0 { "Omega" } else { "Sigma" }, album: 200 + t / 5, genre: "Metal", year: 2006, tilt: 0.0, bass: 0.0, lufs: -8.5, spec: false });
        }
        v.iter().map(loaded).collect()
    }

    fn world() -> Features {
        build(world_rows(), &HashMap::new(), &[])
    }

    fn row(f: &Features, id: TrackId) -> &Row {
        &f.rows[f.index[&id] as usize]
    }

    #[test]
    fn similar_tracks_share_sound_and_genre() {
        let f = world();
        assert_eq!(f.coverage(), (120, 140));
        assert_eq!(f.with_cluster(), 140);
        // seed: a metal track → the first 30 are metal with spectra; ambient never shows up
        let got = rank(&f, &[3], 30, &[], 7);
        assert_eq!(got.len(), 30);
        assert!(got.iter().all(|s| row(&f, s.id).cluster == Some(Cluster::Rock)), "metal only");
        assert!(got.iter().all(|s| s.spectrum.is_some() && !s.top_up && s.distance <= MAX_DISTANCE), "close by sound first");
        assert!(!got.iter().any(|s| s.id == 3), "the seed is not suggested");
        // and the other way round
        let got = rank(&f, &[75], 30, &[], 7);
        assert!(got.iter().all(|s| row(&f, s.id).cluster == Some(Cluster::Electronic)));
        // excluded ids stay out
        let ex: Vec<TrackId> = (1..=30).collect();
        let got = rank(&f, &[45], 20, &ex, 7);
        assert!(got.iter().all(|s| s.id > 30));
        // unknown seed / n = 0 → empty
        assert!(rank(&f, &[9999], 10, &[], 1).is_empty());
        assert!(rank(&f, &[3], 0, &[], 1).is_empty());
    }

    #[test]
    fn diversity_rules_hold() {
        let f = world();
        for seed_track in [1, 17, 33, 58, 61, 99] {
            for rng in 0..25 {
                let got = rank(&f, &[seed_track], 50, &[], rng);
                assert!(got.len() >= 40, "{} results", got.len());
                let mut ids: Vec<TrackId> = got.iter().map(|s| s.id).collect();
                ids.sort_unstable();
                ids.dedup();
                assert_eq!(ids.len(), got.len(), "no duplicates");
                // sequence including the seed in front
                let seq: Vec<&Row> = std::iter::once(row(&f, seed_track)).chain(got.iter().map(|s| row(&f, s.id))).collect();
                for w in seq.windows(2) {
                    assert!(w[0].album != w[1].album, "same album back-to-back (seed {seed_track}, rng {rng})");
                }
                for w in seq.windows(3) {
                    assert!(!(w[0].artist == w[1].artist && w[1].artist == w[2].artist), "three in a row by one artist");
                }
                // no artist takes over: 6 comparable bands → nobody gets more than a third
                let mut per: HashMap<u64, usize> = HashMap::new();
                for s in &got {
                    *per.entry(row(&f, s.id).artist).or_default() += 1;
                }
                assert!(per.values().all(|n| *n <= got.len() / 3 + 1), "{per:?}");
            }
        }
    }

    #[test]
    fn tops_up_from_genre_and_artist_when_spectra_are_missing() {
        let f = world();
        // 60 metal tracks have spectra (59 without the seed) → asking for 70 pulls unanalysed metal
        let got = rank(&f, &[3], 70, &[], 3);
        assert_eq!(got.len(), 70);
        let top_up: Vec<&Similar> = got.iter().filter(|s| s.top_up).collect();
        assert_eq!(top_up.len(), 11);
        assert!(top_up.iter().all(|s| (121..=140).contains(&s.id) && s.spectrum.is_none()));
        assert!(got.iter().position(|s| s.top_up).unwrap() >= 55, "top-up only once the close ones run out");
        assert!(got.iter().all(|s| row(&f, s.id).cluster == Some(Cluster::Rock)), "never the other genre");
        // a seed without a spectrum: ranked by genre / year / loudness / artist only
        let got = rank(&f, &[121], 30, &[], 3);
        assert_eq!(got.len(), 30);
        assert!(got.iter().all(|s| s.spectrum.is_none() && row(&f, s.id).cluster == Some(Cluster::Rock)));
        // its own artist is preferred but capped by the "two in a row" rule
        let omega = row(&f, 121).artist;
        assert!(got.iter().take(6).any(|s| row(&f, s.id).artist == omega));
    }

    #[test]
    fn several_seeds_newest_counts_most_and_noise_varies() {
        let f = world();
        // one metal seed after four ambient ones: mostly ambient is too far from the blend, so
        // what comes back follows the genres of the seeds, the newest one included
        let got = rank(&f, &[61, 62, 71, 72, 5], 20, &[], 1);
        assert!(!got.is_empty());
        let got = rank(&f, &[5, 6, 61], 10, &[], 1);
        assert!(got.iter().filter(|s| row(&f, s.id).cluster == Some(Cluster::Electronic)).count() >= 5, "newest seed leads");
        // the same request with another noise seed gives another order, same seed → identical
        let a = rank(&f, &[3], 20, &[], 1);
        let b = rank(&f, &[3], 20, &[], 1);
        let c = rank(&f, &[3], 20, &[], 2);
        assert_eq!(a, b);
        assert_ne!(a.iter().map(|s| s.id).collect::<Vec<_>>(), c.iter().map(|s| s.id).collect::<Vec<_>>());
    }

    #[test]
    fn clusters_are_inherited_and_keys_are_stable() {
        assert_eq!(artist_key("  Linkin   Park ", ""), artist_key("linkin park", "x"));
        assert_eq!(artist_key("", "Various"), artist_key("various", ""));
        assert_eq!(artist_key("", ""), 0);
        assert_ne!(artist_key("A", ""), artist_key("B", ""));
        assert_eq!(genre_tokens("Nu-Metal; Alt. Rock"), genre_tokens("alt. rock / nu metal"));
        // an untagged track takes its artist's usual cluster; the album's sound cluster is the last resort
        let mk = |id, artist: &str, album, genre: &str| Loaded { id, artist: artist.into(), album, genre: genre.into(), gain: Some(-9.0), candidate: true, ..Default::default() };
        let rows = vec![mk(1, "Band", 1, "Thrash Metal"), mk(2, "Band", 1, "Metal"), mk(3, "Band", 2, ""), mk(4, "Other", 3, ""), mk(5, "Band", 4, ""), mk(6, "Solo", 4, "")];
        let f = build(rows, &HashMap::from([(4, Cluster::Electronic)]), &[]);
        assert_eq!(row(&f, 3).cluster, Some(Cluster::Rock));
        assert_eq!(row(&f, 4).cluster, None);
        assert_eq!(row(&f, 5).cluster, Some(Cluster::Rock), "the artist's tags beat the album's sound cluster");
        assert_eq!(row(&f, 6).cluster, Some(Cluster::Electronic));
        assert_eq!(row(&f, 1).lufs, Some(-9.0), "−18 − (−9) from the ReplayGain tag");
    }

    #[test]
    fn playlists_tie_tracks_and_untagged_artists_together() {
        // Untagged band "Nova" (ids 201..=205, spectrum like the metal ones) and an untagged
        // ambient-sounding "Void" (206..=210). The user's playlist 0 holds metal + two Nova tracks.
        let mut rows = world_rows();
        for t in 0..5 {
            rows.push(Loaded { id: 201 + t, artist: "Nova".into(), album: 300, year: Some(2008), spectrum: Some(spectrum(-3.2, 2.0)), lufs: Some(-8.3), candidate: true, ..Default::default() });
            rows.push(Loaded { id: 206 + t, artist: "Void".into(), album: 301, year: Some(2008), spectrum: Some(spectrum(-3.2, 2.0)), lufs: Some(-8.3), candidate: true, ..Default::default() });
        }
        let lists: Vec<(u16, TrackId)> = [1, 2, 11, 12, 21, 22, 31, 201, 202].iter().map(|t| (0u16, *t as TrackId)).chain([(1u16, 61), (1, 62), (1, 71)]).collect();
        let f = build(rows, &HashMap::new(), &lists);
        // Nova's genre comes from its playlist neighbours; Void stays unknown
        assert_eq!(row(&f, 203).cluster, Some(Cluster::Rock), "all of the artist's tracks, not only the listed ones");
        assert_eq!(row(&f, 206).cluster, None);
        // affinity: same playlist 1.0 · artists sharing a playlist 0.6 · nothing in common 0
        assert_eq!(playlist_affinity(&f, row(&f, 1), row(&f, 201)), 1.0);
        assert!((playlist_affinity(&f, row(&f, 3), row(&f, 204)) - 0.6).abs() < 1e-6);
        assert_eq!(playlist_affinity(&f, row(&f, 3), row(&f, 61)), 0.0);
        assert_eq!(playlist_affinity(&f, row(&f, 3), row(&f, 4)), 0.0, "same artist: covered by the artist bonus");
        // → for a metal seed from that playlist, Nova ranks clearly ahead of the twin-sounding Void
        let got = rank(&f, &[1], 60, &[], 5);
        let first = |lo: TrackId, hi: TrackId| got.iter().position(|s| (lo..=hi).contains(&s.id)).unwrap_or(usize::MAX);
        assert!(first(201, 205) < first(206, 210), "Nova {} vs Void {}", first(201, 205), first(206, 210));
        assert!(first(201, 205) < 15);
        // an untagged seed (Void): genre says nothing, sound + year + loudness decide — no ambient
        let got = rank(&f, &[206], 30, &[], 5);
        assert!(got.iter().all(|s| row(&f, s.id).cluster != Some(Cluster::Electronic)));
    }

    #[test]
    fn recency_weights() {
        const H: i64 = 3_600_000;
        let now = 1_800_000_000_000;
        assert_eq!(recency_weight(None, 0, now), 1.25);
        assert_eq!(recency_weight(None, 3, now), 1.0);
        assert_eq!(recency_weight(Some(now - H), 5, now), 0.45);
        assert_eq!(recency_weight(Some(now - 30 * H), 5, now), 0.65);
        assert_eq!(recency_weight(Some(now - 5 * 24 * H), 5, now), 0.85);
        assert_eq!(recency_weight(Some(now - 40 * 24 * H), 5, now), 1.0);
        assert_eq!(recency_weight(Some(now - 200 * 24 * H), 5, now), 1.15);
    }

    /// 5k tracks: a warm query must stay far below 20 ms.
    #[test]
    fn query_is_fast_for_5k_tracks() {
        let rows: Vec<Loaded> = (0..5000)
            .map(|i| Loaded {
                id: i + 1,
                artist: format!("Artist {}", i % 300),
                album: i / 11 + 1,
                genre: ["Rock", "Electronic", "Hip-Hop", "Jazz", ""][(i % 5) as usize].into(),
                year: Some(1980 + (i % 40) as i32),
                spectrum: Some(spectrum(-3.0 - (i % 17) as f32 * 0.2, (i % 7) as f32)),
                lufs: Some(-8.0 - (i % 10) as f64),
                candidate: true,
                ..Default::default()
            })
            .collect();
        let lists: Vec<(u16, TrackId)> = (0..900).map(|k| ((k % 15) as u16, (k * 5 + 1) as TrackId)).collect();
        let t = std::time::Instant::now();
        let f = build(rows, &HashMap::new(), &lists);
        let built = t.elapsed();
        let t = std::time::Instant::now();
        let mut total = 0;
        for k in 0..20 {
            total += rank(&f, &[1 + k * 37, 2 + k * 41, 3, 4, 5], 50, &[], k as u64).len();
        }
        let per_query = t.elapsed() / 20;
        println!("5k tracks: build {built:?}, query {per_query:?}");
        assert_eq!(total, 20 * 50);
        // debug builds are ~20× slower than release; the budget is for release
        let budget = if cfg!(debug_assertions) { 300 } else { 20 };
        assert!(per_query.as_millis() < budget, "{per_query:?}");
    }

    /// Mixes on a real library: `RIFF_TEST_DB=<dir with library.sqlite>` (a COPY — never the live
    /// one) `cargo test -p riff-library --release real_radio -- --ignored --nocapture`.
    /// `RIFF_RADIO_SEEDS="metallica - battery;aphex twin"` picks seeds by "artist - title" substring.
    #[test]
    #[ignore]
    fn real_radio_mixes() {
        let Ok(dir) = std::env::var("RIFF_TEST_DB") else { return };
        let lib = Library::open(crate::LibraryPaths::in_dir(std::path::Path::new(&dir))).unwrap();
        let t = std::time::Instant::now();
        let f = lib.similar_features().unwrap();
        let cold = t.elapsed();
        let (with, all) = f.coverage();
        println!(
            "coverage: {with} of {all} tracks have a spectrum ({:.0} %), {} have a genre cluster ({:.0} %); matrix built in {cold:?}",
            100.0 * with as f64 / all.max(1) as f64,
            f.with_cluster(),
            100.0 * f.with_cluster() as f64 / all.max(1) as f64
        );
        let snap = lib.snapshot().unwrap();
        let by_id: HashMap<TrackId, &riff_core::Track> = snap.tracks.iter().map(|t| (t.id, t)).collect();
        let wanted = std::env::var("RIFF_RADIO_SEEDS").unwrap_or_default();
        let seeds: Vec<TrackId> = wanted
            .split(';')
            .filter(|s| !s.trim().is_empty())
            .filter_map(|w| {
                let w = w.trim().to_lowercase();
                // prefer a track that has a spectrum
                let hit = |t: &&riff_core::Track| format!("{} - {}", t.artist, t.title).to_lowercase().contains(&w);
                snap.tracks.iter().filter(hit).find(|t| f.shape(row(&f, t.id)).is_some()).or_else(|| snap.tracks.iter().find(hit)).map(|t| t.id)
            })
            .collect();
        let letter = |c: Option<Cluster>| match c {
            Some(Cluster::Rock) => 'R',
            Some(Cluster::Electronic) => 'E',
            Some(Cluster::HipHop) => 'H',
            Some(Cluster::Acoustic) => 'A',
            Some(Cluster::Other) => 'o',
            None => '?',
        };
        for seed in seeds {
            let s = by_id[&seed];
            let r = row(&f, seed);
            let t = std::time::Instant::now();
            let mix = lib.similar_ranked(&[seed], 49, &[], 42).unwrap();
            let took = t.elapsed();
            println!(
                "\n=== Радио: {} — {} [{} · {} · cluster {} · {:.1} LUFS · spectrum: {} · in {} playlists] — {} tracks in {took:?}",
                s.artist,
                s.title,
                s.genre,
                s.year.unwrap_or(0),
                letter(r.cluster),
                r.lufs.unwrap_or(f32::NAN),
                f.shape(r).is_some(),
                r.playlists.len(),
                mix.len() + 1
            );
            for (i, m) in mix.iter().enumerate() {
                let t = by_id[&m.id];
                let spec = m.spectrum.map_or("  — ".into(), |v| format!("{v:.2}"));
                println!(
                    "{:>3}. {:<26.26} — {:<32.32} [{} {:<18.18} {}] d={:.2} spec={spec}{}",
                    i + 2,
                    t.artist,
                    t.title,
                    letter(row(&f, m.id).cluster),
                    t.genre,
                    t.year.unwrap_or(0),
                    m.distance,
                    if m.top_up { " +" } else { "" }
                );
            }
        }
        // warm timing over the real matrix
        let t = std::time::Instant::now();
        for k in 0..50u64 {
            let id = snap.tracks[(k as usize * 83) % snap.tracks.len()].id;
            lib.similar_ranked(&[id], 50, &[], k).unwrap();
        }
        println!("\nwarm query (incl. fingerprint): {:?} avg over 50", t.elapsed() / 50);
    }
}
