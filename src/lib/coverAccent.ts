/**
 * «Акцент из обложки» (settings.accentFromCover, default off): the accent follows the cover of the playing track.
 *
 *   cover thumbnail → 32×32 canvas → `dominantVivid()` (most "colourful" hue cluster) → `deriveAccent()`
 *   (src/lib/contrast.ts: contrast-safe --acc / --acc-ink / --acc-fg / --sel for the current palette)
 *   → inline custom properties on <html>, transitioned by tokens.css.
 *
 * Nothing else is touched: surfaces, text, meters, badges keep the theme colours. No cover, greyscale art,
 * a failed/tainted image load or the setting off → the override is removed and the theme accent returns.
 * lib/canvas.ts refreshes its palette at each target change (`data-accent`) and when CSS transitions settle.
 * The browser mock has no covers (`api.coverUrl` → '') → no-op there; `window.riffAccent` (dev) can feed a seed.
 */
import { api } from '@/api';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { deriveAccent, HEX, rgbToHsl, toHex, type AccentSet, type Rgb } from './contrast';

const SIZE = 32;
const BUCKETS = 24;

/**
 * Dominant vivid colour of RGBA pixel data (any size; we feed 32×32). Pixels vote for their hue bucket with a
 * weight of saturation² × "how mid-tone it is", so a small neon logo does not beat a large coloured field and
 * greys / near-black / near-white never vote. Returns null when the art is (almost) greyscale.
 */
export function dominantVivid(px: ArrayLike<number>): string | null {
  const w = new Float64Array(BUCKETS), r = new Float64Array(BUCKETS), g = new Float64Array(BUCKETS), b = new Float64Array(BUCKETS);
  let n = 0;
  for (let i = 0; i + 3 < px.length; i += 4) {
    if (px[i + 3] < 128) continue;
    n++;
    const c: Rgb = [px[i], px[i + 1], px[i + 2]];
    const [h, s, l] = rgbToHsl(c);
    if (s < 0.2 || l < 0.1 || l > 0.92) continue;
    const tone = 1 - Math.min(1, Math.abs(l - 0.5) * 1.7);
    const wt = s * s * (0.25 + 0.75 * tone);
    const k = Math.min(BUCKETS - 1, Math.floor((h / 360) * BUCKETS));
    w[k] += wt; r[k] += c[0] * wt; g[k] += c[1] * wt; b[k] += c[2] * wt;
  }
  if (!n) return null;
  let best = -1, bestW = 0, total = 0;
  for (let k = 0; k < BUCKETS; k++) {
    total += w[k];
    // Neighbouring hue buckets support each other (a gradient field spans two or three of them).
    const sw = w[k] + 0.5 * (w[(k + 1) % BUCKETS] + w[(k + BUCKETS - 1) % BUCKETS]);
    if (sw > bestW) { bestW = sw; best = k; }
  }
  // Too little colour overall (≈ under 3 % of the picture at full saturation) → treat as greyscale.
  if (best < 0 || total / n < 0.03) return null;
  const ks = [best, (best + 1) % BUCKETS, (best + BUCKETS - 1) % BUCKETS];
  let sw = 0, sr = 0, sg = 0, sb = 0;
  for (const k of ks) { sw += w[k]; sr += r[k]; sg += g[k]; sb += b[k]; }
  return sw > 0 ? toHex([sr / sw, sg / sw, sb / sw]) : null;
}

// ---------------------------------------------------------------- image → seed (cached per cover key)
const seeds = new Map<string, string | null>();

