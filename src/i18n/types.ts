/**
 * Types of the i18n layer (src/i18n). The English dictionary (`locales/en`) is the source of truth for keys:
 * `Messages = typeof en`. A leaf is a string (with `{name}` placeholders) or a plural object made with `p()`.
 */

/** Plural forms of one message, by `Intl.PluralRules` category. `other` is required (fractions, fallback). */
export interface Plural {
  zero?: string;
  one?: string;
  two?: string;
  few?: string;
  many?: string;
  other: string;
}

/** Plural categories — never use these words as keys of a plain (non-plural) dictionary object. */
export const PLURAL_CATEGORIES = ['zero', 'one', 'two', 'few', 'many', 'other'] as const;

/** Mark a plural message: `p({ one: '{n} track', other: '{n} tracks' })`. Selected by `params.n`. */
export const p = (forms: Plural): Plural => forms;

/** Is a dictionary node a plural object? (an object with a string `other` and only plural categories as keys) */
export function isPlural(v: unknown): v is Plural {
  if (!v || typeof v !== 'object' || typeof (v as Plural).other !== 'string') return false;
  return Object.keys(v).every((k) => (PLURAL_CATEGORIES as readonly string[]).includes(k));
}

export type Leaf = string | Plural;
export interface Tree { [k: string]: Leaf | Tree }

/** A locale may leave anything out — missing keys fall back to English at runtime. */
export type PartialMessages<T> = { [K in keyof T]?: T[K] extends string ? string : T[K] extends Plural ? Plural : PartialMessages<T[K]> };

/** Dotted paths of every leaf: 'settings.sound.output.title'. */
export type Leaves<T, P extends string = ''> = {
  [K in keyof T & string]: T[K] extends string | Plural ? `${P}${K}` : Leaves<T[K], `${P}${K}.`>;
}[keyof T & string];

/** Interpolation values. Numbers are formatted with the current locale («7 842», «7,842»); pass a string to keep it raw (years, ids). */
export type Params = Record<string, string | number>;
