/**
 * Palette for the live fullscreen background (LiveBackdrop.tsx): 5 colours taken from the cover, shaped for the
 * current mode so the text above stays readable.
 *
 *   cover 32×32 pixels → k-means (k = 5, farthest-point init, 8 rounds) → clusters sorted by size
 *   → `shapeForMode()`: dark = lightness 0.14–0.50 and a little more saturation; light = lightness 0.66–0.88
 *   → index 0 = the largest cluster (the "base" field), 1..4 = the blobs.
 * Greyscale art keeps its greys (no invented hue); a palette with too little spread gets lighter / darker
 * siblings of its own colours so the gradient still has shape. No cover → `fallbackPalette()` from the theme
 * accent and surfaces.
 * Pure functions (unit-tested in livePalette.test.ts); the image loading lives in LiveBackdrop.tsx.
 */
import { hslToRgb, luminanceRgb, rgb, rgbToHsl, type Rgb } from '@/lib/contrast';

export const PALETTE_SIZE = 5;

const dist2 = (a: Rgb, b: Rgb) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

/** k-means clusters of RGBA pixel data, largest first. Fully transparent pixels are ignored. */
export function clusters(px: ArrayLike<number>, k = PALETTE_SIZE, rounds = 8): Array<{ c: Rgb; n: number }> {
  const pts: Rgb[] = [];
  for (let i = 0; i + 3 < px.length; i += 4) if (px[i + 3] >= 128) pts.push([px[i], px[i + 1], px[i + 2]]);
  if (!pts.length) return [];
  // Farthest-point init from the mean colour: picks distinct colours, deterministic.
  const mean: Rgb = [0, 0, 0];
  for (const p of pts) { mean[0] += p[0]; mean[1] += p[1]; mean[2] += p[2]; }
  mean[0] /= pts.length; mean[1] /= pts.length; mean[2] /= pts.length;
  const cent: Rgb[] = [];
  let far = pts[0], farD = -1;
  for (const p of pts) { const d = dist2(p, mean); if (d > farD) { farD = d; far = p; } }
  cent.push([...far] as Rgb);
  while (cent.length < k) {
    let best = pts[0], bestD = -1;
    for (const p of pts) { let d = Infinity; for (const c of cent) d = Math.min(d, dist2(p, c)); if (d > bestD) { bestD = d; best = p; } }
    if (bestD <= 0) break; // fewer distinct colours than k
    cent.push([...best] as Rgb);
  }
  const n = new Array<number>(cent.length).fill(0);
  for (let r = 0; r < rounds; r++) {
    const sum = cent.map(() => [0, 0, 0] as Rgb);
    n.fill(0);
    for (const p of pts) {
      let bi = 0, bd = Infinity;
      for (let j = 0; j < cent.length; j++) { const d = dist2(p, cent[j]); if (d < bd) { bd = d; bi = j; } }
      sum[bi][0] += p[0]; sum[bi][1] += p[1]; sum[bi][2] += p[2]; n[bi]++;
    }
    for (let j = 0; j < cent.length; j++) if (n[j]) cent[j] = [sum[j][0] / n[j], sum[j][1] / n[j], sum[j][2] / n[j]];
  }
  return cent.map((c, j) => ({ c, n: n[j] })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/**
 * Perceived-brightness window (WCAG relative luminance) per mode: HSL lightness alone lets a yellow at L 0.5
 * glare (luminance ≈ 0.5) while a blue at L 0.5 is dim (≈ 0.07).
 */
export const LUM = { dark: [0.012, 0.15], light: [0.42, 0.78] } as const;

/** Lightness / saturation window per mode: the background must stay behind the text. */
export function shapeForMode(c: Rgb, mode: 'dark' | 'light'): Rgb {
  const [h, s, l0] = rgbToHsl(c);
  const grey = s < 0.08;
  const sat = grey ? s : mode === 'dark' ? clamp(s * 1.2 + 0.08, 0, 0.95) : clamp(s * 0.95, 0, 0.85);
  let l = mode === 'dark' ? clamp(l0, 0.14, 0.5) : clamp(l0, 0.66, 0.88);
  // then pull the lightness until the luminance is inside the window (bisection, a few steps)
  const [lo, hi] = LUM[mode];
  const lum = (x: number) => luminanceRgb(hslToRgb([h, sat, x]));
  if (lum(l) > hi) { let a = 0, b = l; for (let i = 0; i < 14; i++) { const m = (a + b) / 2; if (lum(m) > hi) b = m; else a = m; } l = a; }
  else if (lum(l) < lo) { let a = l, b = 1; for (let i = 0; i < 14; i++) { const m = (a + b) / 2; if (lum(m) < lo) a = m; else b = m; } l = b; }
  return hslToRgb([h, sat, l]);
}

/** Spread of a palette = mean pairwise RGB distance (0..441). */
function spread(p: Rgb[]) {
  let s = 0, n = 0;
  for (let i = 0; i < p.length; i++) for (let j = i + 1; j < p.length; j++) { s += Math.sqrt(dist2(p[i], p[j])); n++; }
  return n ? s / n : 0;
}

/** Lighter / darker sibling of `c` (dl = lightness shift), clamped to the mode's window. */
function sibling(c: Rgb, dl: number, mode: 'dark' | 'light'): Rgb {
  const [h, s, l] = rgbToHsl(c);
  return shapeForMode(hslToRgb([(h + dl * 40 + 360) % 360, s, clamp(l + dl, 0, 1)]), mode);
}

/** Always PALETTE_SIZE colours: shaped, padded with siblings when the art has few colours or little contrast. */
export function finishPalette(raw: Rgb[], mode: 'dark' | 'light'): Rgb[] {
  const base = raw.length ? raw : [[60, 60, 60] as Rgb];
  let out = base.slice(0, PALETTE_SIZE).map((c) => shapeForMode(c, mode));
  // Siblings go both ways: a bright cover sits at the top of the dark window, so "lighter" alone would be flat.
  const shifts = mode === 'dark' ? [0.12, -0.14, 0.2, -0.24] : [-0.12, 0.06, -0.2, 0.03];
  let i = 0;
  while (out.length < PALETTE_SIZE) { out.push(sibling(out[i % out.length], shifts[i % shifts.length], mode)); i++; }
  // Nearly flat art (one colour field): give the blobs some shape.
  if (spread(out) < 28) out = [out[0], ...shifts.map((d) => sibling(out[0], d, mode))];
  return out;
}

/** Palette from cover pixels (32×32 RGBA). */
export function coverPalette(px: ArrayLike<number>, mode: 'dark' | 'light'): Rgb[] {
  return finishPalette(clusters(px).map((x) => x.c), mode);
}

/** No cover: the theme accent + its second accent + surfaces (hex strings; bad values are skipped). */
export function fallbackPalette(hexes: string[], mode: 'dark' | 'light'): Rgb[] {
  const ok: Rgb[] = [];
  for (const h of hexes) { try { if (/^#[0-9a-f]{3,6}$/i.test(h.trim())) ok.push(rgb(h.trim())); } catch { /* skip */ } }
  return finishPalette(ok, mode);
}
