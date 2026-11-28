/**
 * i18n — a tiny in-house layer (no dependency). See src/i18n/TRANSLATING.md.
 *
 *   t('settings.sound.output.title')                 → current language, English fallback per key
 *   t('common.count.tracks', { n: 5 })               → plural by Intl.PluralRules(lang).select(n): «5 треков»
 *   const t = useT()                                 → same in React; the component re-renders on a language switch
 *
 * Only the active locale is in memory: English is bundled (source of truth for keys, `Messages`), the others are
 * lazy chunks loaded by `applyLanguage()` (boot: src/i18n/boot.ts, before the first paint).
 * Numbers in params are formatted for the locale; dates / numbers / relative times: `fmtNum`, `fmtDate`, `fmtRel`.
 */
import { create } from 'zustand';
import { en, type Messages } from './locales/en';
import { isLang, type Lang } from './langs';
import { isPlural, type Leaf, type Leaves, type Params, type PartialMessages, type Plural, type Tree } from './types';

export type { Messages };
export type Locale = PartialMessages<Messages>;
export type Key = Leaves<Messages>;
export { LANGS, isLang, matchLang, type Lang } from './langs';
export { p, type Plural } from './types';

let lang: Lang = 'en';
let active: Tree = en as unknown as Tree;
/** >0 while `inEnglish()` runs (palette: English titles as extra search terms). */
let forceEn = 0;
const cache = new Map<string, Leaf | null>();
const enCache = new Map<string, Leaf | null>();

function walk(dict: Tree, key: string): Leaf | null {
  let node: Leaf | Tree | undefined = dict;
  for (const part of key.split('.')) {
    if (!node || typeof node !== 'object' || isPlural(node)) return null;
    node = (node as Tree)[part];
  }
  return typeof node === 'string' || isPlural(node) ? node : null;
}
function lookup(dict: Tree, key: string, c: Map<string, Leaf | null>): Leaf | null {
  let v = c.get(key);
  if (v === undefined) { v = walk(dict, key); c.set(key, v); }
  return v;
}

const pluralRules = new Map<string, Intl.PluralRules>();
const numberFormats = new Map<string, Intl.NumberFormat>();
function pluralForm(v: Plural, n: number, l: string): string {
  let r = pluralRules.get(l);
  if (!r) pluralRules.set(l, r = new Intl.PluralRules(l));
  return v[r.select(n)] ?? v.other;
}
function interpolate(s: string, params: Params, l: string): string {
  return s.replace(/\{(\w+)\}/g, (m, name: string) => {
    const v = params[name];
    if (v === undefined) return m;
    return typeof v === 'number' ? fmtNumIn(l, v) : v;
  });
}

/** Translate `key` into the current language (English when the locale lacks it; the key itself when nobody has it). */
export function t(key: Key, params?: Params): string {
  const english = forceEn > 0 || lang === 'en';
  const l = english ? 'en' : lang;
  let v = english ? null : lookup(active, key, cache);
  let vl = l;
  if (v == null) { v = lookup(en as unknown as Tree, key, enCache); vl = 'en'; }
  if (v == null) {
    if (import.meta.env.DEV) console.warn(`i18n: missing key ${key}`);
    return key;
  }
  const s = typeof v === 'string' ? v : pluralForm(v, Number(params?.n ?? 0), vl);
  return params ? interpolate(s, params, l) : s;
}

/** Run `fn` with English as the language (synchronous; palette search adds English titles / keywords). */
export function inEnglish<T>(fn: () => T): T {
  forceEn++;
  try { return fn(); } finally { forceEn--; }
}

/** Current language (non-React code). */
export const getLang = (): Lang => lang;
/** Intl locale tag of the current language (number / date formatting, collation). */
export const intlLocale = (): string => (forceEn > 0 ? 'en' : lang);

