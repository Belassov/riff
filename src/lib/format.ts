import type { Track } from '@/api/types';

/** 3:07, 1:02:33 */
export function formatTime(sec: number): string {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec % 60), m = Math.floor(sec / 60) % 60, h = Math.floor(sec / 3600);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

/** "41 мин", "3 ч 12 мин" */
export function formatTotal(sec: number): string {
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} мин`;
  return `${Math.floor(m / 60)} ч ${m % 60} мин`;
}

/** Russian plural: plural(5, ['трек', 'трека', 'треков']) → "треков" */
export function plural(n: number, forms: [string, string, string]): string {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return forms[2];
  if (b > 1 && b < 5) return forms[1];
  if (b === 1) return forms[0];
  return forms[2];
}
export const tracksWord = (n: number) => `${n.toLocaleString('ru-RU')} ${plural(n, ['трек', 'трека', 'треков'])}`;

/**
 * Genitive after «из / у всех / до / без»: pluralGen(21, ['трека', 'треков']) → "трека", 5 → "треков".
 * (Nominative `plural()` is wrong there: «из 7 842 трека» ✗ → «из 7 842 треков» ✓.)
 */
export function pluralGen(n: number, forms: [one: string, many: string]): string {
  const a = Math.abs(n) % 100;
  return a % 10 === 1 && a !== 11 ? forms[0] : forms[1];
}
/** «из 1 трека», «у всех 7 842 треков» — the count + «трек» in the genitive. */
export const tracksGen = (n: number) => `${n.toLocaleString('ru-RU')} ${pluralGen(n, ['трека', 'треков'])}`;
/**
 * Count + a short participle / verb that agrees with it: tracksDone(1, 'убран', 'убрано') → «1 трек убран»,
 * 2 → «2 трека убрано», 5 → «5 треков убрано», 21 → «21 трек убран».
 */
export const tracksDone = (n: number, one: string, many: string) => `${tracksWord(n)} ${plural(n, [one, many, many])}`;

const khz = (sr: number) => { const k = sr / 1000; return Number.isInteger(k) ? String(k) : k.toFixed(1).replace(/\.0$/, ''); };
const isDsd = (t: Pick<Track, 'codec'>) => t.codec.startsWith('DSD');

/** Short badge: "FLAC 24/96", "MP3 320", "DSD64" */
export function formatBadge(t: Pick<Track, 'codec' | 'sampleRate' | 'bitDepth' | 'bitrate' | 'lossless'>): string {
  // sampleRate 0 = a file the scanner could not read (corrupt / unfinished download): the codec alone, not «FLAC 16/0»
  if (isDsd(t) || !t.sampleRate) return t.codec;
  if (!t.lossless) return t.bitrate ? `${t.codec} ${t.bitrate}` : t.codec;
  return `${t.codec} ${t.bitDepth ?? 16}/${khz(t.sampleRate)}`;
}

/** Long tech line: "FLAC · 24 бит · 96 кГц · стерео" */
export function formatTech(t: Pick<Track, 'codec' | 'sampleRate' | 'bitDepth' | 'bitrate' | 'lossless' | 'channels'>): string {
  const ch = t.channels === 1 ? 'моно' : t.channels === 2 ? 'стерео' : `${t.channels} кан.`;
  if (!t.sampleRate) return `${t.codec} · файл не читается`;
  if (isDsd(t)) return `${t.codec} · ${(t.sampleRate / 1e6).toFixed(1)} МГц · ${ch}`;
  if (!t.lossless) return [t.codec, t.bitrate ? `${t.bitrate} кбит/с` : null, `${khz(t.sampleRate)} кГц`, ch].filter(Boolean).join(' · ');
  return `${t.codec} · ${t.bitDepth ?? 16} бит · ${khz(t.sampleRate)} кГц · ${ch}`;
}

export const isHiRes = (t: Pick<Track, 'bitDepth' | 'sampleRate' | 'codec'>) => isDsd(t) || ((t.bitDepth ?? 0) > 16 && t.sampleRate > 88000);

/** Initials for placeholder covers: "Hybrid Theory" → "HT" */
export function initials(s: string): string {
  const w = s.replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter(Boolean);
  return (w.length >= 2 ? w[0][0] + w[1][0] : (w[0] ?? '?').slice(0, 2)).toUpperCase();
}

/** Stable 1..4 palette slot (--cv1..4) for procedural covers. */
export function coverSlot(key: string): 1 | 2 | 3 | 4 {
  let h = 0; for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
  return ((Math.abs(h) % 4) + 1) as 1 | 2 | 3 | 4;
}
