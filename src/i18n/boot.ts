/**
 * Language at boot and on change. `settings.language` (ui.json): a language code, or null = follow the system.
 * System = the backend's Windows UI languages (`getSystemLocale`; test mode: `RIFF_TEST_LANG`), navigator.languages
 * only when the backend has none; first supported primary subtag wins, nothing supported → English.
 * The resolved language is reported to the backend with its `backend` strings (`setUiLanguage`).
 */
import { api } from '@/api';
import { applyLanguage, flatNamespace, getLang, isLang, matchLang, type Lang } from './index';

let systemLang: Lang | null = null;

/** The language the system asks for (cached after the first call). */
export async function systemLanguage(): Promise<Lang> {
  if (systemLang) return systemLang;
  const os = await api.getSystemLocale().catch(() => [] as string[]);
  const tags = os.length ? os : typeof navigator !== 'undefined' ? [...navigator.languages] : [];
  return (systemLang = matchLang(tags));
}

/** Resolve a saved setting (code / null / garbage from an old file) to the language to show. */
export async function resolveLanguage(setting: unknown): Promise<Lang> {
  return isLang(setting) ? setting : systemLanguage();
}

function report() {
  void api.setUiLanguage(getLang(), flatNamespace('backend')).catch(() => {});
}

/** Boot step: load + activate the language before the first paint. */
export async function initLanguage(setting: unknown): Promise<void> {
  await applyLanguage(await resolveLanguage(setting));
  report();
}

/** A language switch (settings store `language` changed): applies instantly, no restart. */
export async function switchLanguage(setting: unknown): Promise<void> {
  await applyLanguage(await resolveLanguage(setting));
  report();
}

/** The language the startup-error screen needs before settings are loaded: read ui.json for `language` only. */
export async function initLanguageEarly(): Promise<void> {
  const saved = (await api.loadUiState().catch(() => null)) as { language?: unknown } | null;
  await initLanguage(saved?.language ?? null);
}
