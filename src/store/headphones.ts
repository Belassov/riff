/**
 * Headphone correction (Settings → «Наушники», transport «HP» chip, `headphones.*` commands).
 * Source of truth is the backend (`api.getHeadphoneSettings / setHeadphoneSettings`, persisted in
 * data/audio.json); slider drags are debounced. A/B bypass is runtime-only (`setHeadphoneBypass`).
 */
import { create } from 'zustand';
import { api } from '@/api';
import type { HeadphoneProfile, HeadphoneSettings } from '@/api/types';

interface HpStore {
  s: HeadphoneSettings | null;
  /** A/B: correction temporarily bypassed. */
  bypass: boolean;
  load(): Promise<void>;
  /** Merge + persist (debounced when `debounce`). Leaving A/B on is confusing → any edit clears it. */
  update(patch: Partial<HeadphoneSettings>, debounce?: boolean): void;
  setEnabled(on: boolean): void;
  selectProfile(p: HeadphoneProfile, enable?: boolean): void;
  setBypass(on: boolean): void;
}

let timer: ReturnType<typeof setTimeout> | undefined;
let pending = false;
let loading: Promise<void> | null = null;

export const useHeadphones = create<HpStore>((set, get) => {
  const write = (debounce: boolean) => {
    clearTimeout(timer);
    pending = true;
    const go = () => { pending = false; const s = get().s; if (s) void api.setHeadphoneSettings(s); };
    if (debounce) timer = setTimeout(go, 60); else go();
  };
  return {
    s: null,
    bypass: false,
    load() {
      loading ??= (async () => {
        const s = await api.getHeadphoneSettings();
        if (!pending) set({ s });
        // The backend keeps the bypass flag across UI reloads: start clean.
        void api.setHeadphoneBypass(false);
      })();
      return loading;
    },
    update(patch, debounce = false) {
      const cur = get().s; if (!cur) return;
      set({ s: { ...cur, ...patch } });
      if (get().bypass) get().setBypass(false);
      write(debounce);
    },
    setEnabled(on) { get().update({ enabled: on }); },
    selectProfile(p, enable) { get().update({ profile: p, ...(enable ? { enabled: true } : {}) }); },
    setBypass(on) {
      if (get().bypass === on) return;
      set({ bypass: on });
      void api.setHeadphoneBypass(on);
    },
  };
});

/** Correction audible right now (on, has a profile, not bypassed by A/B). */
export const hpActive = (st: { s: HeadphoneSettings | null; bypass: boolean }) => !!st.s?.enabled && !!st.s.profile && !st.bypass;

export function ensureHeadphonesLoaded() { if (!useHeadphones.getState().s) void useHeadphones.getState().load(); }

/** The bundled default (the user's DT 770 PRO 250 Ω). */
export const isBundledDefault = (p: HeadphoneProfile | null | undefined) => p?.id === 'bundled:dt770pro_oratory1990';
