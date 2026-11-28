/**
 * Dictionary checks: every locale has only keys English has, with the same `{placeholders}` and the plural forms
 * its language needs; Russian is complete; the backend strings match the `tr*("key", "English")` calls in Rust.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { en } from './locales/en';
import ru from './locales/ru';
import { LANGS, matchLang, type Lang } from './langs';
import { flatNamespace, loadLocale, setActive, t } from './index';
import { isPlural, PLURAL_CATEGORIES, type Leaf, type Plural, type Tree } from './types';

const ROOT = join(__dirname, '..', '..');

/** key → leaf of a dictionary tree. */
function leaves(tree: Tree, prefix = '', out = new Map<string, Leaf>()): Map<string, Leaf> {
  for (const [k, v] of Object.entries(tree)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string' || isPlural(v)) out.set(key, v);
    else leaves(v, key, out);
  }
  return out;
}
const holes = (s: string) => new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]));
const formsOf = (v: Leaf) => (typeof v === 'string' ? [v] : Object.values(v).filter((x): x is string => typeof x === 'string'));
const holesOf = (v: Leaf) => new Set(formsOf(v).flatMap((s) => [...holes(s)]));

const EN = leaves(en as unknown as Tree);

describe('dictionaries', () => {
  afterAll(() => setActive('ru', ru as unknown as Tree));

  it('English: no plain object uses a plural category as a key; plurals have {n}', () => {
    const bad: string[] = [];
    const visit = (tree: Tree, path: string) => {
      for (const [k, v] of Object.entries(tree)) {
        if (typeof v === 'string') { if ((PLURAL_CATEGORIES as readonly string[]).includes(k)) bad.push(`${path}${k}`); continue; }
        if (isPlural(v)) continue;
        visit(v, `${path}${k}.`);
      }
    };
    visit(en as unknown as Tree, '');
    expect(bad).toEqual([]);
  });

  for (const { code } of LANGS) {
    if (code === 'en') continue;
    it(`${code}: only English keys, same placeholders, the plural forms of the language`, async () => {
      const dict = await loadLocale(code as Lang);
      const L = leaves(dict);
      const cats = new Intl.PluralRules(code).resolvedOptions().pluralCategories as string[];
      const problems: string[] = [];
      for (const [key, v] of L) {
        const e = EN.get(key);
        if (!e) { problems.push(`unknown key ${key}`); continue; }
        if (typeof e === 'string' !== (typeof v === 'string')) { problems.push(`${key}: ${typeof e === 'string' ? 'string' : 'plural'} expected`); continue; }
        const want = holesOf(e);
        if (typeof v === 'string') {
          const got = holes(v);
          if ([...want].some((h) => !got.has(h)) || [...got].some((h) => !want.has(h))) problems.push(`${key}: placeholders {${[...got]}} ≠ English {${[...want]}}`);
        } else {
          for (const s of formsOf(v)) for (const h of holes(s)) if (!want.has(h)) problems.push(`${key}: unknown placeholder {${h}}`);
          const missing = cats.filter((c) => c !== 'zero' && c !== 'two' && !(v as Plural)[c as keyof Plural]);
          if (missing.length) problems.push(`${key}: plural forms missing for ${code}: ${missing.join(', ')}`);
        }
      }
      expect(problems).toEqual([]);
    });
  }

  it('Russian is complete', () => {
    const R = leaves(ru as unknown as Tree);
    expect([...EN.keys()].filter((k) => !R.has(k))).toEqual([]);
  });

  it('t(): plural, interpolation, English fallback, unknown key', async () => {
    setActive('ru', ru as unknown as Tree);
    expect(t('common.count.tracks', { n: 1 })).toBe('1 трек');
    expect(t('common.count.tracks', { n: 3 })).toBe('3 трека');
    expect(t('common.count.tracks', { n: 7845 }).split(String.fromCharCode(160)).join(' ')).toBe('7 845 треков'); // ru groups with a no-break space
    expect(t('common.count.tracksGen', { n: 21 })).toBe('21 трека');
    const de = await loadLocale('de');
    setActive('de', de);
    expect(t('common.count.tracks', { n: 1 })).not.toBe('common.count.tracks'); // the German file loads and resolves
    setActive('de', {} as Tree); // a dictionary without the key
    expect(t('common.count.tracks', { n: 1 })).toBe('1 track'); // English fallback, English plural rules
    expect(t('nope.key' as never)).toBe('nope.key');
    setActive('ru', ru as unknown as Tree);
  });

  it('system language matching', () => {
    expect(matchLang(['de-AT'])).toBe('de');
    expect(matchLang(['pt-PT'])).toBe('pt-BR');
    expect(matchLang(['zh-Hant-TW'])).toBe('zh-CN');
    expect(matchLang(['ko-KR'])).toBe('en');
    expect(matchLang(['kk-KZ', 'ru-RU'])).toBe('ru');
    expect(matchLang([])).toBe('en');
  });
});

