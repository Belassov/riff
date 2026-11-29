/**
 * Per-album Auto-EQ (tonal balance correction) as the UI sees it: a small cache of `getAlbumAutoEq`
 * results, invalidated when the background analysis computes new curves (`library:analyze`) or an
 * override changes. Mode/strength themselves live in `settings` (autoEqMode / autoEqStrength).
 */
import { useEffect } from 'react';
import { create } from 'zustand';
import { api } from '@/api';
import { t } from '@/i18n';
import type { AlbumAutoEq, AlbumId, AutoEqCurve, AutoEqOverride } from '@/api/types';
import { getTrack } from './library';
import { usePlayer } from './player';
import { useSettings } from './settings';
import { toast } from './ui';
import { reportFailure } from '@/lib/fail';

interface AutoEqStore {
  byAlbum: Record<AlbumId, AlbumAutoEq>;
}

export const useAutoEq = create<AutoEqStore>(() => ({ byAlbum: {} }));

const inflight = new Set<AlbumId>();
let listening = false;
let last: { phase: string; curves: number } | null = null;

function listen() {
  if (listening) return;
  listening = true;
  // A curve pass just finished (phase left 'curves') or the curve count changed → drop the cache;
  // mounted views refetch (useAlbumAutoEq).
  api.on('library:analyze', (p) => {
    if (last && ((last.phase === 'curves' && p.phase !== 'curves') || last.curves !== p.curves)) invalidateAutoEq();
    last = { phase: p.phase, curves: p.curves };
  });
}

export function invalidateAutoEq() { useAutoEq.setState({ byAlbum: {} }); }

export async function loadAlbumAutoEq(id: AlbumId): Promise<AlbumAutoEq | null> {
  listen();
  if (inflight.has(id)) return null;
  inflight.add(id);
  try {
    const r = await api.getAlbumAutoEq(id);
    useAutoEq.setState((s) => ({ byAlbum: { ...s.byAlbum, [id]: r } }));
    return r;
  } catch { return null; } finally { inflight.delete(id); }
}

/** Cached album info (fetched on demand). */
export function useAlbumAutoEq(id: AlbumId | null | undefined): AlbumAutoEq | null {
  const info = useAutoEq((s) => (id ? s.byAlbum[id] ?? null : null));
  useEffect(() => { if (id && !info) void loadAlbumAutoEq(id); }, [id, info]);
  return info;
}

/** Scale a curve by `s` (0..1), 0.1 dB grid. */
export const scaleCurve = (c: AutoEqCurve, s: number): AutoEqCurve => ({
  bandsDb: c.bandsDb.map((v) => Math.round(v * s * 10) / 10 || 0),
  preampDb: Math.round(c.preampDb * s * 10) / 10 || 0,
});

const isFlat = (c: AutoEqCurve) => c.bandsDb.every((v) => v === 0);

/** What plays for this album at `strength`: own curve as set, auto curve scaled, null = nothing. */
export function effectiveCurve(info: AlbumAutoEq | null, strength: number): AutoEqCurve | null {
  if (!info) return null;
  const o = info.override;
  if (o?.kind === 'off') return null;
  if (o?.kind === 'curve') return { bandsDb: o.bandsDb, preampDb: o.preampDb };
  if (!info.auto || isFlat(info.auto) || strength <= 0) return null;
  return scaleCurve(info.auto, strength);
}

/** The backend words its reasons with «dB»; the UI writes the unit of its own language («дБ» / «dB»). */
export const localDb = (s: string) => s.replace(/(\d)\s*dB\b/g, (_m, d: string) => `${d} ${t('common.unit.db', { v: '' }).trim()}`);

/** One-line explanation for tooltips. */
export function explainLine(info: AlbumAutoEq | null): string {
  if (!info) return '';
  if (info.override?.kind === 'off') return t('eq.auto.off');
  if (info.override?.kind === 'curve') return t('eq.auto.own');
  if (!info.auto) return info.tracksTotal ? t('eq.auto.analyzing', { done: info.tracksAnalyzed, total: info.tracksTotal }) : t('eq.auto.noData');
  return t('eq.auto.explain', { reasons: localDb(info.reasons.join(', ')), ref: info.reference });
}

/** Album of the playing track + its Auto-EQ, only while mode is 'album' (else nulls). */
export function useActiveAutoEq(): { albumId: AlbumId | null; albumTitle: string; info: AlbumAutoEq | null; curve: AutoEqCurve | null } {
  const mode = useSettings((s) => s.autoEqMode);
  const strength = useSettings((s) => s.autoEqStrength);
  const albumId = usePlayer((s) => { const t = s.trackId != null && s.trackId >= 0 ? getTrack(s.trackId) : undefined; return t && t.albumId > 0 ? t.albumId : null; });
  const info = useAlbumAutoEq(mode === 'album' ? albumId : null);
  const title = usePlayer((s) => (s.trackId != null ? getTrack(s.trackId)?.album ?? '' : ''));
  if (mode !== 'album' || !albumId) return { albumId: null, albumTitle: '', info: null, curve: null };
  return { albumId, albumTitle: title, info, curve: effectiveCurve(info, strength) };
}

/** Set/clear an album override, then refresh the cached info. */
export async function setAlbumOverride(albumId: AlbumId, value: AutoEqOverride | null) {
  await api.setAlbumAutoEqOverride(albumId, value);
  await loadAlbumAutoEq(albumId);
}

/** Settings → Библиотека → «Дополнительно»: rebuild the album curves (full = re-measure every file in the background). */
export async function recomputeCurves(full: boolean) {
  try { await api.recomputeAutoEq(full); }
  catch (e) { reportFailure('eq.auto.title', e, () => recomputeCurves(full), 'run'); return; }
  invalidateAutoEq();
  toast(full ? t('eq.toast.remeasure') : t('eq.toast.recomputed'));
}
