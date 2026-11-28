/**
 * Supported UI languages. `name` is the language's own name (shown as is in every UI language).
 * Add a language: an entry here + `locales/<code>/index.ts` (see src/i18n/TRANSLATING.md).
 */
export const LANGS = [
  { code: 'en', name: 'English' },
  { code: 'ru', name: 'Русский' },
  { code: 'uk', name: 'Українська' },
  { code: 'de', name: 'Deutsch' },
  { code: 'es', name: 'Español' },
  { code: 'fr', name: 'Français' },
  { code: 'pt-BR', name: 'Português (Brasil)' },
  { code: 'zh-CN', name: '中文 (简体)' },
  { code: 'ja', name: '日本語' },
] as const;

export type Lang = (typeof LANGS)[number]['code'];

export const isLang = (v: unknown): v is Lang => typeof v === 'string' && LANGS.some((l) => l.code === v);

/** BCP 47 primary subtag → supported language (pt-PT, pt-BR → pt-BR; zh-TW, zh-Hans → zh-CN). */
const BY_PRIMARY: Record<string, Lang> = { en: 'en', ru: 'ru', uk: 'uk', de: 'de', es: 'es', fr: 'fr', pt: 'pt-BR', zh: 'zh-CN', ja: 'ja' };

/**
 * The first supported language of a preference list (Windows user UI languages / navigator.languages), by the
 * primary subtag; nothing supported → English. `ko-KR` → 'en', `["kk-KZ", "ru-RU"]` → 'ru', `de-AT` → 'de'.
 */
export function matchLang(tags: readonly string[]): Lang {
  for (const tag of tags) {
    const primary = tag.trim().toLowerCase().split(/[-_]/)[0];
    const hit = BY_PRIMARY[primary];
    if (hit) return hit;
  }
  return 'en';
}
