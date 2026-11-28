import { describe, expect, it } from 'vitest';
import type { VizFrame } from '@/api/types';
import { audioJumped, bandContrast, barHeight, PulseDetector, WAVE_BAR } from './wavePulse';

const F = 1 / 60;
const rng = (seed: { v: number }) => { seed.v = (seed.v * 16807) % 2147483647; return seed.v / 2147483647; };
const flat = (v = 0.4) => Array.from({ length: 36 }, () => v);

/** Engine frames: onset ≈0.5 ± noise (whitened SuperFlux units), a hit of `hit` every `period` s. */
function engineFrame(k: number, period: number, seed: { v: number }, hit = 5): VizFrame {
  const t = k * F, onKick = Math.floor(t / period) !== Math.floor((t - F) / period);
  const o = 0.3 + 0.5 * rng(seed) + (onKick ? hit : 0);
  return { heardAtMs: Math.round(t * 1000), bands: flat(), rmsL: 0.6, rmsR: 0.6, peakL: 0.7, peakR: 0.7, onset: o, onsetLow: o };
}

/** Legacy frames (no `onset`): a kick every `period` s in the display bands + RMS over a noisy bed. */
function legacyFrame(t: number, period: number, seed: { v: number }): VizFrame {
  const kick = Math.exp(-((t % period) / 0.1));
  const bands = Array.from({ length: 36 }, (_, i) => Math.min(1, 0.35 + 0.08 * (rng(seed) - 0.5) + (i < 10 ? 0.5 * kick : 0.1 * kick)));
  const rms = 0.55 + 0.2 * kick + 0.02 * (rng(seed) - 0.5);
  return { heardAtMs: Math.round(t * 1000), bands, rmsL: rms, rmsR: rms, peakL: rms + 0.15, peakR: rms + 0.15 };
}

