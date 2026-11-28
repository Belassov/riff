/**
 * Duration readouts can show the remaining time («−1:23») instead of the track length. The choice is a persisted
 * UI setting (`timeRemaining`, data/ui.json) shared by every duration readout; toggled by clicking a readout, the
 * time menu, or the `view.timeRemaining` command.
 */
import { useSettings } from '@/store/settings';

const LEGACY_KEY = 'riff-time-remaining';

export const isRemaining = () => useSettings.getState().timeRemaining;
export function toggleRemaining() { useSettings.getState().set({ timeRemaining: !isRemaining() }); }
/** Subscribe to mode changes; returns unsubscribe. */
export const onTimeMode = (cb: () => void) => useSettings.subscribe((n, p) => { if (n.timeRemaining !== p.timeRemaining) cb(); });

/** One-time move of the old per-machine localStorage flag into the settings file. Call after settings loaded. */
export function migrateTimeMode() {
  try {
    const old = localStorage.getItem(LEGACY_KEY);
    if (old == null) return;
    localStorage.removeItem(LEGACY_KEY);
    if (old === '1' && !isRemaining()) useSettings.getState().set({ timeRemaining: true });
  } catch { /* storage unavailable */ }
}
