/**
 * Beat / onset detector behind the waveform pulse and `beat.ts`. Pure and cheap (a few flops per viz frame).
 *
 * Input: the engine's 60 Hz VizFrame. Its `onset` is a whitened SuperFlux onset strength computed in the engine at
 * ≈5.8 ms hops over the raw signal, aligned with what is heard (`crates/riff-engine/src/viz.rs`), max-held per frame —
 * so no transient between two frames is lost and the auto-gain of the display bands doesn't flatten the hits.
 * Without `onset` (browser mock, an older backend) the strength falls back to kick-weighted flux of the display bands
 * + RMS rise (the pre-0.2.1 detector).
 *
 * Beat = strength above an adaptive threshold (running mean + K × running mean-abs-deviation, ≈2 s memory, with a
 * floor), at least `refractory` s after the previous beat, and only after the strength fell back since the last one
 * (re-arm — one long rise is one beat). Each beat sets the envelope target to its strength (0.45..1 by how far above
 * the threshold it was); the envelope attacks in ≈10 ms and decays exponentially (≈220 ms). The `kick` is its short,
 * sharp twin for things that must snap like the spectrum bars: full strength on the beat's frame, then a spectrum-bar
 * fall (exponential τ 60 ms, never slower than gravity) — gone in ≈0.15 s.
 *
 * Tuned offline (`riff-play --viz-dump` of 13 tracks: nu-metal, metalcore, thrash, groove, IDM, electronic, hip-hop,
 * soft rock, OST, replayed through this class against percussive onsets of a full-rate HPSS analysis); the numbers
 * live in `PULSE_TUNING` below.
 */
import type { PlayerState, VizFrame } from '@/api/types';

export interface PulseTuning {
  /** Threshold = running mean + K × running deviation of the onset strength. */
  thresholdK: number;
  /** Absolute minimum onset strength for a beat (engine `onset` units: ≈0.5 steady, 2–8 on hits). */
  floor: number;
  /** Memory of the adaptive threshold (s). */
  adaptTau: number;
  /** Minimum time between beats (s). */
  refractory: number;
  /** Re-arm level between mean (0) and threshold (1): the strength must fall below it before the next beat. */
  rearm: number;
  /** Envelope attack / decay time constants (s). */
  attack: number;
  decay: number;
  /** Kick (the short, sharp twin of the envelope): instant attack, then it falls like a spectrum bar — exponential
   *  release (τ, s) but never slower than a gravity fall (full-scale units / s²). */
  kickRelease: number;
  kickGravity: number;
  /** Continuous RMS follower (s). */
  breatheTau: number;
  /** Fallback when frames carry no `onset`: kick region, weights, threshold K and floor in band-flux units. */
  legacy: { lowBands: number; lowWeight: number; rmsWeight: number; thresholdK: number; floor: number };
}

export const PULSE_TUNING: PulseTuning = {
  // engine onset (13 real tracks, see the header): hit precision 0.80, strong-hit recall 0.52, beat recall 0.54,
  // +9 ms after the hit — vs the old band-flux detector 0.78 / 0.41 / 0.40, +27 ms (+ up to 20 ms of output jitter)
  thresholdK: 2.5,
  floor: 1.0,
  adaptTau: 2,
  refractory: 0.2,
  rearm: 0.5,
  attack: 0.01,
  decay: 0.22,
  // a full kick is gone in ≈0.15 s (the envelope's tail lasts ≈0.6 s)
  kickRelease: 0.06,
  kickGravity: 25,
  breatheTau: 0.1,
  legacy: { lowBands: 10, lowWeight: 2, rmsWeight: 2, thresholdK: 3, floor: 0.06 },
};

const WARMUP = 0.4;

/** How a waveform bar near the playhead moves with its spectrum band (`barHeight`; Waveform.tsx draws it, its
 *  layout / glow / ripple knobs are `WAVE_PULSE` there). Like the spectrum next to the cover: a bar rises with its
 *  band level and dips when its band is quiet — both ways, so loud masters whose bars already fill the box still
 *  move — and every beat kicks it up for ≈0.15 s. */