describe('wave pulse beat detector', () => {
  it('engine onsets: locks onto a steady kick (120 bpm) and ignores the bed', () => {
    const d = new PulseDetector(); const seed = { v: 7 };
    for (let k = 0; k < 60 * 20; k++) { d.frame(engineFrame(k, 0.5, seed), F); d.step(F, true); }
    expect(d.beats).toBeGreaterThanOrEqual(36); // 40 kicks in 20 s, warm-up may miss one or two
    expect(d.beats).toBeLessThanOrEqual(41);
  });
  it('engine onsets: nothing on a busy but steady signal', () => {
    const d = new PulseDetector(); const seed = { v: 3 };
    for (let k = 0; k < 600; k++) { d.frame(engineFrame(k, 1e9, seed), F); d.step(F, true); }
    expect(d.beats).toBe(0);
  });
  it('engine onsets: one beat per hit even when the hit spans frames (re-arm)', () => {
    const d = new PulseDetector(); const seed = { v: 5 };
    for (let k = 0; k < 120; k++) d.frame(engineFrame(k, 1e9, seed), F);
    const base = d.beats;
    // a hit that stays high for 20 frames (≈330 ms, longer than the refractory period)
    for (let k = 0; k < 20; k++) d.frame({ ...engineFrame(0, 1e9, seed), onset: 6 }, F);
    expect(d.beats - base).toBe(1);
  });
  it('legacy band flux (mock / older backend) still finds the kick', () => {
    const d = new PulseDetector(); const seed = { v: 7 };
    for (let k = 0; k < 60 * 20; k++) { d.frame(legacyFrame(k * F, 0.5, seed), F); d.step(F, true); }
    expect(d.beats).toBeGreaterThanOrEqual(34);
    expect(d.beats).toBeLessThanOrEqual(42);
  });
  it('envelope: fast attack, exponential decay, refractory', () => {
    const d = new PulseDetector(); const seed = { v: 11 };
    for (let k = 0; k < 120; k++) { d.frame(engineFrame(k, 1e9, seed), F); d.step(F, true); }
    const quiet = engineFrame(0, 1e9, seed), hit: VizFrame = { ...quiet, onset: 6 };
    expect(d.frame(hit, F)).toBe(true);
    d.step(F, true);
    expect(d.env).toBeGreaterThan(0.4); // within one frame (attack ≈10 ms)
    d.step(F, true);
    const peak = d.env;
    expect(d.frame(quiet, F)).toBe(false);
    expect(d.frame(hit, F)).toBe(false); // refractory
    for (let k = 0; k < 13; k++) d.step(F, true); // ≈ one decay constant
    expect(d.env).toBeLessThan(peak * 0.5);
    expect(d.env).toBeGreaterThan(peak * 0.2);
  });
  it('rewarm: the jump of a seek is not a beat, the next hit is', () => {
    const d = new PulseDetector(); const seed = { v: 13 };
    for (let k = 0; k < 120; k++) d.frame(engineFrame(k, 1e9, seed), F);
    d.rewarm();
    expect(d.frame({ ...engineFrame(0, 1e9, seed), onset: 9 }, F)).toBe(false);
    for (let k = 0; k < 30; k++) d.frame(engineFrame(k, 1e9, seed), F);
    expect(d.frame({ ...engineFrame(0, 1e9, seed), onset: 6 }, F)).toBe(true);
  });
  it('kick: full strength on the beat frame, falls like a spectrum bar, gone in ≈0.15 s', () => {
    const d = new PulseDetector(); const seed = { v: 17 };
    for (let k = 0; k < 120; k++) { d.frame(engineFrame(k, 1e9, seed), F); d.step(F, true); }
    expect(d.kick).toBe(0);
    expect(d.frame({ ...engineFrame(0, 1e9, seed), onset: 6 }, F)).toBe(true);
    d.step(F, true);
    expect(d.kick).toBeCloseTo(d.lastStrength, 6); // no attack lag
    const peak = d.kick, trace: number[] = [];
    for (let k = 0; k < 12; k++) { d.frame(engineFrame(k, 1e9, seed), F); d.step(F, true); trace.push(d.kick); }
    for (let k = 1; k < trace.length; k++) expect(trace[k]).toBeLessThanOrEqual(trace[k - 1]);
    expect(trace[2]).toBeLessThan(peak * 0.6); // 50 ms after the beat: mostly gone (the swell env is still ≈80 %)
    expect(trace[8]).toBeLessThan(0.05); // 150 ms
    expect(trace[9]).toBe(0);
    // the long envelope is still up when the kick is gone
    const d2 = new PulseDetector(); const s2 = { v: 17 };
    for (let k = 0; k < 120; k++) { d2.frame(engineFrame(k, 1e9, s2), F); d2.step(F, true); }
    d2.frame({ ...engineFrame(0, 1e9, s2), onset: 6 }, F);
    for (let k = 0; k < 11; k++) d2.step(F, true); // the beat frame + 10 frames ≈ 0.17 s
    expect(d2.kick).toBe(0);
    expect(d2.env).toBeGreaterThan(0.2);
  });
});

