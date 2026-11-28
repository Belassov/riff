import { describe, expect, it } from 'vitest';
import { luminanceRgb, rgbToHsl, type Rgb } from '@/lib/contrast';
import { clusters, coverPalette, fallbackPalette, LUM, PALETTE_SIZE } from './livePalette';

/** RGBA pixels: `parts` = [colour, count]. */
function px(parts: Array<[Rgb, number]>): Uint8ClampedArray {
  const out: number[] = [];
  for (const [c, n] of parts) for (let i = 0; i < n; i++) out.push(c[0], c[1], c[2], 255);
  return new Uint8ClampedArray(out);
}

describe('live background palette', () => {
  it('finds the colour fields of a cover, largest first', () => {
    const cl = clusters(px([[[20, 120, 200], 600], [[230, 40, 40], 300], [[250, 220, 30], 124]]));
    expect(cl.length).toBe(3);
    expect(cl[0].n).toBe(600);
    expect(cl[0].c[2]).toBeGreaterThan(150); // blue field first
  });

  it('always returns 5 colours inside the mode window', () => {
    for (const mode of ['dark', 'light'] as const) {
      const p = coverPalette(px([[[255, 255, 255], 500], [[0, 0, 0], 524]]), mode);
      expect(p.length).toBe(PALETTE_SIZE);
      for (const c of p) {
        const l = rgbToHsl(c)[2];
        if (mode === 'dark') expect(l).toBeLessThanOrEqual(0.5 + 1e-6); else expect(l).toBeGreaterThanOrEqual(0.66 - 1e-6);
      }
    }
  });

  it('a bright yellow does not glare on a dark theme', () => {
    const p = coverPalette(px([[[255, 220, 0], 1024]]), 'dark');
    for (const c of p) expect(luminanceRgb(c)).toBeLessThanOrEqual(LUM.dark[1] + 0.005);
  });

  it('a one-colour cover still gets a gradient with shape', () => {
    const p = coverPalette(px([[[200, 30, 60], 1024]]), 'dark');
    const ls = p.map((c) => rgbToHsl(c)[2]);
    expect(Math.max(...ls) - Math.min(...ls)).toBeGreaterThan(0.08);
  });

  it('greyscale art stays grey (no invented hue)', () => {
    const p = coverPalette(px([[[128, 128, 128], 512], [[40, 40, 40], 512]]), 'dark');
    for (const c of p) expect(rgbToHsl(c)[1]).toBeLessThan(0.1);
  });

  it('falls back to theme colours, skipping bad values', () => {
    const p = fallbackPalette(['#ff2d2d', ' #00e5ff ', 'nope', ''], 'dark');
    expect(p.length).toBe(PALETTE_SIZE);
  });
});
