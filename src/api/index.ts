/** `api` = the active backend. Import this everywhere: `import { api } from '@/api'`. */
import { createMockBackend } from './mock';
import { createTauriBackend } from './tauri';
import type { Backend } from './types';

export const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
export const api: Backend = isTauri ? createTauriBackend() : createMockBackend();
export * from './types';