describe('waveform bar motion', () => {
  it('bandContrast: quiet → 0, loud → 1, monotonic in between', () => {
    expect(bandContrast(0)).toBe(0);
    expect(bandContrast(WAVE_BAR.lo)).toBe(0);
    expect(bandContrast(WAVE_BAR.hi)).toBe(1);
    expect(bandContrast(1)).toBe(1);
    let prev = 0;
    for (let v = 0.2; v <= 1; v += 0.05) { const c = bandContrast(v); expect(c).toBeGreaterThanOrEqual(prev); prev = c; }
    expect(bandContrast((WAVE_BAR.lo + WAVE_BAR.hi) / 2)).toBeCloseTo(0.5, 5);
  });
  it('rests at its own height with no weight or in silence', () => {
    expect(barHeight(20, 22, 1, 0, 1, 1, 0.6)).toBe(20);
    expect(barHeight(20, 22, 0, 1, 1, 0, 0)).toBe(20); // paused: levels fell to 0, no kick
  });
  it('a loud band rises, a quiet one dips — also for a full-height bar (loud master)', () => {
    const base = 28, room = 14, lv = 0.5;
    const loud = barHeight(base, room, 1, 1, 1, 0, lv), quiet = barHeight(base, room, 0, 1, 1, 0, lv), mid = barHeight(base, room, 0.5, 1, 1, 0, lv);
    expect(loud).toBeGreaterThan(base + 0.7 * room);
    expect(loud).toBeLessThanOrEqual(base + room);
    expect(quiet).toBeLessThan(base * 0.6);
    expect(quiet).toBeGreaterThan(mid - 20);
    expect(mid).toBeGreaterThan(quiet);
    expect(loud - quiet).toBeGreaterThan(0.5 * base); // spectrum-like contrast between neighbours
  });
  it('a kick lifts every bar, louder bands more; never past the room', () => {
    const base = 18, room = 24, lv = 0.5;
    for (const c of [0, 0.5, 1]) expect(barHeight(base, room, c, 1, 1, 1, lv)).toBeGreaterThan(barHeight(base, room, c, 1, 1, 0, lv));
    const kq = barHeight(base, room, 0.2, 1, 1, 1, lv) - barHeight(base, room, 0.2, 1, 1, 0, lv);
    const kl = barHeight(base, room, 0.6, 1, 1, 1, lv) - barHeight(base, room, 0.6, 1, 1, 0, lv);
    expect(kl).toBeGreaterThan(kq);
    expect(barHeight(base, room, 1, 1, 1.25, 1, lv, 1)).toBeLessThanOrEqual(base + room);
    // small bars rise in proportion, not to the canvas edge
    expect(barHeight(4, 40, 1, 1, 1, 1, lv)).toBeLessThanOrEqual(4 + 4 * WAVE_BAR.headGain + WAVE_BAR.headPx);
  });
  it('soft (weight ≈0.45) moves noticeably less than strong', () => {
    const range = (w: number) => barHeight(26, 16, 1, w, 1, 1, 0.5) - barHeight(26, 16, 0, w, 1, 0, 0.5);
    expect(range(0.45)).toBeLessThan(range(1) * 0.6);
    expect(range(0.45)).toBeGreaterThan(range(1) * 0.25);
  });
});

describe('audioJumped (when the shared detector re-warms)', () => {
  const st = (o: Partial<Parameters<typeof audioJumped>[0]> = {}) =>
    ({ trackId: 1, status: 'playing' as const, loading: false, position: 10, positionAt: 100_000, ...o });
  it('playing on: the position follows the clock → no jump, also with jitter', () => {
    expect(audioJumped(st(), st({ position: 12, positionAt: 102_000 }))).toBe(false);
    expect(audioJumped(st(), st({ position: 12.3, positionAt: 102_000 }))).toBe(false);
    expect(audioJumped(st(), st({ status: 'paused', position: 11, positionAt: 101_000 }))).toBe(false); // pause
    expect(audioJumped(st({ status: 'paused' }), st({ positionAt: 160_000 }))).toBe(false); // resume after a minute
  });
  it('a seek (wheel ±5 s, Ctrl+→, a click on the waveform) or another track is a jump', () => {
    expect(audioJumped(st(), st({ position: 15, positionAt: 100_050 }))).toBe(true);
    expect(audioJumped(st(), st({ position: 4, positionAt: 100_050 }))).toBe(true);
    expect(audioJumped(st({ status: 'paused' }), st({ status: 'paused', position: 40, positionAt: 101_000 }))).toBe(true);
    expect(audioJumped(st(), st({ trackId: 2, position: 0, positionAt: 100_020 }))).toBe(true);
    expect(audioJumped(st(), st({ trackId: null, status: 'stopped', position: 0 }))).toBe(false); // stop: nothing to warm
  });
  it('the detector: a seek jump right after a re-warm is no beat (what beat.ts does on a jump)', () => {
    const d = new PulseDetector(); const seed = { v: 21 };
    for (let k = 0; k < 120; k++) d.frame(engineFrame(k, 1e9, seed), F);
    if (audioJumped(st(), st({ position: 30, positionAt: 100_016 }))) d.rewarm();
    expect(d.frame({ ...engineFrame(0, 1e9, seed), onset: 9 }, F)).toBe(false);
  });
});
