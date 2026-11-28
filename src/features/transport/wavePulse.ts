/**
 * Beat / onset detector for the waveform seekbar pulse. Pure and cheap (≈40 flops per viz frame).
 *
 * Input: the engine's 60 Hz VizFrame (36 auto-gained log bands 0..1, RMS L/R 0..1).
 * Onset strength = weighted positive spectral flux (kick region weighted up) + positive RMS rise.
 * Adaptive threshold = running mean + K × running mean-abs-deviation of that strength (≈1.5 s memory),
 * with a floor and a refractory period. Each beat sets the pulse envelope to its strength (attack ≈10 ms),
 * which then decays exponentially (≈220 ms). `breathe` is a smoothed RMS for the continuous component.
 *
 * Tuning numbers live in `WAVE_PULSE` at the top of Waveform.tsx (passed in as `PulseTuning`).
 */
import type { VizFrame } from '@/api/types';

export interface PulseTuning {
  /** Bands [0, lowBands) count as the kick region (36 bands from 31 Hz: 10 → up to ≈150 Hz). */
  lowBands: number;
  /** Weight of kick-region flux vs. the rest of the spectrum. */
  lowWeight: number;
  /** Weight of the positive RMS rise in the onset strength. */
  rmsWeight: number;
  /** Threshold = mean + k × deviation. */
  thresholdK: number;
  /** Absolute minimum onset strength for a beat. */
  floor: number;
  /** Memory of the adaptive threshold (s). */
  adaptTau: number;
  /** Minimum time between beats (s). */
  refractory: number;
  /** Envelope attack / decay time constants (s). */
  attack: number;
  decay: number;
  /** Continuous RMS follower (s). */
  breatheTau: number;
}

const WARMUP = 0.4;

export class PulseDetector {
  /** 0..1 beat envelope (fast attack, exponential decay). */
  env = 0;
  /** 0..1 smoothed loudness for the continuous "breathing". */
  breathe = 0;
  /** Seconds since the last detected beat (for debugging / tests). */
  sinceBeat = 1e9;
  beats = 0;
  private prev: Float32Array = new Float32Array(36);
  private prevRms = 0;
  private mean = 0;
  private dev = 0.05;
  /** Seconds of signal seen since reset — no beats during the first WARMUP s (threshold still adapting). */
  private warm = 0;
  private target = 0;
  private hasPrev = false;

  private t: PulseTuning;
  constructor(t: PulseTuning) { this.t = t; }

  /** Onset strength of `f` against the previous frame (also stores `f` as the new previous). */
  private onset(f: VizFrame): number {
    const b = f.bands, n = Math.min(b.length, this.prev.length), lo = this.t.lowBands;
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
    return (this.t.lowWeight * low) / lo + high / Math.max(1, n - lo) + this.t.rmsWeight * rise;
  }

  /** A new viz frame arrived; `dt` = seconds since the previous viz frame. Returns true on a beat. */
  frame(f: VizFrame, dt: number): boolean {
    const t = this.t;
    dt = Math.max(0, Math.min(0.1, dt));
    const o = this.onset(f);
    this.sinceBeat += dt;
    this.warm += dt;
    const thr = Math.max(t.floor, this.mean + t.thresholdK * this.dev);
    let beat = false;
    if (o > thr && this.sinceBeat >= t.refractory && this.warm > WARMUP) {
      beat = true; this.beats++; this.sinceBeat = 0;
      // Strength: how far above the threshold, mapped to 0.45..1.
      this.target = Math.max(this.target, Math.min(1, 0.45 + (0.55 * (o - thr)) / (2 * this.dev + 1e-3)));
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
    if (!live) this.breathe *= Math.exp(-dt / 0.15);
    if (this.env < 0.003) this.env = 0;
    if (this.breathe < 0.003) this.breathe = 0;
  }

  reset() { this.env = 0; this.breathe = 0; this.target = 0; this.hasPrev = false; this.mean = 0; this.dev = 0.05; this.warm = 0; }
}
