/**
 * Audio settings (output device / mode, ReplayGain, transitions, shuffle flavour, auto-continue) as the UI sees them.
 * Source of truth is the backend (`api.getAudioSettings / setAudioSettings`, data/audio.json); this store is the ONE
 * mirror every UI surface reads and writes through — Settings → «Звук», the palette commands, the «не bit-perfect»
 * fix buttons — so nothing shows a stale copy. Slider drags are debounced.
 */
import { create } from 'zustand';
import { api } from '@/api';
import type { AudioSettings, OutputDevice } from '@/api/types';
import { reportFailure } from '@/lib/fail';
import { settingsWriter } from '@/lib/settingsWriter';

interface AudioStore {
  /** null until loaded. */
  s: AudioSettings | null;
  loadFailed: boolean;
  devices: OutputDevice[] | null;
  deviceList: 'loading' | 'error' | 'ready';
  load(): Promise<void>;
  /** Re-read the device list (it changes when a DAC is plugged in). */
  loadDevices(): Promise<void>;
  /** Merge + persist (debounced when `debounce`). */
  update(patch: Partial<AudioSettings>, debounce?: boolean, onSaved?: () => void): Promise<void>;
}

let loading: Promise<void> | null = null;
let loadingDevices: Promise<void> | null = null;

export const useAudio = create<AudioStore>((set, get) => {
  const writer = settingsWriter<AudioSettings>({
    topic: 'settings.failureTopics.audio', save: (s) => api.setAudioSettings(s),
    read: () => api.getAudioSettings(), publish: (s) => set({ s }),
  });
  return {
    s: null,
    loadFailed: false,
    devices: null,
    deviceList: 'loading',
    load() {
      if (get().s) return Promise.resolve();
      loading ??= (async () => {
        set({ loadFailed: false });
        try {
          const s = await api.getAudioSettings();
          writer.acknowledge(s);
          set({ s });
        } catch (e) {
          set({ loadFailed: true });
          reportFailure('settings.failureTopics.audio', e, get().load, 'load');
        }
      })().finally(() => { loading = null; });
      return loading;
    },
    loadDevices() {
      loadingDevices ??= (async () => {
        set({ deviceList: 'loading' });
        try { set({ devices: await api.listOutputDevices(), deviceList: 'ready' }); }
        catch (e) {
          set({ deviceList: 'error' });
          reportFailure('settings.failureTopics.devices', e, get().loadDevices, 'load');
        }
      })().finally(() => { loadingDevices = null; });
      return loadingDevices;
    },
    update(patch, debounce = false, onSaved) {
      const cur = get().s; if (!cur) return Promise.resolve();
      const s = { ...cur, ...patch };
      set({ s });
      return writer.schedule(s, debounce ? 150 : 0, onSaved);
    },
  };
});

/** Load if needed, then return the settings (commands use this). */
export async function audioSettings(): Promise<AudioSettings | null> {
  const st = useAudio.getState();
  if (!st.s) await st.load();
  return useAudio.getState().s;
}

/** Load if needed, then merge + persist. */
export async function patchAudio(patch: Partial<AudioSettings>, onSaved?: () => void) {
  if (await audioSettings()) await useAudio.getState().update(patch, false, onSaved);
}

// Live WASAPI endpoint changes (DAC plugged/unplugged, default switched): refresh the cached list.
api.on('audio:devices', () => {
  if (useAudio.getState().devices !== null) void useAudio.getState().loadDevices();
});
