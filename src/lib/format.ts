import type { Track } from '@/api/types';
import { fmtNum, t, t as tr } from '@/i18n';

/** 3:07, 1:02:33 */
export function formatTime(sec: number): string {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec % 60), m = Math.floor(sec / 60) % 60, h = Math.floor(sec / 3600);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

/** "41 min", "3 h 12 min" (current UI language) */
export function formatTotal(sec: number): string {
  const m = Math.round(sec / 60);
  if (m < 60) return t('common.dur.min', { m });
  return t('common.dur.hmin', { h: Math.floor(m / 60), m: m % 60 });
}

/** «5 треков», «5 tracks» — the count + «track» in the current language. */
export const tracksWord = (n: number) => t('common.count.tracks', { n });
/** «из 7 842 треков» — the form after «из / у всех / без» (Russian genitive); same as `tracksWord` in English. */
export const tracksGen = (n: number) => t('common.count.tracksGen', { n });

const khz = (sr: number) => { const k = sr / 1000; return Number.isInteger(k) ? String(k) : k.toFixed(1).replace(/\.0$/, ''); };
const isDsd = (t: Pick<Track, 'codec'>) => t.codec.startsWith('DSD');

/** Short badge: "FLAC 24/96", "MP3 320", "DSD64" */
export function formatBadge(t: Pick<Track, 'codec' | 'sampleRate' | 'bitDepth' | 'bitrate' | 'lossless'>): string {
  // sampleRate 0 = a file the scanner could not read (corrupt / unfinished download): the codec alone, not «FLAC 16/0»
  if (isDsd(t) || !t.sampleRate) return t.codec;
  if (!t.lossless) return t.bitrate ? `${t.codec} ${t.bitrate}` : t.codec;
  return `${t.codec} ${t.bitDepth ?? 16}/${khz(t.sampleRate)}`;
}

/** Long tech line: "FLAC · 24-bit · 96 kHz · stereo" (current UI language) */
export function formatTech(t: Pick<Track, 'codec' | 'sampleRate' | 'bitDepth' | 'bitrate' | 'lossless' | 'channels'>): string {
  const ch = t.channels === 1 ? tr('common.ch.mono') : t.channels === 2 ? tr('common.ch.stereo') : tr('common.ch.n', { n: t.channels });
  if (!t.sampleRate) return `${t.codec} · ${tr('common.tech.unreadable')}`;
  if (isDsd(t)) return `${t.codec} · ${tr('common.unit.mhz', { v: fmtNum(t.sampleRate / 1e6, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) })} · ${ch}`;
  const rate = tr('common.unit.khz', { v: khzNum(t.sampleRate) });
  if (!t.lossless) return [t.codec, t.bitrate ? tr('common.unit.kbps', { v: String(t.bitrate) }) : null, rate, ch].filter(Boolean).join(' · ');
  return `${t.codec} · ${tr('common.unit.bit', { v: String(t.bitDepth ?? 16) })} · ${rate} · ${ch}`;
}

/** 44.1 → «44,1» (ru) / «44.1» (en); whole kHz without decimals. */
export const khzNum = (sr: number) => fmtNum(sr / 1000, { maximumFractionDigits: 1 });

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

/**
 * «Artist — Title» for one-line track mentions («Далее», queue menu, mini player, error toasts). An untagged file
 * has no artist: the title alone (never «— title»); no title either → the file name.
 */
export function artistTitle(t: Pick<Track, 'artist' | 'title' | 'path'>): string {
  const title = t.title || t.path.split(/[\\/]/).pop() || '';
  return t.artist ? `${t.artist} — ${title}` : title;
}
