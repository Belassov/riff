/** Pure helpers of the stats page (unit-tested in format.test.ts). */
import { fmtNum, t, type Key } from '@/i18n';

/** Listened time: «38 с», «42 мин», «3 ч 07 мин», from 100 hours on just «312 ч». */
export function formatListen(sec: number): string {
  const s = Math.max(0, Number.isFinite(sec) ? sec : 0);
  if (s >= 1 && s < 59.5) return t('common.unit.sec', { v: String(Math.round(s)) });
  const m = Math.round(s / 60);
  if (m < 60) return t('common.unit.min', { v: String(m) });
  const h = Math.floor(m / 60);
  if (h >= 100) return t('common.unit.hours', { v: fmtNum(Math.round(m / 60)) });
  return t('common.dur.hmin', { h: String(h), m: String(m % 60).padStart(2, '0') });
}

const WEEKDAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
/** Short weekday names, Monday first. */
export const weekdays = (): string[] => WEEKDAY_KEYS.map((d) => t(`stats.weekday.${d}` as Key));
const weekdaysLong = (): string[] => WEEKDAY_KEYS.map((d) => t(`stats.weekdayLong.${d}` as Key));

/** Busiest weekday × hour cell of the 7 × 24 heat array (null when nothing was listened). */
export function heatPeak(heat: readonly number[]): { day: number; hour: number; seconds: number } | null {
  let best = -1, at = -1;
  for (let i = 0; i < 168 && i < heat.length; i++) if (heat[i] > best) { best = heat[i]; at = i; }
  return best > 0 ? { day: Math.floor(at / 24), hour: at % 24, seconds: best } : null;
}

export const hourSpan = (h: number) => `${String(h).padStart(2, '0')}:00–${String((h + 1) % 24).padStart(2, '0')}:00`;
/** «пятница, 21:00–22:00» */
export const peakText = (p: { day: number; hour: number }) => t('stats.peak', { day: weekdaysLong()[p.day], span: hourSpan(p.hour) });

/** Cell opacity 0..1: square-root scale so quiet hours stay visible next to the peak; 0 = nothing. */
export function heatLevel(v: number, max: number): number {
  if (!(v > 0) || !(max > 0)) return 0;
  return Math.round((0.14 + 0.86 * Math.sqrt(Math.min(1, v / max))) * 100) / 100;
}

/** Whole percentages of the parts that always sum to 100 (largest remainder); all 0 when the total is 0. */
export function shares(parts: readonly number[]): number[] {
  const total = parts.reduce((a, b) => a + Math.max(0, b), 0);
  if (!(total > 0)) return parts.map(() => 0);
  const exact = parts.map((p) => (Math.max(0, p) / total) * 100);
  const out = exact.map(Math.floor);
  let rest = 100 - out.reduce((a, b) => a + b, 0);
  const order = exact.map((e, i) => [e - Math.floor(e), i] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; rest > 0 && k < order.length; k++, rest--) out[order[k][1]]++;
  return out;
}
