/**
 * Volume steps (↑ / ↓ in fullscreen, Ctrl+↑ / ↓, the wheel over the transport / mini / fullscreen, the slider's
 * keys). The store's `volume` only changes when `player:state` comes back, and the engine sends volume states at
 * most every 100 ms — a step computed from the store would start from the same old value as the one before it and
 * the steps would collapse (4 × ↑ from 50 % gave 60 %). So every UI write goes through here and remembers the value
 * it asked for; the next step starts from that until the engine's state has caught up with it (or `HOLD_MS`
 * passed: something else — the sleep-timer fade, another window — moved the volume meanwhile).
 *
 * Mute is left as it is (like the transport slider: it changes the level, the speaker icon stays crossed out);
 * readouts say «muted» next to the number (`volumeText`).
 */
import { api } from '@/api';
import { t } from '@/i18n';
import { usePlayer } from '@/store/player';

/** How long a written value outranks the store without the engine confirming it. */
export const HOLD_MS = 400;

const clampVol = (v: number) => Math.max(0, Math.min(1, Math.round(v * 100) / 100));

let pending: { v: number; at: number } | null = null;
// the engine has caught up → the store is the truth again (a later change from elsewhere must not be overruled)
usePlayer.subscribe((s) => { if (pending && Math.abs(s.volume - pending.v) < 0.001) pending = null; });

/** The volume the next step starts from: what the UI asked for last, until the engine has confirmed it. */
export function targetVolume(now = performance.now()): number {
  const v = usePlayer.getState().volume;
  if (pending && (Math.abs(v - pending.v) < 0.001 || now - pending.at > HOLD_MS)) pending = null;
  return pending ? pending.v : v;
}

/** Set the volume (0..1, rounded to 1 %); returns the value sent. */
export function setVolumeTo(v: number, now = performance.now()): number {
  const to = clampVol(v);
  pending = { v: to, at: now };
  void api.setVolume(to);
  return to;
}

/** One step from the pending / confirmed volume; returns the new value. */
export const volumeBy = (delta: number): number => setVolumeTo(targetVolume() + delta);

/** «Volume 55%» / «Volume 55% · muted» for the short readouts. */
export function volumeText(v: number): string {
  const pct = t('common.unit.percent', { v: String(Math.round(v * 100)) });
  return usePlayer.getState().muted ? t('player.volume.labelMuted', { v: pct }) : t('player.volume.label', { v: pct });
}

// ---------------------------------------------------------------- wheel
/** Wheel units per step for precision touchpads / free-spinning wheels (a mouse notch is ≈100). */
const WHEEL_UNIT = 100;
/** Smaller deltas than this are touchpad / hi-res wheel slices and are added up. */
const NOTCH_MIN = 50;
/** An accumulated remainder older than this is dropped (a new gesture starts from zero). */
const WHEEL_IDLE_MS = 400;

export interface WheelAcc { acc: number; at: number }
export const wheelAcc = (): WheelAcc => ({ acc: 0, at: 0 });

/**
 * Signed volume steps for one wheel event (+ = louder, i.e. wheel up). A mouse notch is one step (a large delta
 * a few); small deltas are added up and give one step per `WHEEL_UNIT`, so a touchpad swipe does not fire a step
 * per event. Line / page wheel modes: one step per event.
 */
export function wheelSteps(w: WheelAcc, e: Pick<WheelEvent, 'deltaY' | 'deltaMode'>, now = performance.now()): number {
  const d = e.deltaY;
  if (!d) return 0;
  if (e.deltaMode !== 0 || Math.abs(d) >= NOTCH_MIN) {
    w.acc = 0; w.at = now;
    const n = e.deltaMode !== 0 ? 1 : Math.max(1, Math.round(Math.abs(d) / WHEEL_UNIT));
    return d < 0 ? n : -n;
  }
  if (now - w.at > WHEEL_IDLE_MS || Math.sign(w.acc) !== Math.sign(d)) w.acc = 0;
  w.at = now;
  w.acc += d;
  const n = Math.trunc(w.acc / WHEEL_UNIT);
  w.acc -= n * WHEEL_UNIT;
  return n === 0 ? 0 : -n;
}

const shared = wheelAcc();
/** Apply a wheel event to the volume (shared accumulator: one wheel at a time). Shift+wheel uses a fine ±1% step.
 *  Returns the new value, or null when the event was too small to make a step yet. */
export function wheelVolume(e: WheelEvent, step = 0.05): number | null {
  const n = wheelSteps(shared, e);
  const s = e.shiftKey ? 0.01 : step;
  return n ? volumeBy(n * s) : null;
}
