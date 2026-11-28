import { describe, expect, it } from 'vitest';
import { ACCENT_MIN, contrast, deriveAccent, hslHex, hslToRgb, luminance, mix, rgb, rgbToHsl, toHex, type AccentSurfaces } from './contrast';
import { STYLES } from './styles';
import { paletteBlock } from './testTokens';

describe('colour maths', () => {
  it('parses hex and computes WCAG contrast', () => {
    expect(rgb('#fff')).toEqual([255, 255, 255]);
    expect(rgb('#0a141e')).toEqual([10, 20, 30]);
    expect(luminance('#000000')).toBe(0);
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
    expect(contrast('#123456', '#fedcba')).toBeCloseTo(contrast('#fedcba', '#123456'), 10);
  });
  it('round-trips HSL', () => {
    for (const c of ['#e3242b', '#29d0e3', '#7c8cff', '#f2e30c', '#808080', '#000000', '#ffffff', '#13579b']) {
      expect(toHex(hslToRgb(rgbToHsl(rgb(c))))).toBe(c);
    }
    expect(hslHex(0, 1, 0.5)).toBe('#ff0000');
    expect(hslHex(120, 1, 0.25)).toBe('#008000');
    expect(mix('#000000', '#ffffff', 0.5)).toBe('#808080');
  });
});

/** Cover-like seeds: every hue at several saturations / lightnesses (incl. very dark, pastel and neon ones). */
const SEEDS: string[] = [];
for (let h = 0; h < 360; h += 15) for (const s of [0.3, 0.6, 1]) for (const l of [0.12, 0.3, 0.5, 0.7, 0.9]) SEEDS.push(hslHex(h, s, l));

describe('deriveAccent (accent from cover)', () => {
  it('ignores greyscale / near-black / near-white art', () => {
    const p = surfaces('kinetic', 'dark');
    for (const c of ['#808080', '#101010', '#f4f4f4', '#8a8580', '#050308', 'nope']) expect(deriveAccent(c, p), c).toBeNull();
  });

  for (const st of STYLES) {
    for (const mode of ['dark', 'light'] as const) {
      it(`${st.id}/${mode}: derived tokens meet the theme minimums for every seed`, () => {
        const p = surfaces(st.id, mode);
        const fails: string[] = [];
        let derived = 0;
        for (const seed of SEEDS) {
          const a = deriveAccent(seed, p);
          if (!a) continue;
          derived++;
          const need = (name: string, fg: string, bg: string, min: number) => { const r = contrast(fg, bg); if (r < min) fails.push(`${seed}: ${name} ${r.toFixed(2)} < ${min}`); };
          need('acc-ink on acc', a.accInk, a.acc, ACCENT_MIN.text);
          need('acc-fg on bg', a.accFg, p.bg, ACCENT_MIN.text);
          need('acc-fg on s1', a.accFg, p.s1, ACCENT_MIN.text);
          need('acc-fg on sel', a.accFg, a.sel, ACCENT_MIN.text);
          need('acc-fg on s3', a.accFg, p.s3, ACCENT_MIN.graphic);
          need('tx on sel', p.tx, a.sel, ACCENT_MIN.text);
          need('acc (play button) on s1', a.acc, p.s1, ACCENT_MIN.graphic);
          // The hue survives (±12°): it is still "the cover's colour".
          const dh = Math.abs(rgbToHsl(rgb(a.acc))[0] - rgbToHsl(rgb(seed))[0]);
          if (Math.min(dh, 360 - dh) > 12) fails.push(`${seed}: hue drifted to ${a.acc}`);
        }
        expect(fails).toEqual([]);
        // Vivid seeds must actually produce an accent (the feature is not a silent no-op).
        expect(derived).toBeGreaterThan(SEEDS.length * 0.9);
      });
    }
  }
});

function surfaces(style: string, mode: 'dark' | 'light'): AccentSurfaces {
  const t = paletteBlock(style, mode)!;
  return { bg: t.bg, s1: t.s1, s3: t.s3, tx: t.tx, mode };
}
