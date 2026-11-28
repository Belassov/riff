//! Shuffle orders beyond plain random (setting «Перемешивание»).
//!
//! The engine stays generic: it knows nothing about artists or play counts. When a context is
//! shuffled in a non-random mode the controller asks the app (`TrackResolver::shuffle_hints`) for
//! one [`ShuffleHint`] per context track and builds the order here. No hints → plain random.
//!
//! - [`smart_order`]: the same artist never plays back-to-back when that is avoidable (and a
//!   dominant artist is broken up as evenly as possible), an artist's tracks are spaced out over
//!   the whole order, albums are spread inside an artist, and tracks with a higher `weight`
//!   (e.g. not played recently) tend to come a little earlier.
//! - [`album_order`]: whole albums in random order, tracks inside an album in album order.
//!
//! Both are pure functions of (hints, rng), so an order is generated once per context and
//! prev/next walk the same sequence.

use std::collections::HashMap;

/// What the app knows about one context track (all fields optional in spirit: zeros are fine).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ShuffleHint {
    /// Artist identity (any stable hash). 0 = unknown → the track counts as its own artist.
    pub artist: u64,
    /// Album identity. 0 = unknown → the track is its own album.
    pub album: u64,
    /// Position inside the album (disc × 1000 + track number); ties keep the context order.
    pub album_pos: u32,
    /// Relative preference, 1 = neutral (clamped to 0.1 … 10). Higher = a little earlier.
    pub weight: f32,
}

impl Default for ShuffleHint {
    fn default() -> Self {
        ShuffleHint { artist: 0, album: 0, album_pos: 0, weight: 1.0 }
    }
}

/// Uniform 0..1 (exclusive of 0) from a 64-bit generator.
fn unit(rand: &mut dyn FnMut() -> u64) -> f64 {
    ((rand() >> 11) as f64 + 1.0) / (1u64 << 53) as f64
}

/// Group indices by key in first-appearance order (deterministic for a given input).
fn group_by(items: &[usize], key: impl Fn(usize) -> u64) -> Vec<Vec<usize>> {
    let mut slot: HashMap<u64, usize> = HashMap::new();
    let mut groups: Vec<Vec<usize>> = Vec::new();
    for &i in items {
        let g = *slot.entry(key(i)).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[g].push(i);
    }
    groups
}

/// Merge `groups` (each already ordered) into one sequence in which the same group never follows
/// itself while that is avoidable; a group too big for that (more than half of what is left) is
/// cut into evenly sized runs instead of piling up at the end. `last` = group of the item played
/// right before the sequence.
///
/// `pick(candidates, heads, step, forced)` returns the group (index into `groups`) of the next
/// item: `forced` when it is `Some` (the callback only gets to see the decision), otherwise its
/// own choice among `candidates`; `heads[g]` = position of the next unplaced item of group `g`.
fn interleave(
    groups: &[Vec<usize>],
    mut last: Option<usize>,
    mut pick: impl FnMut(&[usize], &[usize], usize, Option<usize>) -> usize,
) -> Vec<usize> {
    let total: usize = groups.iter().map(Vec::len).sum();
    let mut heads = vec![0usize; groups.len()];
    let mut out = Vec::with_capacity(total);
    let mut live: Vec<usize> = (0..groups.len()).filter(|&g| !groups[g].is_empty()).collect();
    let mut cands: Vec<usize> = Vec::with_capacity(live.len());
    let mut run = usize::from(last.is_some());
    for step in 0..total {
        let remaining = total - step;
        let left = |g: usize| groups[g].len() - heads[g];
        cands.clear();
        cands.extend(live.iter().copied().filter(|g| Some(*g) != last));
        let forced = match last {
            // The previous group goes on: nothing else is left, or it is so big that its tracks
            // must come in runs — `others + 1` runs of equal length.
            Some(l) if left(l) > 0 && (cands.is_empty() || run < (left(l) + run).div_ceil(remaining - left(l) + 1)) => Some(l),
            // Must go now, or it would have to follow itself later.
            _ => cands.iter().copied().find(|&g| left(g) > remaining / 2).or(if cands.len() == 1 { Some(cands[0]) } else { None }),
        };
        let g = pick(&cands, &heads, step, forced);
        debug_assert!(forced.is_none_or(|f| f == g));
        out.push(groups[g][heads[g]]);
        heads[g] += 1;
        if heads[g] == groups[g].len() {
            live.retain(|x| *x != g);
        }
        run = if Some(g) == last { run + 1 } else { 1 };
        last = Some(g);
    }
    out
}

