/**
 * Shared music-reactive state: ONE beat detector + smoothed band levels fed by EVERY `player:viz` frame (queued
 * between animation frames, so a frame that arrives in a burst with the next one is never skipped). Consumers —
 * the waveform pulse, the fullscreen «Сейчас играет» backdrop — call `beatState(now)` from their rAF tick.
 *
 * - Works whenever the viz stream is on: the caller keeps it on with `useVizStream(true)` (features/nowplaying/
 *   vizStream.ts); it does NOT depend on the «Пульсация дорожки» setting.
 * - Idempotent within a frame: several consumers calling it with the same `now` advance it once.
 * - Returns one shared object, mutated in place (no allocation per frame): read it right away, don't keep it.
 *
 * Timing: the engine analyzes what is being heard (the device queue is accounted for, see viz.rs «Timing»), each
 * frame carries the strongest onset since the previous one, and a beat lands ≈10 ms after the hit + IPC + one frame.
 */
import { api } from '@/api';
import type { VizFrame } from '@/api/types';
import { usePlayer } from '@/store/player';
import { createLevels, stepLevels } from '@/features/nowplaying/vizMath';
import { audioJumped, PulseDetector } from './wavePulse';

export interface BeatState {
  /** 0..1 beat envelope: jumps to the beat's strength (≈10 ms attack), decays in ≈220 ms. */
  env: number;
  /** 0..1 smoothed loudness (RMS, ≈100 ms) — the continuous "breathing". */
  breathe: number;
  /** 0..1 smoothed levels of the (auto-gained) display bands: bass ≤ 150 Hz, mid 150 Hz – 2.2 kHz, high above. */
  bass: number;
  mid: number;
  high: number;
  /** The 36 display bands, smoothed (fast attack, ≈120 ms release), 0..1 — for slow per-element variation. */
  spectrum: Float32Array;
  /** The 36 display bands with the right-panel spectrum's ballistics (vizMath.ts: ≈8 ms attack, quick gravity
   *  release), 0..1, stepped per animation frame — for elements that must move as crisply as the spectrum bars. */
  levels: Float32Array;
  /** Mean of `levels` (0 = silence / paused: the bars have fallen). */
  level: number;
  /** 0..1 beat kick: full strength on the beat's frame, gone in ≈0.15 s (`env` is the long swell). */
  kick: number;
  /** Beats detected so far (monotonic): a consumer that remembers it sees a new beat when it changes. */
  beats: number;
  /** Seconds since the last beat, and that beat's strength (0.45..1). */
  sinceBeat: number;
  strength: number;
  /** Signal present: playing and viz frames arriving. */
  live: boolean;
}

const BANDS = 36;
const fast = createLevels(BANDS);
const state: BeatState = {
  env: 0, breathe: 0, bass: 0, mid: 0, high: 0, spectrum: new Float32Array(BANDS), levels: fast.lv, level: 0, kick: 0,
  beats: 0, sinceBeat: 1e9, strength: 0, live: false,
};
const detector = new PulseDetector();
/** Target of the fast levels: the newest frame's bands, the per-band max over a batch that arrived together (a
 *  transient in a bunched frame is not lost); kept between batches like the spectrum's `vizRef.frame`. */
const raw = new Float32Array(BANDS);
let rawLive = false;
const rawTarget = (i: number) => (rawLive ? raw[i] : 0);
const queue: VizFrame[] = [];
const QUEUE_MAX = 30; // ½ s of frames: more means nobody is consuming
let lastArrival = 0, lastNow = 0;
/** Arrival time of the previous frame fed to the detector (detects real gaps vs. IPC bunching). */
let lastFed = 0;
/** A seek / another track since the last frame: the viz stream flows on through it, but the cut in the signal
 *  reads as a huge onset — re-warm before the next frame (a stream gap > 0.5 s does it as well). */
let jumped = false;
usePlayer.subscribe((n, p) => { if (audioJumped(p, n)) jumped = true; });

api.on('player:viz', (f) => {
  if (queue.length >= QUEUE_MAX) queue.shift();
  queue.push(f);
  lastArrival = performance.now();
});

const ATTACK = 0.03, RELEASE = 0.12;
const smooth = (v: number, to: number, dt: number) => v + (to - v) * (1 - Math.exp(-dt / (to > v ? ATTACK : RELEASE)));

function feed(f: VizFrame, arrivedGap: number) {
  // Frames are 1/60 s of audio apart; arrival gaps are IPC jitter unless the stream really paused.
  const dt = arrivedGap > 0.05 ? Math.min(0.1, arrivedGap) : 1 / 60;
  if (arrivedGap > 0.5 || jumped) { detector.rewarm(); jumped = false; }
  detector.frame(f, dt);
  const b = f.bands, s = state.spectrum, n = Math.min(b.length, s.length);
  let lo = 0, mi = 0, hi = 0;
  for (let i = 0; i < n; i++) {
    s[i] = smooth(s[i], b[i], dt);
    if (i < 10) lo += b[i]; else if (i < 25) mi += b[i]; else hi += b[i];
  }
  state.bass = smooth(state.bass, lo / 10, dt);
  state.mid = smooth(state.mid, mi / 15, dt);
  state.high = smooth(state.high, hi / Math.max(1, n - 25), dt);
}

/** The shared beat state at animation time `now` (a rAF timestamp / `performance.now()`). */
export function beatState(now: number): BeatState {
  if (now === lastNow) return state;
  const dt = lastNow ? Math.max(0, Math.min(0.1, (now - lastNow) / 1000)) : 1 / 60;
  const idle = lastNow ? now - lastNow > 250 : true;
  lastNow = now;
  if (idle && queue.length > 1) queue.splice(0, queue.length - 1); // nobody looked for a while: stale beats
  // Each queued frame gets the arrival gap of the whole batch spread over it (bunched frames → 1/60 each).
  const k = queue.length;
  if (k) {
    const gap = lastFed ? (lastArrival - lastFed) / 1000 / k : 1 / 60;
    raw.fill(0);
    for (const f of queue) {
      feed(f, gap);
      const b = f.bands, n = Math.min(b.length, BANDS);
      for (let i = 0; i < n; i++) if (b[i] > raw[i]) raw[i] = b[i];
    }
    queue.length = 0;
    lastFed = lastArrival;
  }
  const live = usePlayer.getState().status === 'playing' && performance.now() - lastArrival < 250;
  detector.step(dt, live);
  rawLive = live;
  stepLevels(fast, rawTarget, now / 1000, dt);
  let sum = 0;
  for (let i = 0; i < BANDS; i++) sum += fast.lv[i];
  state.level = sum / BANDS;
  state.kick = detector.kick;
  if (!live) {
    const s = state.spectrum;
    for (let i = 0; i < s.length; i++) s[i] = smooth(s[i], 0, dt);
    state.bass = smooth(state.bass, 0, dt); state.mid = smooth(state.mid, 0, dt); state.high = smooth(state.high, 0, dt);
  }
  state.env = detector.env;
  state.breathe = detector.breathe;
  state.beats = detector.beats;
  state.sinceBeat = detector.sinceBeat;
  state.strength = detector.lastStrength;
  state.live = live;
  return state;
}

// Dev console / E2E (test mode): `riffBeat.state`, `riffBeat.detector`.
if (typeof window !== 'undefined' && (import.meta.env.DEV || (window as unknown as { __RIFF_TEST_MODE__?: boolean }).__RIFF_TEST_MODE__)) {
  (window as unknown as { riffBeat: unknown }).riffBeat = { detector, state, beatState };
}