function fmtNumIn(l: string, v: number, opts?: Intl.NumberFormatOptions): string {
  const k = opts ? `${l}|${JSON.stringify(opts)}` : l;
  let f = numberFormats.get(k);
  if (!f) numberFormats.set(k, f = new Intl.NumberFormat(l, opts));
  return f.format(v);
}
/** «7 842» (ru), «7,842» (en). */
export const fmtNum = (v: number, opts?: Intl.NumberFormatOptions) => fmtNumIn(intlLocale(), v, opts);
/** Date / time in the current language: fmtDate(ms, { day: 'numeric', month: 'long' }) → «28 ноября», «November 28». */
export function fmtDate(d: Date | number | string, opts?: Intl.DateTimeFormatOptions): string {
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat(intlLocale(), opts).format(date);
}
/** Relative time: fmtRel(-3, 'day') → «3 дня назад», «3 days ago». */
export const fmtRel = (v: number, unit: Intl.RelativeTimeFormatUnit, opts?: Intl.RelativeTimeFormatOptions) =>
  new Intl.RelativeTimeFormat(intlLocale(), { numeric: 'auto', ...opts }).format(v, unit);
/** Case-insensitive compare / lower-casing for the current language. */
export const lower = (s: string) => s.toLocaleLowerCase(intlLocale());

// ---- React ----

const useLangStore = create<{ lang: Lang }>(() => ({ lang: 'en' }));
/** The current language; the component re-renders when it changes. */
export const useLang = (): Lang => useLangStore((s) => s.lang);

const bound = new Map<Lang, typeof t>();
/**
 * `const t = useT()` — the component re-renders on a language switch. The function's identity changes with the
 * language, so put `t` into `useMemo` / `useCallback` deps when text is computed there.
 */
export function useT(): typeof t {
  const l = useLang();
  let f = bound.get(l);
  if (!f) bound.set(l, f = (key, params) => t(key, params));
  return f;
}

// ---- loading ----

const loaders = import.meta.glob<{ default: Locale }>(['./locales/*/index.ts', '!./locales/en/index.ts']);

/** Load a locale's dictionary (lazy chunk). English is always there. */
export async function loadLocale(code: Lang): Promise<Tree> {
  if (code === 'en') return en as unknown as Tree;
  const load = loaders[`./locales/${code}/index.ts`];
  if (!load) return en as unknown as Tree;
  return (await load()).default as unknown as Tree;
}

/** Make `code` the active language (dictionary already loaded). Tests and boot use it; the app calls `applyLanguage`. */
export function setActive(code: Lang, dict: Tree) {
  lang = code;
  active = dict;
  cache.clear();
  if (typeof document !== 'undefined') document.documentElement.lang = code;
  useLangStore.setState({ lang: code });
}

let applying = 0;
/** Load + activate a language; a newer call wins over a slower older one. */
export async function applyLanguage(code: Lang): Promise<void> {
  const my = ++applying;
  const dict = await loadLocale(isLang(code) ? code : 'en');
  if (my !== applying) return;
  setActive(isLang(code) ? code : 'en', dict);
}

/**
 * Flat strings of one namespace in the current language with English fallback: { 'tray.quit': 'Quit',
 * 'autoeq.albums.one': '{n} album', … } — what the backend gets (`setUiLanguage`).
 */
export function flatNamespace(ns: keyof Messages): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (enNode: Tree, cur: Tree | undefined, prefix: string) => {
    for (const [k, v] of Object.entries(enNode)) {
      const key = prefix ? `${prefix}.${k}` : k;
      const c = cur?.[k];
      if (typeof v === 'string') out[key] = typeof c === 'string' ? c : v;
      else if (isPlural(v)) {
        const forms = isPlural(c) ? c : v;
        for (const [cat, s] of Object.entries(forms)) if (typeof s === 'string') out[`${key}.${cat}`] = s;
      } else visit(v, c && typeof c === 'object' && !isPlural(c) ? (c as Tree) : undefined, key);
    }
  };
  visit((en as unknown as Tree)[ns] as Tree, (active[ns] as Tree | undefined), '');
  return out;
}
