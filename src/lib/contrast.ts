/**
 * Colour maths shared by the theme contrast test and the runtime «Акцент из обложки» derivation
 * (no imports, no DOM — safe in tests and stores).
 *
 *  - WCAG 2.x relative luminance / contrast ratio on `#rgb` / `#rrggbb`;
 *  - HSL ⇄ RGB;
 *  - `deriveAccent(seed, surfaces)` — turn any vivid colour into a contrast-safe accent set
 *    (`--acc`, `--acc-ink`, `--acc-fg`, `--sel`) for the current palette: hue is kept, lightness (and, as a last
 *    resort, saturation) is moved just far enough to meet the same minimums the theme test enforces.
 */

export type Rgb = [number, number, number];
export type Hsl = [h: number, s: number, l: number];

export const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

export function rgb(hex: string): Rgb {
  let h = hex.trim().slice(1);
  if (h.length === 3) h = [...h].map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as Rgb;
}

export function toHex([r, g, b]: Rgb): string {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

const lin = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
export function luminanceRgb([r, g, b]: Rgb) { return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b); }
export function luminance(hex: string) { return luminanceRgb(rgb(hex)); }

/** WCAG contrast ratio (1..21) of two hex colours. */
export function contrast(a: string, b: string) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** h 0..360, s/l 0..1. */
export function rgbToHsl([r, g, b]: Rgb): Hsl {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min, l = (max + min) / 2;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}

export function hslToRgb([h, s, l]: Hsl): Rgb {
  const c = (1 - Math.abs(2 * l - 1)) * s, hp = (((h % 360) + 360) % 360) / 60, x = c * (1 - Math.abs((hp % 2) - 1)), m = l - c / 2;
  const [r, g, b] = hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x] : hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

export const hslHex = (h: number, s: number, l: number) => toHex(hslToRgb([h, s, l]));

/** Linear mix of two hex colours (t = share of `b`). */
export function mix(a: string, b: string, t: number): string {
  const x = rgb(a), y = rgb(b);
  return toHex([0, 1, 2].map((i) => x[i] + (y[i] - x[i]) * t) as Rgb);
}

/**
 * Move the lightness of (h, s) away from `l` in direction `dir` (+1 lighter / −1 darker) until `ok(hex)` holds.
 * Returns the first passing colour, or null when even the end of the range fails.
 */
function walkL(h: number, s: number, l: number, dir: 1 | -1, ok: (hex: string) => boolean): string | null {
  for (let i = 0; i <= 100; i++) {
    const v = l + dir * i * 0.01;
    if (v < 0 || v > 1) break;
    const hex = hslHex(h, s, v);
    if (ok(hex)) return hex;
  }
  return null;
}

export interface AccentSurfaces {
  /** Palette surfaces as hex (`--bg`, `--s1`, `--s3`). */
  bg: string; s1: string; s3: string;
  /** Body text (`--tx`) — must stay readable on the derived `--sel`. */
  tx: string;
  mode: 'dark' | 'light';
}

export interface AccentSet { acc: string; accInk: string; accFg: string; sel: string }

/** Same minimums as the theme test (src/lib/themeContrast.test.ts). */
export const ACCENT_MIN = { text: 4.5, graphic: 3 } as const;

/** Seeds below this HSL saturation (or nearly black / white) count as greyscale art → no override. */
export const MIN_SEED_SAT = 0.25;

/**
 * Contrast-safe accent tokens from a seed colour, for one palette:
 *  - `acc`     fill (play button, playing row, primary button): the seed, pulled into a usable lightness band and
 *              ≥ 3:1 against `s1` (so the play button needs no outline);
 *  - `accInk`  text on `acc`: near-white or near-black, whichever reaches ≥ 4.5:1 (acc lightness is nudged if neither does);
 *  - `accFg`   accent as text / icons: same hue, ≥ 4.5:1 on `bg`, `s1` and the derived `sel`, ≥ 3:1 on `s3`;
 *  - `sel`     selected-row tint: a little of the accent mixed into `s1`, `tx` stays ≥ 4.5:1 on it.
 * Returns null for a greyscale seed (callers fall back to the theme accent).
 */
export function deriveAccent(seed: string, p: AccentSurfaces): AccentSet | null {
  if (!HEX.test(seed)) return null;
  const [h, s0, l0] = rgbToHsl(rgb(seed));
  if (s0 < MIN_SEED_SAT || l0 < 0.08 || l0 > 0.95) return null;
  const dark = p.mode === 'dark';
  const s = Math.min(0.92, Math.max(0.5, s0));
  const INK_LIGHT = '#ffffff', INK_DARK = '#0b0b0b';
  const inkFor = (acc: string) => (contrast(INK_LIGHT, acc) >= contrast(INK_DARK, acc) ? INK_LIGHT : INK_DARK);
  const accOk = (acc: string) => contrast(acc, p.s1) >= ACCENT_MIN.graphic && contrast(inkFor(acc), acc) >= ACCENT_MIN.text;

  // Fill: keep the cover's lightness inside a band that reads as "a colour" on this ground, then fix contrast.
  const l = Math.min(dark ? 0.66 : 0.52, Math.max(dark ? 0.46 : 0.36, l0));
  const acc = walkL(h, s, l, dark ? 1 : -1, accOk) ?? walkL(h, s, l, dark ? -1 : 1, accOk);
  if (!acc) return null;
  const accInk = inkFor(acc);

  // Selection tint first (accFg must be readable on it).
  let sel = p.s1;
  for (const t of dark ? [0.2, 0.16, 0.12, 0.08, 0.04] : [0.16, 0.12, 0.08, 0.04]) {
    const c = mix(p.s1, acc, t);
    if (contrast(p.tx, c) >= ACCENT_MIN.text + 0.5) { sel = c; break; }
  }

  // Text accent: lighter than the fill on dark grounds, darker on light ones.
  const fgOk = (c: string) => contrast(c, p.bg) >= ACCENT_MIN.text && contrast(c, p.s1) >= ACCENT_MIN.text
    && contrast(c, sel) >= ACCENT_MIN.text && contrast(c, p.s3) >= ACCENT_MIN.graphic;
  const [, , la] = rgbToHsl(rgb(acc));
  let accFg = walkL(h, s, la, dark ? 1 : -1, fgOk);
  // Very saturated blues / reds can't reach 4.5:1 by lightness alone on some grounds → ease the saturation.
  for (let k = 1; !accFg && k <= 6; k++) accFg = walkL(h, s * (1 - k * 0.12), la, dark ? 1 : -1, fgOk);
  if (!accFg) return null;
  return { acc, accInk, accFg, sel };
}