export const WAVE_BAR = {
  /** Band level → contrast 0..1 (smoothstep): at or below `lo` = quiet, `hi` and above = full. The display bands
   *  are auto-gained: median ≈0.6, 5–95 % ≈0.3–0.86 on loud rock. */
  lo: 0.36,
  hi: 0.84,
  /** Rise at full band level / on a full kick, as a share of the bar's headroom. */
  up: 0.9,
  kick: 0.6,
  /** Share of its own height a bar whose band is quiet loses (× how present the music is, so silence = rest). */
  dip: 0.55,
  /** Headroom of a bar: min(room to the canvas edge, base × headGain + headPx) — small bars rise proportionally. */
  headGain: 0.9,
  headPx: 6,
  /** Mean band level (`BeatState.level`) that counts as "music fully present" for the dip. */
  fullLevel: 0.35,
};

const clamp01 = (t: number) => (t > 0 ? (t < 1 ? t : 1) : 0);

/** Band level 0..1 → contrast 0..1 (`WAVE_BAR.lo/hi`, smoothstep). Pure. */
export function bandContrast(lv: number, B = WAVE_BAR): number {
  const t = clamp01((lv - B.lo) / (B.hi - B.lo));
  return t * t * (3 - 2 * t);
}

/**
 * Height (px) of a waveform bar near the playhead. Pure.
 * `base` = its rest height, `room` = px it may grow to the canvas edge, `c` = its band's `bandContrast`,
 * `w` = weight (distance falloff × preset intensity; 0 = rest), `jit` = fixed per-bar factor (≈0.75..1.25),
 * `kick` = `BeatState.kick`, `level` = `BeatState.level`, `extra` = extra rise (ripple) in headroom shares.
 */
export function barHeight(base: number, room: number, c: number, w: number, jit: number, kick: number, level: number, extra = 0, B = WAVE_BAR): number {
  if (w <= 0) return base;
  const head = Math.max(0, Math.min(room, base * B.headGain + B.headPx));
  const up = w * (B.up * c * jit + B.kick * kick * (0.35 + 0.65 * c)) + extra;
  const dip = w * B.dip * clamp01(level / B.fullLevel) * (1 - c);
  return Math.max(2, base * (1 - Math.min(0.9, dip)) + head * Math.min(1, up));
}

export class PulseDetector {
  /** 0..1 beat envelope (fast attack, exponential decay). */
  env = 0;
  /** 0..1 beat kick: jumps to the beat's strength on the frame of the beat, gone in ≈0.15 s (spectrum-bar fall). */
  kick = 0;
  /** 0..1 smoothed loudness for the continuous "breathing". */
  breathe = 0;
  /** Seconds since the last detected beat. */
  sinceBeat = 1e9;
  /** Beats detected since construction (monotonic: consumers compare it to spot a new beat). */
  beats = 0;
  /** 0.45..1 strength of the last beat. */
  lastStrength = 0;
  private prev: Float32Array = new Float32Array(36);
  private prevRms = 0;
  private hasPrev = false;
  private mean = 0;
  private dev = 0;
  private armed = true;
  /** Mode of the current statistics (engine onset vs legacy band flux): switching resets them. */
  private engine: boolean | null = null;
  /** Seconds of signal seen since (re)warm — no beats during the first WARMUP s. */
  private warm = 0;
  private target = 0;
  private kickTarget = 0;
  private kickVel = 0;

  private t: PulseTuning;
  /** Use the shared instance (`beatState()` in beat.ts); a private detector only for tests / offline replays. */
  constructor(t: PulseTuning = PULSE_TUNING) { this.t = t; }

  /** Legacy onset strength of `f` against the previous frame (display-band flux + RMS rise). */
  private legacyOnset(f: VizFrame): number {
    const L = this.t.legacy, b = f.bands, n = Math.min(b.length, this.prev.length), lo = L.lowBands;
    let low = 0, high = 0;
    for (let i = 0; i < n; i++) {
      const d = b[i] - this.prev[i];
      if (d > 0) { if (i < lo) low += d; else high += d; }
      this.prev[i] = b[i];
    }
    const rms = 0.5 * (f.rmsL + f.rmsR);
    const rise = Math.max(0, rms - this.prevRms);
    this.prevRms = rms;
    const wasPrev = this.hasPrev; this.hasPrev = true;
    if (!wasPrev) return 0;
    return (L.lowWeight * low) / lo + high / Math.max(1, n - lo) + L.rmsWeight * rise;
  }

