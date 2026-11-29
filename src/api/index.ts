/**
 * `api` = the active backend. Import this everywhere: `import { api } from '@/api'`.
 *
 *   inside Tauri                       → the real backend (tauri.ts)
 *   plain browser, `npm run dev`/tests → the mock (mock.ts), loaded as a separate chunk
 *   production build                   → no mock at all: the condition below is a build-time `false`
 *                                        (`import.meta.env.*` are replaced by Vite), so the dynamic import is
 *                                        dropped and the demo library never ships in the app.
 *                                        Demo build with the mock: `VITE_RIFF_MOCK=1 npx vite build`.
 */
import { invoke } from '@tauri-apps/api/core';
import { createTauriBackend } from './tauri';
import { t } from '@/i18n';
import type { Backend } from './types';

export const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/** A production bundle opened outside the app: every call fails with a clear message (main.tsx shows it). */
function createNoBackend(): Backend {
  const fail = () => Promise.reject(new Error(t('app.error.noBackend')));
  return new Proxy({ kind: 'mock' } as Backend, {
    get: (t, k) => (k in t ? t[k as keyof Backend] : k === 'on' ? () => () => {} : k === 'coverUrl' ? () => '' : fail),
  });
}

export const api: Backend = isTauri ? createTauriBackend()
  : import.meta.env.DEV || import.meta.env.VITE_RIFF_MOCK === '1' ? (await import('./mock')).createMockBackend()
  : createNoBackend();

/** Sync the persisted backend switch even at an off boot, without loading Spotify's adapter. */
export function setSpotifyEnabled(on: boolean): Promise<void> {
  return isTauri ? invoke('spotify_set_enabled', { on }) : Promise.resolve();
}

export * from './types';