/// Smart shuffle order over `hints.len()` context tracks. `first` (the current track) stays in
/// front; the rest follows the rules in the module docs. `rand` = any 64-bit generator.
pub fn smart_order(hints: &[ShuffleHint], first: Option<usize>, rand: &mut dyn FnMut() -> u64) -> Vec<usize> {
    let n = hints.len();
    let first = first.filter(|f| *f < n);
    let artist = |i: usize| if hints[i].artist == 0 { u64::MAX - i as u64 } else { hints[i].artist };
    let album = |i: usize| if hints[i].album == 0 { u64::MAX - i as u64 } else { hints[i].album };
    let weight = |i: usize| {
        let w = hints[i].weight;
        if w.is_finite() { w.clamp(0.1, 10.0) as f64 } else { 1.0 }
    };

    // Weighted random rank per track (exponential clocks: a higher weight tends to ring earlier).
    let mut clock = vec![0f64; n];
    for (i, c) in clock.iter_mut().enumerate() {
        *c = -unit(rand).ln() / weight(i);
    }

    let rest: Vec<usize> = (0..n).filter(|i| Some(*i) != first).collect();
    // Per artist: tracks by clock, then albums spread apart inside the artist.
    let mut artists = group_by(&rest, artist);
    for members in artists.iter_mut() {
        members.sort_by(|a, b| clock[*a].total_cmp(&clock[*b]));
        let albums = group_by(members, album);
        if albums.len() > 1 && albums.len() < members.len() {
            let last = first.filter(|f| artist(*f) == artist(members[0])).and_then(|f| albums.iter().position(|a| album(a[0]) == album(f)));
            *members = interleave(&albums, last, |cands, heads, _, forced| {
                // free choice: keep the weighted order (earliest clock first)
                forced.unwrap_or_else(|| *cands.iter().min_by(|a, b| clock[albums[**a][heads[**a]]].total_cmp(&clock[albums[**b][heads[**b]]])).unwrap())
            });
        }
    }

    // Merge the artists: never the same artist twice in a row when avoidable; otherwise a random
    // pick that favours artists with many tracks left, a long time since their last track
    // (≈ even spacing over the whole order) and a preferred next track; the same album does not
    // follow itself either (compilations).
    let total = rest.len().max(1) as f64;
    let ideal: Vec<f64> = artists.iter().map(|a| total / a.len().max(1) as f64).collect();
    let mut last_step: Vec<Option<usize>> = vec![None; artists.len()];
    let last_artist = first.and_then(|f| artists.iter().position(|a| artist(a[0]) == artist(f)));
    if let Some(a) = last_artist {
        last_step[a] = Some(0);
    }
    let mut prev_album = first.map(album);
    // Albums shared by several artists (compilations, soundtracks) → tracks left. Such an album
    // is weighted like an artist with that many tracks, so it gets used up evenly instead of
    // clumping at the end.
    let mut shared: HashMap<u64, (u64, bool, usize)> = HashMap::new(); // album → (an artist, several?, left)
    for &i in &rest {
        let e = shared.entry(album(i)).or_insert((artist(i), false, 0));
        e.1 |= e.0 != artist(i);
        e.2 += 1;
    }
    shared.retain(|_, e| e.1);
    let mut scores: Vec<f64> = Vec::new();
    let merged = interleave(&artists, last_artist, |cands, heads, step, forced| {
        let choice = forced.unwrap_or_else(|| {
            scores.clear();
            let mut sum = 0.0;
            for &g in cands {
                let head = artists[g][heads[g]];
                let left = (artists[g].len() - heads[g]).max(shared.get(&album(head)).map_or(0, |e| e.2)) as f64;
                let cool = match last_step[g] {
                    Some(s) => (((step + 1 - s) as f64) / ideal[g]).min(1.0).powi(2),
                    None => 1.0,
                };
                let same_album = if Some(album(head)) == prev_album { 0.02 } else { 1.0 };
                let s = left * cool * weight(head).sqrt() * same_album;
                scores.push(s);
                sum += s;
            }
            let mut choice = cands[cands.len() - 1];
            if sum > 0.0 {
                let mut x = unit(rand) * sum;
                for (k, s) in scores.iter().enumerate() {
                    x -= s;
                    if x <= 0.0 {
                        choice = cands[k];
                        break;
                    }
                }
            }
            choice
        });
        last_step[choice] = Some(step + 1);
        let picked = album(artists[choice][heads[choice]]);
        if let Some(e) = shared.get_mut(&picked) {
            e.2 = e.2.saturating_sub(1);
        }
        prev_album = Some(picked);
        choice
    });
    let mut order: Vec<usize> = first.into_iter().chain(merged).collect();

    // Repair pass for albums shared by several artists (compilations, soundtracks): the merge only
    // discourages them from touching. Swap the second track of such a pair with a later/earlier
    // one where neither place gets a same-artist or same-album neighbour. Bounded work.
    let clash = |a: usize, b: usize| artist(a) == artist(b) || album(a) == album(b);
    let fits = |o: &[usize], at: usize, t: usize| (at == 0 || !clash(o[at - 1], t)) && (at + 1 >= o.len() || !clash(t, o[at + 1]));
    let start = usize::from(first.is_some());
    let mut budget = 2_000_000usize;
    for p in start.max(1)..n {
        if album(order[p - 1]) != album(order[p]) || artist(order[p - 1]) == artist(order[p]) {
            continue;
        }
        for q in (p + 2..n).chain(start..p.saturating_sub(1)) {
            if budget == 0 {
                return order;
            }
            budget -= 1;
            if fits(&order, p, order[q]) && fits(&order, q, order[p]) {
                order.swap(p, q);
                break;
            }
        }
    }
    order
}

