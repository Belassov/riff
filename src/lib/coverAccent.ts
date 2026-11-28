/**
 * «Акцент из обложки» (settings.accentFromCover, default off): the accent follows the cover of the playing track.
 *
 *   cover thumbnail → 32×32 canvas → `dominantVivid()` (most "colourful" hue cluster) → `deriveAccent()`
 *   (src/lib/contrast.ts: contrast-safe --acc / --acc-ink / --acc-fg / --sel for the current palette)
 *   → inline custom properties on <html>, tweened over --dur-4 (JS tween on the shared ticker so canvases follow).
 *
 * Nothing else is touched: surfaces, text, meters, badges keep the theme colours. No cover, greyscale art,
 * a failed/tainted image load or the setting off → the override is removed and the theme accent returns.
 * `<html data-accent>` changes on every applied colour; lib/canvas.ts watches it to refresh its palette cache.
 * The browser mock has no covers (`api.coverUrl` → '') → no-op there; `window.riffAccent` (dev) can feed a seed.
 */
import { api } from '@/api';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { addTick } from './canvas';
import { deriveAccent, HEX, mix, rgbToHsl, toHex, type AccentSet, type Rgb } from './contrast';
import { motionOn } from './motion';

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

// ---------------------------------------------------------------- applying (tweened)
const PROPS: Array<[keyof AccentSet, string]> = [['acc', '--acc'], ['accInk', '--acc-ink'], ['accFg', '--acc-fg'], ['sel', '--sel']];
const root = () => document.documentElement;

let applied: AccentSet | null = null; // the target on <html> (inline), null = theme colours
let shown: AccentSet | null = null; // what is written right now (mid-tween: the interpolated set)
let seedNow: string | null = null;
let stopTween: (() => void) | null = null;
let rev = 0;

/** The stylesheet's accent tokens (inline overrides lifted for the read). */
function themeAccent(): AccentSet | null {
  const st = root().style, saved = PROPS.map(([, p]) => st.getPropertyValue(p));
  PROPS.forEach(([, p]) => st.removeProperty(p));
  const cs = getComputedStyle(root());
  const out = {} as AccentSet;
  let ok = true;
  for (const [k, p] of PROPS) { const v = cs.getPropertyValue(p).trim(); if (!HEX.test(v)) ok = false; out[k] = v; }
  PROPS.forEach(([, p], i) => { if (saved[i]) st.setProperty(p, saved[i]); });
  return ok ? out : null;
}

function write(set: AccentSet | null) {
  const el = root();
  shown = set;
  if (set) { for (const [k, p] of PROPS) el.style.setProperty(p, set[k]); el.style.setProperty('--acc-gfx', set.acc); /* derived fill already passes 3:1 on --s1 */ el.dataset.accent = `${set.acc}.${++rev}`; }
  else { for (const [, p] of PROPS) el.style.removeProperty(p); el.style.removeProperty('--acc-gfx'); if (el.dataset.accent !== undefined) delete el.dataset.accent; }
}

function cssMs(name: string, fallback: number) { const v = parseFloat(getComputedStyle(root()).getPropertyValue(name)); return Number.isFinite(v) ? v : fallback; }

/** Go to `target` (null = back to the theme accent). `instant` skips the tween (theme switch, motion off). */
function goTo(target: AccentSet | null, instant: boolean) {
  stopTween?.(); stopTween = null;
  applied = target;
  const base = themeAccent();
  const from = shown ?? base, to = target ?? base;
  const same = !!from && !!to && PROPS.every(([k]) => from[k].toLowerCase() === to[k].toLowerCase());
  if (instant || same || !from || !to || !motionOn()) { write(target); return; }
  const dur = cssMs('--dur-4', 260), t0 = performance.now();
  const remove = addTick((now) => {
    const t = Math.min(1, (now - t0) / dur), e = 1 - (1 - t) ** 3;
    if (t >= 1) { remove(); stopTween = null; write(target); return; }
    const cur = {} as AccentSet;
    for (const [k] of PROPS) cur[k] = mix(from[k], to[k], e);
    write(cur);
  });
  stopTween = remove;
}

function surfaces() {
  const cs = getComputedStyle(root());
  const v = (k: string) => cs.getPropertyValue(k).trim();
  return { bg: v('--bg'), s1: v('--s1'), s3: v('--s3'), tx: v('--tx'), mode: useSettings.getState().mode };
}

function applySeed(seed: string | null, instant = false) {
  seedNow = seed;
  const p = surfaces();
  const set = seed && HEX.test(p.bg) && HEX.test(p.s1) && HEX.test(p.s3) && HEX.test(p.tx) ? deriveAccent(seed, p) : null;
  goTo(set, instant);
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
    // New palette → same seed, new surfaces: re-derive right away (after applyTheme set data-style / data-mode).
    else if ((n.style !== p.style || n.mode !== p.mode) && seedNow) queueMicrotask(() => applySeed(seedNow, true));
  });
  void refresh();
  if (import.meta.env.DEV) {
    Object.assign(window, { riffAccent: { applySeed, seedFromUrl, dominantVivid, state: () => ({ applied, shown, seedNow }) } });
  }
}
