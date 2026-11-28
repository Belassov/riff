/**
 * Windows integration settings («Система» tab). Unlike the UI settings (store/settings.ts) these are
 * owned by the backend (data/system.json — they act before the UI loads), so this store is a thin
 * mirror: load once, update optimistically, the backend answers with the resulting status
 * (hotkey conflicts, Discord state …) and pushes later changes via `system:status`.
 */
import { create } from 'zustand';
import { api } from '@/api';
import type { GlobalAction, SystemSettings, SystemStatus } from '@/api/types';
import type { Key } from '@/i18n';

/** Global actions in display order + their default combos (mirror of riff-core `SystemSettings::default`). */
export const GLOBAL_ACTIONS: Array<{ id: GlobalAction; titleKey: Key; def: string }> = [
  { id: 'playPause', titleKey: 'settings.globalActions.playPause', def: 'Ctrl+Alt+P' },
  { id: 'next', titleKey: 'settings.globalActions.next', def: 'Ctrl+Alt+ArrowRight' },
  { id: 'prev', titleKey: 'settings.globalActions.prev', def: 'Ctrl+Alt+ArrowLeft' },
  { id: 'volUp', titleKey: 'settings.globalActions.volUp', def: 'Ctrl+Alt+ArrowUp' },
  { id: 'volDown', titleKey: 'settings.globalActions.volDown', def: 'Ctrl+Alt+ArrowDown' },
  { id: 'toggleWindow', titleKey: 'settings.globalActions.toggleWindow', def: 'Ctrl+Alt+R' },
  { id: 'love', titleKey: 'settings.globalActions.love', def: '' },
];

interface SystemStore {
  /** null until loaded. */
  s: SystemSettings | null;
  status: SystemStatus | null;
  load(): Promise<void>;
  /** Optimistic update; persisted + applied by the backend (calls are serialized, the latest wins). */
  update(patch: Partial<SystemSettings>): void;
}

let loading: Promise<void> | null = null;
let chain: Promise<unknown> = Promise.resolve();
let seq = 0;

export const useSystem = create<SystemStore>((set, get) => ({
  s: null,
  status: null,
  load() {
    loading ??= (async () => {
      api.on('system:status', (status) => set({ status }));
      const [s, status] = await Promise.all([api.getSystemSettings(), api.getSystemStatus()]);
      set({ s, status });
    })().catch((e) => { loading = null; console.warn('system settings', e); });
    return loading;
  },
  update(patch) {
    const cur = get().s;
    if (!cur) return;
    const next = { ...cur, ...patch };
    set({ s: next });
    const mine = ++seq;
    chain = chain.then(async () => {
      if (mine !== seq) return; // a newer update is queued → send only that one
      try { const status = await api.setSystemSettings(next); if (mine === seq) set({ status }); }
      catch (e) { console.warn('setSystemSettings', e); }
    });
  },
}));

/** Load if needed, then return the settings (commands use this). */
export async function systemSettings(): Promise<SystemSettings | null> {
  const st = useSystem.getState();
  if (!st.s) await st.load();
  return useSystem.getState().s;
}
