/**
 * Theme sanity for every registered style × mode (src/lib/styles.ts ↔ src/styles/tokens.css):
 *  - every palette defines every colour token, every style defines its shape/font tokens;
 *  - WCAG contrast: text ≥ 4.5:1, meaningful graphics (play button, meters, placeholder cover text) ≥ 3:1.
 * Every theme must pass without exceptions (KNOWN is empty; an entry there must really fail, so the list stays honest).
 * Colour maths: ./contrast.ts (shared with the runtime «Акцент из обложки» derivation); CSS parsing: ./testTokens.ts.
 */
import { describe, expect, it } from 'vitest';
import { contrast, HEX } from './contrast';
import { STYLES } from './styles';
import { tokenBlock as block, tokensCss as css } from './testTokens';

const COLOR_TOKENS = [
  'bg', 's1', 's2', 's3', 'line', 'line2', 'tx', 'mu', 'acc', 'acc-ink', 'acc-fg', 'acc-gfx', 'acc2', 'sel',
  'bdg-bg', 'bdg-ink', 'bdg-bd', 'btn-bd', 'vu1', 'vu2', 'vu3',
  'cv1', 'cv1i', 'cv2', 'cv2i', 'cv3', 'cv3i', 'cv4', 'cv4i', 'ov',
] as const;
const SHAPE_TOKENS = ['r', 'r2', 'rp', 'fd', 'fds', 'fdw', 'fu'] as const;

type Check = { name: string; fg: string; bg: string; min: number };
function checks(t: Record<string, string>): Check[] {
  const badgeBg = t['bdg-bg'] === 'transparent' ? null : t['bdg-bg'];
  const c: Check[] = [];
  const add = (fg: string, bg: string, min: number, name = `${fg} on ${bg}`) => c.push({ name, fg: t[fg] ?? fg, bg: t[bg] ?? bg, min });
  // text ≥ 4.5
  for (const bg of ['bg', 's1', 's2', 'sel']) add('tx', bg, 4.5);
  for (const bg of ['bg', 's1']) add('mu', bg, 4.5);
  add('acc-ink', 'acc', 4.5);
  for (const bg of ['bg', 's1', 'sel']) add('acc-fg', bg, 4.5);
  if (badgeBg) add('bdg-ink', 'bdg-bg', 4.5); else { add('bdg-ink', 's1', 4.5, 'bdg-ink on s1 (transparent badge)'); add('bdg-ink', 'bg', 4.5, 'bdg-ink on bg (transparent badge)'); }
  // graphics ≥ 3
  const play = contrast(t.acc, t.s1) >= contrast(t['btn-bd'], t.s1) ? 'acc' : 'btn-bd';
  add(play, 's1', 3, 'play button (acc fill or btn-bd border) on s1');
  add('acc-fg', 's3', 3, 'acc-fg icon on s3 (hover)');
  for (const k of ['vu1', 'vu2', 'vu3', 'acc2', 'acc-gfx']) add(k, 's1', 3);
  add('acc-gfx', 'bg', 3, 'acc-gfx (waveform / spectrum / EQ fill) on bg');
  for (const n of [1, 2, 3, 4]) add(`cv${n}i`, `cv${n}`, 3, `cover placeholder text cv${n}i on cv${n}`);
  return c;
}

/**
 * Measured failures that are accepted as designed. Empty since the old light palettes were fixed
 * (Kinetic / Riso / Acid Light: darker yellows and cyan for meters, a lighter selection tint) — keep it that way.
 */
const KNOWN: Record<string, string[]> = {};

/** Styles whose playing row is a tint + bar instead of the accent fill (CALM_ROW in tokens.css). */
const CALM_ROW = /:root:is\(([^)]*)\)\s*\{[^}]*--row-play-bg:var\(--sel\)/.exec(css)?.[1].match(/data-style="([\w-]+)"/g)?.map((s) => s.slice(12, -1)) ?? [];

describe('playing row tokens', () => {
  it('calm styles are registered and their playing row stays readable (tx / mu / acc-fg on sel)', () => {
    expect(CALM_ROW.length).toBeGreaterThan(0);
    for (const id of CALM_ROW) {
      expect(STYLES.some((s) => s.id === id), id).toBe(true);
      for (const mode of ['dark', 'light'] as const) {
        const t = block(`:root[data-style="${id}"][data-mode="${mode}"]`)!;
        for (const fg of ['tx', 'mu', 'acc-fg']) expect(contrast(t[fg], t.sel), `${id}/${mode}: ${fg} on sel`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe('theme registry ↔ tokens.css', () => {
  it('has no palette blocks for unregistered styles', () => {
    const ids = new Set(STYLES.map((s) => s.id));
    for (const m of css.matchAll(/data-style="([\w-]+)"/g)) expect(ids.has(m[1] as never), `unregistered style ${m[1]}`).toBe(true);
  });
  for (const st of STYLES) {
    it(`${st.id}: shape block defines ${SHAPE_TOKENS.join(' ')}`, () => {
      const shape = block(`:root[data-style="${st.id}"]`);
      expect(shape, `missing :root[data-style="${st.id}"] block`).not.toBeNull();
      for (const k of SHAPE_TOKENS) expect(shape![k], `--${k}`).toBeTruthy();
    });
  }
});

for (const st of STYLES) {
  for (const mode of ['dark', 'light'] as const) {
    const key = `${st.id}/${mode}`;
    describe(`palette ${key}`, () => {
      const t = block(`:root[data-style="${st.id}"][data-mode="${mode}"]`);
      it('defines every colour token as a colour', () => {
        expect(t, 'missing block').not.toBeNull();
        for (const k of COLOR_TOKENS) {
          const v = t![k];
          expect(v, `--${k}`).toBeTruthy();
          if (k === 'ov') expect(v).toMatch(/^rgba\(/);
          else if (k === 'bdg-bg') expect(v === 'transparent' || HEX.test(v), `--${k}: ${v}`).toBe(true);
          else expect(v, `--${k}: ${v}`).toMatch(HEX); // hex only: window chrome (--s1/--tx/--line2) is parsed natively
        }
      });
      it('meets contrast minimums', () => {
        if (!t) return;
        const known = new Set(KNOWN[key] ?? []);
        const fails: string[] = [];
        for (const c of checks(t)) {
          const r = contrast(c.fg, c.bg);
          const ok = r >= c.min;
          if (known.has(c.name)) { expect(ok, `${key}: «${c.name}» now passes (${r.toFixed(2)}) — drop it from KNOWN`).toBe(false); continue; }
          if (!ok) fails.push(`${c.name}: ${r.toFixed(2)} < ${c.min}`);
        }
        expect(fails, key).toEqual([]);
      });
    });
  }
}
