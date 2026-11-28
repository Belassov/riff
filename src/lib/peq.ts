/**
 * Parametric EQ math for the headphone-correction graph. MIRRORS crates/riff-engine/src/dsp/eq.rs
 * (RBJ peaking / shelf biquads) and dsp/headphone.rs (strength scaling, headroom) — keep in sync.
 */
import type { ParametricEq, PeqFilter } from '@/api/types';
import { t } from '@/i18n';

/** Filters below this are additionally scaled by bassStrength. */
export const BASS_SPLIT_HZ = 200;
export const HP_MAX = 16;
const FS = 48000;

interface Bq { b0: number; b1: number; b2: number; a1: number; a2: number }

function biquad(f: PeqFilter, fs = FS): Bq | null {
  const g = f.gainDb;
  if (!Number.isFinite(g) || Math.abs(g) < 1e-6 || !(f.freqHz > 0)) return null;
  const f0 = Math.min(f.freqHz, fs * 0.45);
  const A = 10 ** (g / 40);
  const w0 = (2 * Math.PI * f0) / fs;
  const sn = Math.sin(w0), cs = Math.cos(w0);
  const alpha = sn / (2 * Math.max(0.05, f.q));
  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
  if (f.kind === 'peaking') {
    b0 = 1 + alpha * A; b1 = -2 * cs; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cs; a2 = 1 - alpha / A;
  } else {
    const k = 2 * Math.sqrt(A) * alpha;
    if (f.kind === 'lowShelf') {
      b0 = A * ((A + 1) - (A - 1) * cs + k); b1 = 2 * A * ((A - 1) - (A + 1) * cs); b2 = A * ((A + 1) - (A - 1) * cs - k);
      a0 = (A + 1) + (A - 1) * cs + k; a1 = -2 * ((A - 1) + (A + 1) * cs); a2 = (A + 1) + (A - 1) * cs - k;
    } else {
      b0 = A * ((A + 1) + (A - 1) * cs + k); b1 = -2 * A * ((A - 1) + (A + 1) * cs); b2 = A * ((A + 1) + (A - 1) * cs - k);
      a0 = (A + 1) - (A - 1) * cs + k; a1 = 2 * ((A - 1) - (A + 1) * cs); a2 = (A + 1) - (A - 1) * cs - k;
    }
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

function magDb(b: Bq, f: number, fs = FS): number {
  const w = (2 * Math.PI * f) / fs;
  const c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const nr = b.b0 + b.b1 * c1 + b.b2 * c2, ni = -(b.b1 * s1 + b.b2 * s2);
  const dr = 1 + b.a1 * c1 + b.a2 * c2, di = -(b.a1 * s1 + b.a2 * s2);
  return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
}

/** Profile filters with strength / bass strength applied (same rounding as the engine). */
export function scaledFilters(eq: ParametricEq, strength: number, bassStrength: number): PeqFilter[] {
  const s = Math.max(0, Math.min(1, strength)), b = Math.max(0, Math.min(1, bassStrength));
  return eq.filters.slice(0, HP_MAX).map((f) => {
    const k = f.freqHz < BASS_SPLIT_HZ ? s * b : s;
    return { ...f, gainDb: Math.round(Math.max(-30, Math.min(30, f.gainDb)) * k * 100) / 100 || 0 };
  });
}

/** Summed response (dB) of `filters` at `freqs`. */
export function responseDb(filters: PeqFilter[], freqs: number[], fs = FS): number[] {
  const bq = filters.map((f) => biquad(f, fs)).filter((b): b is Bq => b !== null);
  return freqs.map((f) => bq.reduce((acc, b) => acc + magDb(b, f, fs), 0));
}

/** Log-spaced frequencies 20 Hz … 20 kHz. */
export function logFreqs(n: number, lo = 20, hi = 20000): number[] {
  return Array.from({ length: n }, (_, i) => lo * (hi / lo) ** (i / (n - 1)));
}

/** Automatic headroom the engine applies: −(max positive gain), 0 when the curve only cuts. */
export function headroomDb(filters: PeqFilter[]): number {
  const r = responseDb(filters, logFreqs(480));
  const peak = Math.max(...r);
  return peak > 1e-4 ? -peak : 0;
}

/** Linear interpolation of a (log-spaced) curve at f. */
export function interpCurve(freqs: number[], vals: number[], f: number): number {
  if (!freqs.length) return 0;
  if (f <= freqs[0]) return vals[0];
  for (let i = 1; i < freqs.length; i++) {
    if (f <= freqs[i]) {
      const t = Math.log(f / freqs[i - 1]) / Math.log(freqs[i] / freqs[i - 1]);
      return vals[i - 1] + (vals[i] - vals[i - 1]) * t;
    }
  }
  return vals[vals.length - 1];
}

const KIND: Record<PeqFilter['kind'], string> = { peaking: 'PK', lowShelf: 'LSC', highShelf: 'HSC' };
/** Short «LSC 105 Гц −3.0 дБ Q 0.70» label (units in the UI language; the filter kind stays the APO code). */
export const filterLabel = (f: PeqFilter) =>
  `${KIND[f.kind]} ${f.freqHz >= 1000 ? t('common.unit.khz', { v: (f.freqHz / 1000).toFixed(f.freqHz >= 10000 ? 0 : 1) }) : t('common.unit.hz', { v: String(Math.round(f.freqHz)) })} ${t('common.unit.db', { v: `${f.gainDb > 0 ? '+' : f.gainDb < 0 ? '−' : ''}${Math.abs(f.gainDb).toFixed(1)}` })} Q ${f.q.toFixed(2)}`;
