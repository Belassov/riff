/**
 * Theme sanity for every registered style × mode (src/lib/styles.ts ↔ src/styles/tokens.css):
 *  - every palette defines every colour token, every style defines its shape/font tokens;
 *  - WCAG contrast: text ≥ 4.5:1, meaningful graphics (play button, meters, placeholder cover text) ≥ 3:1.
 * A new theme must pass without exceptions. KNOWN lists measured failures of the original three
 * (kept as designed in the F2K brief) — the test fails if one of them starts passing, so the list stays honest.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { STYLES } from './styles';

const css = readFileSync(resolve(__dirname, '../styles/tokens.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const COLOR_TOKENS = [
  'bg', 's1', 's2', 's3', 'line', 'line2', 'tx', 'mu', 'acc', 'acc-ink', 'acc-fg', 'acc2', 'sel',
  'bdg-bg', 'bdg-ink', 'bdg-bd', 'btn-bd', 'vu1', 'vu2', 'vu3',
  'cv1', 'cv1i', 'cv2', 'cv2i', 'cv3', 'cv3i', 'cv4', 'cv4i', 'ov',
] as const;
const SHAPE_TOKENS = ['r', 'r2', 'rp', 'fd', 'fds', 'fdw', 'fu'] as const;

function block(selector: string): Record<string, string> | null {
  const esc = selector.replace(/[[\]"().*]/g, (c) => `\\${c}`);
  const m = new RegExp(`${esc}\\s*\\{([^}]*)\\}`).exec(css);
  if (!m) return null;
  const out: Record<string, string> = {};
  for (const decl of m[1].split(';')) {
    const i = decl.indexOf(':');
    if (i < 0) continue;
    const k = decl.slice(0, i).trim(), v = decl.slice(i + 1).trim();
    if (k.startsWith('--')) out[k.slice(2)] = v;
  }
  return out;
}

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
function rgb(hex: string): [number, number, number] {
  let h = hex.slice(1);
  if (h.length === 3) h = [...h].map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}
function luminance(hex: string) {
  const [r, g, b] = rgb(hex).map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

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
  for (const k of ['vu1', 'vu2', 'vu3', 'acc2']) add(k, 's1', 3);
  for (const n of [1, 2, 3, 4]) add(`cv${n}i`, `cv${n}`, 3, `cover placeholder text cv${n}i on cv${n}`);
  return c;
}

/** Measured failures of the original palettes (reported, not restyled). */
const KNOWN: Record<string, string[]> = {
  'kinetic/light': ['acc-fg on sel' /* 4.499 */, 'vu2 on s1', 'acc2 on s1'],
  'riso/light': ['vu2 on s1', 'acc2 on s1'],
  'acid/light': ['vu1 on s1', 'vu3 on s1', 'acc2 on s1'],
};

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