// ---- backend strings ↔ Rust ----

function rustFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== 'target' && name !== 'vendor') rustFiles(p, out); } else if (name.endsWith('.rs')) out.push(p);
  }
  return out;
}
const RUST = [...rustFiles(join(ROOT, 'src-tauri', 'src')), ...rustFiles(join(ROOT, 'crates'))];
/** Rust string literal body → its value (only the escapes used in UI text). */
const unescape = (s: string) => s.replace(/\\(["\\n])/g, (_, c: string) => (c === 'n' ? '\n' : c));

describe('backend strings', () => {
  // tr("key", "English") · tr_args("key", "English {x}", …) · tr_n("key", n, "one", "other", …)
  const calls = new Map<string, { en: string | [string, string]; at: string }>();
  for (const f of RUST) {
    const src = readFileSync(f, 'utf8').replace(/^\s*\/\/.*$/gm, ''); // doc comments show examples
    const at = relative(ROOT, f);
    for (const m of src.matchAll(/\btr(?:_args)?\(\s*"([\w.]+)",\s*"((?:[^"\\]|\\.)*)"/g)) calls.set(m[1], { en: unescape(m[2]), at });
    for (const m of src.matchAll(/\btr_n\(\s*"([\w.]+)",\s*[^,]+,\s*"((?:[^"\\]|\\.)*)",\s*"((?:[^"\\]|\\.)*)"/g)) calls.set(m[1], { en: [unescape(m[2]), unescape(m[3])], at });
  }
  const B = leaves((en as unknown as Tree).backend as Tree);

  it('every tr*() key is in en.backend with the same English text', () => {
    const problems: string[] = [];
    for (const [key, { en: text, at }] of calls) {
      if (key.startsWith('x.')) continue; // riff-core's own unit test keys
      const v = B.get(key);
      if (!v) { problems.push(`${at}: ${key} missing in locales/en/backend.ts`); continue; }
      if (typeof text === 'string') { if (v !== text) problems.push(`${at}: ${key}: Rust «${text}» ≠ TS «${String(v)}»`); }
      else if (typeof v === 'string' || v.one !== text[0] || v.other !== text[1]) problems.push(`${at}: ${key}: plural «${text.join(' / ')}» ≠ TS`);
    }
    expect(problems).toEqual([]);
  });

  it('every en.backend key is used by Rust', () => {
    expect([...B.keys()].filter((k) => !calls.has(k))).toEqual([]);
  });

  it('flat strings for the backend carry plural forms as key.category', () => {
    setActive('ru', ru as unknown as Tree);
    const flat = flatNamespace('backend');
    for (const [k, v] of B) {
      if (typeof v === 'string') expect(flat[k]).toBeTypeOf('string');
      else expect(flat[`${k}.other`]).toBeTypeOf('string');
    }
  });
});
