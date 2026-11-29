/**
 * Headphone correction (Settings → «Наушники», transport «HP» chip, `headphones.*` commands).
 * Source of truth is the backend (`api.getHeadphoneSettings / setHeadphoneSettings`, persisted in
 * data/audio.json); slider drags are debounced. A/B bypass is runtime-only (`setHeadphoneBypass`).
 */
import { create } from 'zustand';
import { api } from '@/api';
import type { HeadphoneProfile, HeadphoneSettings } from '@/api/types';
import { reportFailure } from '@/lib/fail';
import { settingsWriter } from '@/lib/settingsWriter';

interface HpStore {
  s: HeadphoneSettings | null;
  loadFailed: boolean;
  /** A/B: correction temporarily bypassed. */
  bypass: boolean;
  bypassUnknown: boolean;
  load(): Promise<void>;
  /** Merge + persist (debounced when `debounce`). Leaving A/B on is confusing → any edit clears it. */
  update(patch: Partial<HeadphoneSettings>, debounce?: boolean, onSaved?: () => void): void;
  setEnabled(on: boolean, onSaved?: () => void): void;
  selectProfile(p: HeadphoneProfile, enable?: boolean, onSaved?: () => void): void;
  setBypass(on: boolean, onSaved?: () => void): void;
}

let loading: Promise<void> | null = null;

export const useHeadphones = create<HpStore>((set, get) => {
  const writer = settingsWriter<HeadphoneSettings>({
    topic: 'headphones.failureTopics.settings', save: (s) => api.setHeadphoneSettings(s),
    read: () => api.getHeadphoneSettings(), publish: (s) => set({ s }),
  });
  // The runtime bypass flag has no read command. Restore the last acknowledged value on failure.
  let bypassAcknowledged = false;
  const bypassWriter = settingsWriter<boolean>({
    topic: 'headphones.failureTopics.bypass',
    async save(on, current) {
      try {
        await api.setHeadphoneBypass(on);
        bypassAcknowledged = true;
        if (current()) set({ bypassUnknown: false });
      } catch (e) {
        if (current()) set({ bypassUnknown: !bypassAcknowledged });
        throw e;
      }
    },
    publish: (bypass) => set({ bypass }),
  });
  return {
    s: null,
    loadFailed: false,
    bypass: false,
    bypassUnknown: false,
    load() {
      if (get().s) return Promise.resolve();
      loading ??= (async () => {
        set({ loadFailed: false });
        try {
          const s = await api.getHeadphoneSettings();
          writer.acknowledge(s);
          // The backend keeps the bypass flag across UI reloads: start clean.
          get().setBypass(false);
          set({ s });
        } catch (e) {
          set({ loadFailed: true });
          reportFailure('headphones.failureTopics.settings', e, get().load, 'load');
        }
      })().finally(() => { loading = null; });
      return loading;
    },
    update(patch, debounce = false, onSaved) {
      const cur = get().s; if (!cur) return;
      const s = { ...cur, ...patch };
      set({ s });
      if (get().bypass) get().setBypass(false);
      void writer.schedule(s, debounce ? 60 : 0, onSaved);
    },
    setEnabled(on, onSaved) { get().update({ enabled: on }, false, onSaved); },
    selectProfile(p, enable, onSaved) { get().update({ profile: p, ...(enable ? { enabled: true } : {}) }, false, onSaved); },
    setBypass(on, onSaved) {
      set({ bypass: on });
      void bypassWriter.schedule(on, 0, onSaved);
    },
  };
});

/** Correction audible right now (on, has a profile, not bypassed by A/B). */
export const hpActive = (st: { s: HeadphoneSettings | null; bypass: boolean }) => !!st.s?.enabled && !!st.s.profile && !st.bypass;

export function ensureHeadphonesLoaded() { if (!useHeadphones.getState().s) void useHeadphones.getState().load(); }

/** The bundled default (the user's DT 770 PRO 250 Ω). */
export const isBundledDefault = (p: HeadphoneProfile | null | undefined) => p?.id === 'bundled:dt770pro_oratory1990';
