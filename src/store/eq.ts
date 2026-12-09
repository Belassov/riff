/**
 * Equalizer state shared by the compact EQ (right panel) and the big EQ modal.
 * Source of truth is the backend (`api.getEq/setEq`); this store mirrors it and debounces writes (~30 ms)
 * so dragging a slider doesn't flood the backend. Manual band/preamp edits switch the preset to 'custom'.
 */
import { create } from 'zustand';
import { api } from '@/api';
import { t } from '@/i18n';
import type { EqState } from '@/api/types';
import { EQ_MAX, EQ_MIN, EQ_PRESETS, EQ_STEP } from '@/lib/eq';
import { reportFailure } from '@/lib/fail';
import { settingsWriter } from '@/lib/settingsWriter';
import { useSettings } from '@/store/settings';

export const CUSTOM_PRESET = 'custom';
/** Display name for a preset id ('custom' → «Свой»). */
export const presetLabel = (p: string) => (p === CUSTOM_PRESET ? t('eq.custom') : p);
/** Snap to the 0.5 dB grid and clamp to ±12. */
export const snapDb = (v: number) => Math.max(EQ_MIN, Math.min(EQ_MAX, Math.round(v / EQ_STEP) * EQ_STEP)) || 0;

/** All preset names: built-in first, then user-saved custom presets. */
export function allEqPresetNames(): string[] {
  return [...Object.keys(EQ_PRESETS), ...Object.keys(useSettings.getState().customEqPresets)];
}
/** Look up a built-in or user-saved custom EQ preset. */
export function resolveEqPreset(name: string): { bands: number[]; preamp?: number } | null {
  const b = EQ_PRESETS[name];
  if (b) return { bands: b };
  const c = useSettings.getState().customEqPresets[name];
  if (c && Array.isArray(c.bands) && c.bands.length === 10) return { bands: c.bands, preamp: c.preamp };
  return null;
}
export function isBuiltInPreset(name: string): boolean { return Object.hasOwn(EQ_PRESETS, name); }

interface EqStore {
  eq: EqState;
  loaded: boolean;
  revision(): number;
  load(): Promise<void>;
  /** Merge + write to backend (debounced). Does not touch `preset` unless given. */
  set(patch: Partial<EqState>): void;
  /** Manual band edit → preset 'custom'. */
  setBand(index: number, db: number): void;
  /** Manual preamp edit → preset 'custom'. */
  setPreamp(db: number): void;
  applyPreset(name: string): void;
  saveCustomPreset(name: string): void;
  deleteCustomPreset(name: string): void;
  applyPlaylistPreset(name: string, current: () => boolean, onSaved: () => void): Promise<void>;
  toggle(): void;
  /** Flat bands, 0 dB preamp. */
  reset(): void;
}

const WRITE_DELAY = 30;
let loading: Promise<void> | null = null;

export const useEq = create<EqStore>((set, get) => {
  const writer = settingsWriter<EqState>({
    topic: 'eq.title', save: (eq) => api.setEq(eq),
    read: () => api.getEq(), publish: (eq) => set({ eq }),
  });
  const patch = (p: Partial<EqState>) => {
    const eq = { ...get().eq, ...p };
    set({ eq });
    void writer.schedule(eq, WRITE_DELAY);
  };
  return {
    eq: { enabled: true, preamp: 0, bands: [...EQ_PRESETS.Flat], preset: 'Flat' },
    loaded: false,
    revision: () => writer.revision,
    load() {
      if (get().loaded) return Promise.resolve();
      loading ??= (async () => {
        const revision = writer.revision;
        const busy = writer.busy;
        try {
          const eq = await api.getEq();
          if (!busy && revision === writer.revision) {
            writer.acknowledge(eq);
            set({ eq, loaded: true });
          } else set({ loaded: true });
        } catch (e) { reportFailure('eq.title', e, get().load, 'load'); }
      })().finally(() => { loading = null; });
      return loading;
    },
    set: patch,
    setBand(i, db) {
      const v = snapDb(db); const cur = get().eq;
      if (cur.bands[i] === v) return;
      const bands = [...cur.bands]; bands[i] = v;
      patch({ bands, preset: CUSTOM_PRESET });
    },
    setPreamp(db) { const v = snapDb(db); if (v !== get().eq.preamp) patch({ preamp: v, preset: CUSTOM_PRESET }); },
    applyPreset(name) {
      const p = resolveEqPreset(name);
      if (p) patch({ bands: [...p.bands], ...(p.preamp !== undefined ? { preamp: p.preamp } : {}), preset: name });
    },
    saveCustomPreset(name) {
      const clean = name.trim();
      if (!clean || clean === CUSTOM_PRESET || isBuiltInPreset(clean)) return;
      const { bands, preamp } = get().eq;
      const cur = useSettings.getState().customEqPresets;
      useSettings.getState().set({ customEqPresets: { ...cur, [clean]: { bands: [...bands], preamp } } });
      patch({ preset: clean });
    },
    deleteCustomPreset(name) {
      const cur = useSettings.getState().customEqPresets;
      if (!Object.hasOwn(cur, name)) return;
      const next = { ...cur };
      delete next[name];
      useSettings.getState().set({ customEqPresets: next });
      if (get().eq.preset === name) patch({ preset: CUSTOM_PRESET });
    },
    async applyPlaylistPreset(name, current, onSaved) {
      const revision = writer.revision;
      await get().load();
      const p = resolveEqPreset(name);
      const state = get();
      if (!current() || revision !== writer.revision || !state.loaded || !p || state.eq.preset === name) return;
      const eq = { ...state.eq, bands: [...p.bands], ...(p.preamp !== undefined ? { preamp: p.preamp } : {}), preset: name };
      set({ eq });
      await writer.schedule(eq, 0, onSaved);
    },
    toggle() { patch({ enabled: !get().eq.enabled }); },
    reset() { patch({ bands: [...EQ_PRESETS.Flat], preamp: 0, preset: 'Flat' }); },
  };
});

/** Load once (idempotent helper for components that need EQ state). */
export function ensureEqLoaded() { const s = useEq.getState(); if (!s.loaded) void s.load(); }
