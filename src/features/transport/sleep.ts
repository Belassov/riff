/**
 * Sleep timer: pause after N minutes with a gentle 20 s volume fade, then restore the volume (paused, so silent).
 * Touching the volume during the fade cancels the timer («I'm awake»).
 *
 * The timer itself runs in the backend (`src-tauri/src/sleep.rs`): the window usually sits hidden in the tray when it
 * matters, and a hidden page gets no rAF and throttled timers (AGENTS.md §3 «hidden window = no rendering»). This
 * module mirrors its state (`sleep:state`) for the chip / settings / menus and shows the toasts. The transport chip
 * renders its countdown through a ref (no React commits per second).
 */
import { create } from 'zustand';
import { api } from '@/api';
import type { SleepTimer } from '@/api/types';
import { t } from '@/i18n';
import { toast } from '@/store/ui';

export const SLEEP_PRESETS = [15, 30, 45, 60, 90];

/** `minutes` = the preset the running timer was started with (null once it was extended, or when off). */
interface SleepState { endsAt: number | null; minutes: number | null }
export const useSleep = create<SleepState>(() => ({ endsAt: null, minutes: null }));

const apply = (s: SleepTimer) => useSleep.setState({ endsAt: s.endsAt, minutes: s.minutes });

api.on('sleep:state', (s) => {
  apply(s);
  if (s.ended === 'stopped') toast(t('player.sleep.stopped'));
  else if (s.ended === 'cancelled') toast(t('player.sleep.cancelled'));
});
// a reloaded UI picks up a timer that is already running
void api.getSleepTimer().then(apply, () => {});

/** Cancel the timer; when a fade is in progress the volume goes back to where it was. */
export function cancelSleep(silent = false) {
  void api.sleepCancel().then(apply);
  if (!silent) toast(t('player.sleep.off'));
}

export function startSleep(minutes: number) {
  void api.sleepStart(minutes).then(apply);
  toast(t('player.sleep.started', { m: String(minutes) }));
}

/** Push the end of a running timer back by `minutes` (starts one when none runs). A fade in progress is undone. */
export function extendSleep(minutes: number) {
  if (useSleep.getState().endsAt == null) { startSleep(minutes); return; }
  void api.sleepExtend(minutes).then(apply);
  toast(t('player.sleep.extended', { m: String(minutes) }));
}

/** «12:34» left, or '' when off. */
export function sleepLeftText(now = Date.now()): string {
  const end = useSleep.getState().endsAt; if (end == null) return '';
  const s = Math.max(0, Math.ceil((end - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