function seedFromUrl(url: string): Promise<string | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous'; // covers are served with Access-Control-Allow-Origin: *
    img.decoding = 'async';
    img.onload = () => {
      try {
        const c = document.createElement('canvas'); c.width = SIZE; c.height = SIZE;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        if (!ctx) { resolve(null); return; }
        ctx.drawImage(img, 0, 0, SIZE, SIZE);
        resolve(dominantVivid(ctx.getImageData(0, 0, SIZE, SIZE).data));
      } catch { resolve(null); /* tainted canvas → keep the theme accent */ }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

async function seedFor(coverKey: string | null): Promise<string | null> {
  if (!coverKey) return null;
  if (seeds.has(coverKey)) return seeds.get(coverKey)!;
  const url = api.coverUrl(coverKey, 64);
  const seed = url ? await seedFromUrl(url) : null;
  if (seeds.size > 400) seeds.clear();
  seeds.set(coverKey, seed);
  return seed;
}

// ---------------------------------------------------------------- applying
const PROPS: Array<[keyof AccentSet, string]> = [['acc', '--acc'], ['accInk', '--acc-ink'], ['accFg', '--acc-fg'], ['sel', '--sel']];
const root = () => document.documentElement;

let applied: AccentSet | null = null; // the target on <html> (inline), null = theme colours
let seedNow: string | null = null;
let rev = 0;

function write(set: AccentSet | null) {
  const el = root();
  if (set) {
    for (const [k, p] of PROPS) el.style.setProperty(p, set[k]);
    // The derived fill already passes 3:1 on --s1.
    el.style.setProperty('--acc-gfx', set.acc);
    el.dataset.accent = `${set.acc}.${++rev}`;
  } else {
    for (const [, p] of PROPS) el.style.removeProperty(p);
    el.style.removeProperty('--acc-gfx');
    delete el.dataset.accent;
  }
}

function surfaces() {
  const cs = getComputedStyle(root());
  const v = (k: string) => cs.getPropertyValue(k).trim();
  return { bg: v('--bg'), s1: v('--s1'), s3: v('--s3'), tx: v('--tx'), mode: useSettings.getState().mode };
}

function applySeed(seed: string | null) {
  seedNow = seed;
  const p = seed ? surfaces() : null;
  applied = seed && p && HEX.test(p.bg) && HEX.test(p.s1) && HEX.test(p.s3) && HEX.test(p.tx) ? deriveAccent(seed, p) : null;
  write(applied);
}

// ---------------------------------------------------------------- wiring
let token = 0;
function currentCoverKey(): string | null {
  const id = usePlayer.getState().trackId;
  return id != null ? useLibrary.getState().tracks.get(id)?.coverKey ?? null : null;
}

async function refresh() {
  const my = ++token;
  if (!useSettings.getState().accentFromCover) { if (applied || seedNow) applySeed(null); return; }
  const seed = await seedFor(currentCoverKey());
  if (my !== token) return; // a newer track / setting change won the race
  if (seed !== seedNow || (!!seed) !== (!!applied)) applySeed(seed);
}

let started = false;
/** Start following the playing track's cover. Idempotent; returns nothing to undo (lives for the app's lifetime). */
export function startCoverAccent() {
  if (started || typeof document === 'undefined') return;
  started = true;
  let lastKey = currentCoverKey();
  usePlayer.subscribe((n, p) => { if (n.trackId !== p.trackId) { const k = currentCoverKey(); if (k !== lastKey) { lastKey = k; void refresh(); } } });
  // Cover keys can change under the same track (custom covers toggle, rescan).
  useLibrary.subscribe((n, p) => { if (n.version !== p.version) { const k = currentCoverKey(); if (k !== lastKey) { lastKey = k; void refresh(); } } });
  useSettings.subscribe((n, p) => {
    if (n.accentFromCover !== p.accentFromCover) void refresh();
    // Re-derive after applyTheme updates the surfaces and disables transitions on the root.
    else if ((n.style !== p.style || n.mode !== p.mode) && seedNow) queueMicrotask(() => applySeed(seedNow));
  });
  void refresh();
  if (import.meta.env.DEV) {
    function state() {
      const cs = getComputedStyle(root());
      const shown = applied && Object.fromEntries(PROPS.map(([k, p]) => [k, cs.getPropertyValue(p).trim()]));
      return { applied, shown, seedNow };
    }
    Object.assign(window, { riffAccent: { applySeed, seedFromUrl, dominantVivid, state } });
  }
}
