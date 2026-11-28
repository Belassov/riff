/**
 * Audio settings (output device / mode, ReplayGain, transitions, shuffle flavour, auto-continue) as the UI sees them.
 * Source of truth is the backend (`api.getAudioSettings / setAudioSettings`, data/audio.json); this store is the ONE
 * mirror every UI surface reads and writes through — Settings → «Звук», the palette commands, the «не bit-perfect»
 * fix buttons — so nothing shows a stale copy. Slider drags are debounced.
 */
import { create } from 'zustand';
import { api } from '@/api';
import type { AudioSettings, OutputDevice } from '@/api/types';

interface AudioStore {
  /** null until loaded. */
  s: AudioSettings | null;
  devices: OutputDevice[] | null;
  load(): Promise<void>;
  /** Re-read the device list (it changes when a DAC is plugged in). */
  loadDevices(): Promise<void>;
  /** Merge + persist (debounced when `debounce`). */
  update(patch: Partial<AudioSettings>, debounce?: boolean): void;
}

let timer: ReturnType<typeof setTimeout> | undefined;
let pending = false;
let loading: Promise<void> | null = null;

export const useAudio = create<AudioStore>((set, get) => ({
  s: null,
  devices: null,
  load() {
    loading ??= (async () => {
      const s = await api.getAudioSettings();
      if (!pending) set({ s });
    })().catch((e) => { loading = null; console.warn('audio settings', e); });
    return loading;
  },
  async loadDevices() {
    try { set({ devices: await api.listOutputDevices() }); } catch (e) { console.warn('output devices', e); }
  },
  update(patch, debounce = false) {
    const cur = get().s; if (!cur) return;
    set({ s: { ...cur, ...patch } });
    clearTimeout(timer);
    pending = true;
    const go = () => { pending = false; const s = get().s; if (s) void api.setAudioSettings(s); };
    if (debounce) timer = setTimeout(go, 150); else go();
  },
}));

/** Load if needed, then return the settings (commands use this). */
export async function audioSettings(): Promise<AudioSettings | null> {
  const st = useAudio.getState();
  if (!st.s) await st.load();
  return useAudio.getState().s;
}

/** Load if needed, then merge + persist. */
export async function patchAudio(patch: Partial<AudioSettings>) {
  if (await audioSettings()) useAudio.getState().update(patch);
}
