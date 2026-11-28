/** Waveform data: peaks cache (small LRU, in-flight dedupe) + pure helpers used by <Waveform>. */
import { api } from '@/api';
import type { TrackId } from '@/api/types';

/** Bars are 2 px wide on a 3 px step (DESIGN_BRIEF §3.7). */
export const BAR_W = 2;
export const BAR_STEP = 3;

/** Tiny Map-based LRU (Map keeps insertion order; re-insert on hit). */
export class Lru<K, V> {
  private m = new Map<K, V>();
  constructor(private cap: number) {}
  get(k: K): V | undefined {
    const v = this.m.get(k);
    if (v !== undefined) { this.m.delete(k); this.m.set(k, v); }
    return v;
  }
  set(k: K, v: V) {
    this.m.delete(k); this.m.set(k, v);
    while (this.m.size > this.cap) this.m.delete(this.m.keys().next().value as K);
  }
  has(k: K) { return this.m.has(k); }
  get size() { return this.m.size; }
}

const cache = new Lru<TrackId, Float32Array>(48);
const inflight = new Map<TrackId, Promise<Float32Array>>();
/** Requests in `inflight` that are only prefetches (they may give way to other work: never share their failure). */
const prefetching = new Set<TrackId>();

const toPeaks = (id: TrackId) => (peaks: number[]) => {
  const a = Float32Array.from(peaks, (v) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0));
  cache.set(id, a);
  return a;
};

/** Synchronous cache hit (no fetch). */
export const cachedWaveform = (id: TrackId) => cache.get(id);

/** Peaks for a track (0..1). Cached per track; concurrent calls share one request. */
export function loadWaveform(id: TrackId): Promise<Float32Array> {
  const hit = cache.get(id); if (hit) return Promise.resolve(hit);
  const ahead = inflight.get(id);
  // A prefetch of this track is running: use it if it finishes, ask for real if it gave way.
  if (ahead && prefetching.has(id)) return ahead.catch(() => loadWaveform(id));
  if (ahead) return ahead;
  const p = api.getWaveform(id).then(toPeaks(id)).finally(() => inflight.delete(id));
  inflight.set(id, p);
  return p;
}

/**
 * Compute the next track's peaks ahead of time (the backend only does it while it is idle and drops it for any
 * real request), so the seekbar of the next track is drawn at once instead of as a flat line while it decodes.
 */
export function prefetchWaveform(id: TrackId) {
  if (id < 0 || cache.has(id) || inflight.has(id)) return;
  const p = api.getWaveform(id, true).then(toPeaks(id)).finally(() => { inflight.delete(id); prefetching.delete(id); });
  p.catch(() => { /* busy / gave way: the track will ask for real when it plays */ });
  prefetching.add(id);
  inflight.set(id, p);
}

/** Number of bars that fit in `width` CSS px. */
export const barCount = (width: number) => Math.max(0, Math.floor((width - BAR_W) / BAR_STEP) + 1);

/**
 * Resample peaks to `n` bars, taking the max of each bucket (so short transients survive downsampling;
 * upsampling repeats the nearest sample).
 */
export function resamplePeaks(peaks: ArrayLike<number>, n: number): Float32Array {
  const out = new Float32Array(Math.max(0, n));
  const len = peaks.length;
  if (!len || n <= 0) return out;
  for (let i = 0; i < n; i++) {
    const a = Math.floor((i * len) / n);
    const b = Math.max(a + 1, Math.floor(((i + 1) * len) / n));
    let m = 0;
    for (let j = a; j < b && j < len; j++) if (peaks[j] > m) m = peaks[j];
    out[i] = m;
  }
  return out;
}

/**
 * Seek-drag preview shared by every waveform and time readout: while the user drags a seekbar,
 * time texts show the target time instead of the playing position. Not React state (changes per pointermove).
 */
export const scrub = { active: false, time: 0 };
const scrubListeners = new Set<() => void>();
export function setScrub(active: boolean, time = 0) {
  scrub.active = active; scrub.time = time;
  for (const f of scrubListeners) f();
}
export function onScrub(fn: () => void): () => void { scrubListeners.add(fn); return () => { scrubListeners.delete(fn); }; }

/** Pointer x (relative to the bar area) → 0..1 fraction. */
export const fracAt = (x: number, width: number) => (width > 0 ? Math.max(0, Math.min(1, x / width)) : 0);