  /** A new viz frame; `dt` = seconds of audio since the previous one (1/60 normally). Returns true on a beat. */
  frame(f: VizFrame, dt: number): boolean {
    const t = this.t;
    dt = Math.max(0, Math.min(0.1, dt));
    const engine = typeof f.onset === 'number';
    if (engine !== this.engine) { this.engine = engine; this.mean = 0; this.dev = engine ? 0.3 : 0.05; this.warm = 0; }
    const o = engine ? f.onset! : this.legacyOnset(f);
    const k = engine ? t.thresholdK : t.legacy.thresholdK, floor = engine ? t.floor : t.legacy.floor;
    this.sinceBeat += dt;
    this.warm += dt;
    const thr = Math.max(floor, this.mean + k * this.dev);
    if (o < this.mean + t.rearm * (thr - this.mean)) this.armed = true;
    let beat = false;
    if (o > thr && this.armed && this.sinceBeat >= t.refractory && this.warm > WARMUP) {
      beat = true; this.beats++; this.sinceBeat = 0; this.armed = false;
      // Strength: how far above the threshold, mapped to 0.45..1.
      this.lastStrength = Math.min(1, 0.45 + (0.55 * (o - thr)) / (3 * this.dev + 1e-3));
      this.target = Math.max(this.target, this.lastStrength);
      this.kickTarget = Math.max(this.kickTarget, this.lastStrength);
    }
    const a = 1 - Math.exp(-dt / t.adaptTau);
    this.mean += (o - this.mean) * a;
    this.dev += (Math.abs(o - this.mean) - this.dev) * a;
    const rms = 0.5 * (f.rmsL + f.rmsR);
    this.breathe += (rms - this.breathe) * (1 - Math.exp(-dt / t.breatheTau));
    return beat;
  }

  /** Advance the envelope by `dt` seconds (call every animation frame; `live` = signal present). */
  step(dt: number, live: boolean) {
    const t = this.t;
    dt = Math.max(0, Math.min(0.1, dt));
    if (this.target > this.env) {
      this.env += (this.target - this.env) * (1 - Math.exp(-dt / t.attack));
      if (this.target - this.env < 0.02) { this.env = this.target; this.target = 0; }
    } else {
      this.target = 0;
      this.env *= Math.exp(-dt / t.decay);
    }
    // kick: the new beat is shown at full strength on this very frame, the fall starts on the next one
    if (this.kickTarget > this.kick) { this.kick = this.kickTarget; this.kickVel = 0; }
    else if (this.kick > 0) {
      this.kickVel += t.kickGravity * dt;
      this.kick = Math.max(0, this.kick - Math.max(this.kick * (1 - Math.exp(-dt / t.kickRelease)), this.kickVel * dt));
    }
    this.kickTarget = 0;
    if (!live) this.breathe *= Math.exp(-dt / 0.15);
    if (this.kick < 0.003) this.kick = 0;
    if (this.env < 0.003) this.env = 0;
    if (this.breathe < 0.003) this.breathe = 0;
  }

  /** A discontinuity in the audio (seek, a new track started by hand): keep the statistics, but ignore the
   *  first WARMUP s — the jump itself reads as a huge onset. */
  rewarm() { this.warm = 0; this.hasPrev = false; }

  reset() { this.env = 0; this.kick = 0; this.kickTarget = 0; this.kickVel = 0; this.breathe = 0; this.target = 0; this.hasPrev = false; this.mean = 0; this.dev = 0; this.engine = null; this.warm = 0; this.armed = true; }
}

/** A position jump bigger than this between two player states (beyond the time that passed) is a seek. */
export const SEEK_JUMP_S = 0.5;

type Jump = Pick<PlayerState, 'trackId' | 'status' | 'loading' | 'position' | 'positionAt'>;
/**
 * Did the audio jump between two player states — another track, or a seek? Then the next frames' onset jump is the
 * cut, not a beat (`PulseDetector.rewarm`). Pure; `beat.ts` runs it on every `player:state`.
 */
export function audioJumped(prev: Jump, next: Jump): boolean {
  if (next.trackId !== prev.trackId) return next.trackId != null;
  if (next.trackId == null) return false;
  const ran = prev.status === 'playing' && !prev.loading ? Math.max(0, (next.positionAt - prev.positionAt) / 1000) : 0;
  return Math.abs(next.position - (prev.position + ran)) > SEEK_JUMP_S;
}