/// Album shuffle: albums in random order, tracks of an album in album order (`album_pos`, then
/// context order). Returns (order, position of `first` in it): the current track's album comes
/// first and playback continues from the current track inside it.
pub fn album_order(hints: &[ShuffleHint], first: Option<usize>, rand: &mut dyn FnMut() -> u64) -> (Vec<usize>, usize) {
    let n = hints.len();
    let first = first.filter(|f| *f < n);
    let album = |i: usize| if hints[i].album == 0 { u64::MAX - i as u64 } else { hints[i].album };
    let all: Vec<usize> = (0..n).collect();
    let mut albums = group_by(&all, album);
    for a in albums.iter_mut() {
        a.sort_by_key(|i| (hints[*i].album_pos, *i));
    }
    for i in (1..albums.len()).rev() {
        let j = (rand() % (i as u64 + 1)) as usize;
        albums.swap(i, j);
    }
    if let Some(f) = first {
        if let Some(p) = albums.iter().position(|a| a.contains(&f)) {
            albums.swap(0, p);
        }
    }
    let order: Vec<usize> = albums.into_iter().flatten().collect();
    let pos = first.and_then(|f| order.iter().position(|i| *i == f)).unwrap_or(0);
    (order, pos)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rng(seed: u64) -> impl FnMut() -> u64 {
        let mut x = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
        move || {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x
        }
    }

    /// `sizes[k]` tracks for artist k+1, two albums per artist, in "library order".
    fn library(sizes: &[usize]) -> Vec<ShuffleHint> {
        let mut v = Vec::new();
        for (a, &n) in sizes.iter().enumerate() {
            for t in 0..n {
                let album = (a as u64 + 1) * 100 + (t * 2 / n.max(1)) as u64;
                v.push(ShuffleHint { artist: a as u64 + 1, album, album_pos: t as u32 + 1, weight: 1.0 });
            }
        }
        v
    }

    fn is_permutation(order: &[usize], n: usize) -> bool {
        let mut seen = vec![false; n];
        order.len() == n && order.iter().all(|&i| i < n && !std::mem::replace(&mut seen[i], true))
    }

    fn repeats(order: &[usize], key: impl Fn(usize) -> u64) -> usize {
        order.windows(2).filter(|w| key(w[0]) == key(w[1])).count()
    }

    #[test]
    fn smart_never_repeats_an_artist_when_avoidable() {
        let shapes: [&[usize]; 7] = [&[10, 10, 10], &[1, 1, 1, 1, 1, 1], &[5, 5], &[6, 5], &[30, 3, 2, 20, 5], &[12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1], &[40, 25, 10, 5, 3, 1, 1]];
        for shape in shapes {
            let h = library(shape);
            let n = h.len();
            let max = *shape.iter().max().unwrap();
            for seed in 0..40 {
                let mut r = rng(seed);
                for first in [None, Some(seed as usize % n)] {
                    let o = smart_order(&h, first, &mut r);
                    assert!(is_permutation(&o, n), "{shape:?}");
                    if let Some(f) = first {
                        assert_eq!(o[0], f);
                    }
                    // Avoidable for every start when no artist has more than half of the tracks
                    // (with a fixed first track of the biggest artist: one less).
                    let first_is_max = first.is_some_and(|f| shape[h[f].artist as usize - 1] == max);
                    let avoidable = if first_is_max { max <= n.div_ceil(2) } else { max <= n / 2 + usize::from(first.is_none() && n % 2 == 1) };
                    if avoidable {
                        assert_eq!(repeats(&o, |i| h[i].artist), 0, "{shape:?} seed {seed} first {first:?}: {:?}", o.iter().map(|i| h[*i].artist).collect::<Vec<_>>());
                    }
                }
            }
        }
    }

    #[test]
    fn smart_breaks_up_a_dominant_artist_as_much_as_possible() {
        // 14 of 20 tracks by one artist: 6 others can separate at most 7 runs → 14 − 7 = 7 repeats,
        // spread evenly: seven pairs, never three in a row.
        let h = library(&[14, 2, 2, 1, 1]);
        for seed in 0..30 {
            let o = smart_order(&h, None, &mut rng(seed));
            assert!(is_permutation(&o, 20));
            assert_eq!(repeats(&o, |i| h[i].artist), 7, "seed {seed}");
            assert!(o.windows(3).all(|w| !(h[w[0]].artist == 1 && h[w[1]].artist == 1 && h[w[2]].artist == 1)), "seed {seed}: run of 3");
            let o = smart_order(&h, Some(0), &mut rng(seed));
            assert_eq!(repeats(&o, |i| h[i].artist), 7, "seed {seed}, fixed first");
        }
        // one artist only: nothing to spread, still a valid shuffle that spreads the two albums
        let h = library(&[8]);
        let o = smart_order(&h, None, &mut rng(3));
        assert!(is_permutation(&o, 8));
        assert_eq!(repeats(&o, |i| h[i].album), 0);
    }

    #[test]
    fn smart_spaces_an_artist_over_the_whole_order() {
        // 10 artists × 12 tracks: perfect spacing would be 10 apart. Random shuffles put ≈ 9 % of
        // an artist's consecutive tracks back-to-back; smart: never adjacent, rarely within 3.
        let h = library(&[12; 10]);
        let (mut close, mut pairs) = (0usize, 0usize);
        for seed in 0..20 {
            let o = smart_order(&h, None, &mut rng(seed));
            let mut last: HashMap<u64, usize> = HashMap::new();
            for (pos, &i) in o.iter().enumerate() {
                if let Some(p) = last.insert(h[i].artist, pos) {
                    pairs += 1;
                    assert!(pos - p >= 2, "adjacent");
                    close += usize::from(pos - p <= 3);
                }
            }
            // every artist shows up in each half
            for a in 1..=10u64 {
                let in_first_half = o[..60].iter().filter(|i| h[**i].artist == a).count();
                assert!((3..=9).contains(&in_first_half), "artist {a}: {in_first_half} of 12 in the first half");
            }
        }
        assert!((close as f64) < 0.08 * pairs as f64, "{close} of {pairs} gaps ≤ 3");
    }

    #[test]
    fn smart_spreads_albums_inside_an_artist_and_compilations() {
        // One artist, 3 albums of 4: albums alternate.
        let h: Vec<ShuffleHint> = (0..12).map(|i| ShuffleHint { artist: 7, album: 1 + i / 4, album_pos: 0, weight: 1.0 }).collect();
        for seed in 0..20 {
            let o = smart_order(&h, None, &mut rng(seed));
            assert_eq!(repeats(&o, |i| h[i].album), 0, "seed {seed}");
        }
        // A compilation (one album, 8 different artists) among 8 other tracks: its tracks rarely touch.
        let mut h: Vec<ShuffleHint> = (0..8).map(|i| ShuffleHint { artist: 100 + i, album: 5, album_pos: 0, weight: 1.0 }).collect();
        h.extend((0..8).map(|i| ShuffleHint { artist: 200 + i, album: 50 + i, album_pos: 0, weight: 1.0 }));
        let total: usize = (0..50).map(|seed| repeats(&smart_order(&h, None, &mut rng(seed)), |i| h[i].album)).sum();
        assert!(total <= 25, "compilation tracks adjacent {total} times in 50 shuffles (random ≈ 175)");
        // With more room (8 of 24) they practically never touch.
        h.extend((0..8).map(|i| ShuffleHint { artist: 300 + i, album: 70 + i, album_pos: 0, weight: 1.0 }));
        let total: usize = (0..50).map(|seed| repeats(&smart_order(&h, None, &mut rng(seed)), |i| h[i].album)).sum();
        assert!(total <= 3, "8 of 24: adjacent {total} times in 50 shuffles");
    }

    #[test]
    fn smart_prefers_higher_weights_a_little() {
        // Even indices: weight 2 (not played recently), odd: 0.5. Distinct artists → pure weighting.
        let h: Vec<ShuffleHint> = (0..200).map(|i| ShuffleHint { artist: i as u64 + 1, album: 0, album_pos: 0, weight: if i % 2 == 0 { 2.0 } else { 0.5 } }).collect();
        let (mut hi, mut lo) = (0f64, 0f64);
        for seed in 0..20 {
            let o = smart_order(&h, None, &mut rng(seed));
            for (pos, &i) in o.iter().enumerate() {
                if i % 2 == 0 { hi += pos as f64 } else { lo += pos as f64 }
            }
        }
        let (hi, lo) = (hi / 2000.0, lo / 2000.0);
        assert!(hi + 15.0 < lo, "mean position: preferred {hi:.1}, others {lo:.1}");
        assert!(hi > 60.0, "…but still a shuffle, not a sort ({hi:.1})");
    }

    #[test]
    fn orders_are_deterministic_per_seed_and_differ_between_seeds() {
        let h = library(&[9, 7, 5, 3]);
        let a = smart_order(&h, Some(4), &mut rng(11));
        let b = smart_order(&h, Some(4), &mut rng(11));
        let c = smart_order(&h, Some(4), &mut rng(12));
        assert_eq!(a, b);
        assert_ne!(a, c);
        // degenerate inputs
        assert!(smart_order(&[], None, &mut rng(1)).is_empty());
        assert_eq!(smart_order(&[ShuffleHint::default()], Some(0), &mut rng(1)), vec![0]);
        assert_eq!(smart_order(&[ShuffleHint::default(); 2], Some(9), &mut rng(1)).len(), 2);
    }

    #[test]
    fn album_shuffle_keeps_albums_whole_and_in_album_order() {
        // 5 albums × 4 tracks, stored in reverse track order in the context.
        let mut h = Vec::new();
        for a in 0..5u64 {
            for t in (0..4u32).rev() {
                h.push(ShuffleHint { artist: a + 1, album: a + 1, album_pos: t + 1, weight: 1.0 });
            }
        }
        h.push(ShuffleHint::default()); // a track without an album = its own album
        let mut orders = std::collections::HashSet::new();
        for seed in 0..20 {
            let first = 4 * (seed as usize % 5) + 1; // album `seed % 5`, track no 3
            let (o, pos) = album_order(&h, Some(first), &mut rng(seed));
            assert!(is_permutation(&o, 21));
            assert_eq!(o[pos], first);
            assert_eq!(pos, 2, "third track of the first album");
            // albums are contiguous runs in ascending track order
            let mut seen = std::collections::HashSet::new();
            let mut k = 0;
            while k < o.len() {
                let al = h[o[k]].album;
                if al == 0 {
                    k += 1;
                    continue;
                }
                assert!(seen.insert(al), "album {al} split");
                for (t, &i) in o[k..k + 4].iter().enumerate() {
                    assert_eq!((h[i].album, h[i].album_pos), (al, t as u32 + 1));
                }
                k += 4;
            }
            orders.insert(o.iter().map(|i| h[*i].album).collect::<Vec<_>>());
        }
        assert!(orders.len() > 10, "album order is random");
        let (o, pos) = album_order(&h, None, &mut rng(5));
        assert!(is_permutation(&o, 21) && pos == 0);
    }
}
