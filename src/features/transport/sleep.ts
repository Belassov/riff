/**
 * Sleep timer: pause after N minutes with a gentle 20 s volume fade, then restore the volume (paused, so silent).
 * Touching the volume during the fade cancels the timer («I'm awake»). State is tiny and feature-local;
 * the transport chip renders its countdown through a ref (no React commits per second).
 */
import { create } from 'zustand';
import { api } from '@/api';
import { t } from '@/i18n';
import { usePlayer } from '@/store/player';
import { toast } from '@/store/ui';

export const SLEEP_PRESETS = [15, 30, 45, 60, 90];
const FADE_S = 20;

/** `minutes` = the preset the running timer was started with (null once it was extended, or when off). */
interface SleepState { endsAt: number | null; minutes: number | null }
export const useSleep = create<SleepState>(() => ({ endsAt: null, minutes: null }));

let timer: ReturnType<typeof setInterval> | undefined;
let fade: { from: number; last: number } | null = null;

function stopTimer() {
  clearInterval(timer); timer = undefined;
  fade = null;
  useSleep.setState({ endsAt: null, minutes: null });
}

/** Cancel the timer; when a fade is in progress the volume goes back to where it was. */
export function cancelSleep(silent = false) {
  const f = fade;
  stopTimer();
  if (f) void api.setVolume(f.from);
  if (!silent) toast(t('player.sleep.off'));
}

function tick() {
  const end = useSleep.getState().endsAt; if (end == null) return;
  const left = (end - Date.now()) / 1000;
  const s = usePlayer.getState();
  if (left <= 0) {
    const from = fade?.from ?? s.volume;
    stopTimer();
    void api.pause().then(() => api.setVolume(from));
    toast(t('player.sleep.stopped'));
    return;
  }
  if (left <= FADE_S && s.status === 'playing') {
    if (!fade) fade = { from: s.volume, last: s.volume };
    else if (Math.abs(s.volume - fade.last) > 0.02) { // user moved the volume → awake
      fade = null; stopTimer(); toast(t('player.sleep.cancelled')); return;
    }
    // Equal-loudness-ish curve: square of the linear ramp.
    const k = left / FADE_S, v = Math.round(fade.from * k * k * 1000) / 1000;
    fade.last = v;
    void api.setVolume(v);
  }
}

export function startSleep(minutes: number) {
  if (fade) void api.setVolume(fade.from);
  stopTimer();
  useSleep.setState({ endsAt: Date.now() + minutes * 60_000, minutes });
  timer = setInterval(tick, 250);
  toast(t('player.sleep.started', { m: String(minutes) }));
}

/** Push the end of a running timer back by `minutes` (starts one when none runs). A fade in progress is undone. */
export function extendSleep(minutes: number) {
  const end = useSleep.getState().endsAt;
  if (end == null) { startSleep(minutes); return; }
  if (fade) { void api.setVolume(fade.from); fade = null; }
  useSleep.setState({ endsAt: end + minutes * 60_000, minutes: null });
  toast(t('player.sleep.extended', { m: String(minutes) }));
}

/** «12:34» left, or '' when off. */
export function sleepLeftText(now = Date.now()): string {
  const end = useSleep.getState().endsAt; if (end == null) return '';
  const s = Math.max(0, Math.ceil((end - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
