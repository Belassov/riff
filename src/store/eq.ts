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

export const CUSTOM_PRESET = 'custom';
/** Display name for a preset id ('custom' → «Свой»). */
export const presetLabel = (p: string) => (p === CUSTOM_PRESET ? t('eq.custom') : p);
/** Snap to the 0.5 dB grid and clamp to ±12. */
export const snapDb = (v: number) => Math.max(EQ_MIN, Math.min(EQ_MAX, Math.round(v / EQ_STEP) * EQ_STEP)) || 0;

interface EqStore {
  eq: EqState;
  loaded: boolean;
  load(): Promise<void>;
  /** Merge + write to backend (debounced). Does not touch `preset` unless given. */
  set(patch: Partial<EqState>): void;
  /** Manual band edit → preset 'custom'. */
  setBand(index: number, db: number): void;
  /** Manual preamp edit → preset 'custom'. */
  setPreamp(db: number): void;
  applyPreset(name: string): void;
  toggle(): void;
  /** Flat bands, 0 dB preamp. */
  reset(): void;
}

const WRITE_DELAY = 30;
let timer: ReturnType<typeof setTimeout> | undefined;
let pending = false;

export const useEq = create<EqStore>((set, get) => {
  const write = () => {
    pending = true;
    clearTimeout(timer);
    timer = setTimeout(() => { pending = false; void api.setEq(get().eq); }, WRITE_DELAY);
  };
  const patch = (p: Partial<EqState>) => { set({ eq: { ...get().eq, ...p } }); write(); };
  return {
    eq: { enabled: true, preamp: 0, bands: [...EQ_PRESETS.Flat], preset: 'Flat' },
    loaded: false,
    async load() {
      const eq = await api.getEq();
      if (!pending) set({ eq, loaded: true }); else set({ loaded: true });
    },
    set: patch,
    setBand(i, db) {
      const v = snapDb(db); const cur = get().eq;
      if (cur.bands[i] === v) return;
      const bands = [...cur.bands]; bands[i] = v;
      patch({ bands, preset: CUSTOM_PRESET });
    },
    setPreamp(db) { const v = snapDb(db); if (v !== get().eq.preamp) patch({ preamp: v, preset: CUSTOM_PRESET }); },
    applyPreset(name) { const b = EQ_PRESETS[name]; if (b) patch({ bands: [...b], preset: name }); },
    toggle() { patch({ enabled: !get().eq.enabled }); },
    reset() { patch({ bands: [...EQ_PRESETS.Flat], preamp: 0, preset: 'Flat' }); },
  };
});

/** Load once (idempotent helper for components that need EQ state). */
export function ensureEqLoaded() { const s = useEq.getState(); if (!s.loaded) void s.load(); }
