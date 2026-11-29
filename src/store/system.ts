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
import { reportFailure } from '@/lib/fail';
import { settingsWriter } from '@/lib/settingsWriter';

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
  loadFailed: boolean;
  load(): Promise<void>;
  /** Optimistic update; persisted + applied by the backend (calls are serialized, the latest wins). */
  update(patch: Partial<SystemSettings>, onSaved?: () => void): void;
}

let loading: Promise<void> | null = null;
let listening = false;
let statusRevision = 0;

export const useSystem = create<SystemStore>((set, get) => {
  const writer = settingsWriter<SystemSettings>({
    topic: 'settings.failureTopics.system',
    async save(s, current) {
      const status = await api.setSystemSettings(s);
      if (current()) set({ status });
    },
    async read(current) {
      const [settings, status] = await Promise.allSettled([api.getSystemSettings(), api.getSystemStatus()]);
      if (status.status === 'fulfilled' && current()) set({ status: status.value });
      if (status.status === 'rejected') console.warn('system status', status.reason);
      if (settings.status === 'rejected') throw settings.reason;
      return settings.value;
    },
    publish: (s) => set({ s }),
  });
  return {
    s: null,
    status: null,
    loadFailed: false,
    load() {
      if (get().s) return Promise.resolve();
      loading ??= (async () => {
        set({ loadFailed: false });
        try {
          if (!listening) {
            api.on('system:status', (status) => {
              statusRevision++;
              if (!writer.busy) set({ status });
            });
            listening = true;
          }
          const before = statusRevision;
          const [s, status] = await Promise.all([api.getSystemSettings(), api.getSystemStatus()]);
          writer.acknowledge(s);
          set(before === statusRevision ? { s, status } : { s });
        } catch (e) {
          set({ loadFailed: true });
          reportFailure('settings.failureTopics.system', e, get().load, 'load');
        }
      })().finally(() => { loading = null; });
      return loading;
    },
    update(patch, onSaved) {
      const cur = get().s; if (!cur) return;
      const s = { ...cur, ...patch };
      set({ s });
      void writer.schedule(s, 0, onSaved);
    },
  };
});

/** Load if needed, then return the settings (commands use this). */
export async function systemSettings(): Promise<SystemSettings | null> {
  const st = useSystem.getState();
  if (!st.s) await st.load();
  return useSystem.getState().s;
}
