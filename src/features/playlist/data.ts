/**
 * Derived playlist data shared by the sidebar, playlist view and library (memoized, identity-stable).
 */
import { useMemo } from 'react';
import type { Album, Playlist, PlaylistId, Track, TrackId } from '@/api/types';
import { useLibrary } from '@/store/library';
import { resolvePlaylistIds, usePlaylists } from '@/store/playlists';
import { parseSmartRule, smartClockStamp, smartUsesPlaylists, smartUsesStats } from '@/features/smart/evaluate';
import { t } from '@/i18n';
import { formatBadge, formatTotal, tracksWord } from '@/lib/format';
import { sameList } from './selection';

const EMPTY: TrackId[] = [];
const cache = new Map<PlaylistId, { key: string; stamp: string; src: TrackId[] | null; ids: TrackId[] }>();

/** Auto rules whose contents depend on play statistics (re-resolved on `statsVersion` too). */
const STATS_RULES = new Set(['most-played']);
const smartOf = (p: Playlist) => (p.kind === 'auto' ? parseSmartRule(p.rule) : null);
const usesStats = (p: Playlist) => { if (p.kind !== 'auto') return false; if (STATS_RULES.has(p.rule ?? '')) return true; const r = smartOf(p); return !!r && smartUsesStats(r); };
const usesPlaylists = (p: Playlist) => { const r = smartOf(p); return !!r && smartUsesPlaylists(r); };
let plStamp = 0;
usePlaylists.subscribe((s, prev) => { if (s.list !== prev.list) plStamp++; });

/**
 * Track ids of a playlist. Auto playlists are resolved from the library (cached per library version,
 * plus statsVersion for play-count rules); normal playlists keep a stable array identity while their
 * contents are unchanged (the backend re-sends cloned lists on every change, which must not re-sort /
 * re-render the table). Identical re-resolved contents also keep the old array.
 */
export function playlistIds(p: Playlist): TrackId[] {
  const c = cache.get(p.id);
  if (p.kind === 'normal') {
    if (c && c.key === 'normal' && c.src && sameList(c.src, p.trackIds)) { c.src = p.trackIds; return c.ids; }
    cache.set(p.id, { key: 'normal', stamp: '', src: p.trackIds, ids: p.trackIds });
    return p.trackIds;
  }
  const { version, statsVersion } = useLibrary.getState();
  const key = `auto:${p.rule ?? ''}`;
  // smart rules with age conditions («за последние N дней») also re-resolve when the day changes
  const smart = smartOf(p);
  const stamp = (usesStats(p) ? `${version}.${statsVersion}` : `${version}`)
    + (smart ? smartClockStamp(smart) : '')
    + (smart && smartUsesPlaylists(smart) ? `.p${plStamp}` : '');
  if (c && c.key === key && c.stamp === stamp) return c.ids;
  let ids = resolvePlaylistIds(p);
  if (c && c.key === key && sameList(c.ids, ids)) ids = c.ids;
  cache.set(p.id, { key, stamp, src: null, ids });
  return ids;
}

export function usePlaylistIds(p: Playlist | undefined): TrackId[] {
  const version = useLibrary((s) => s.version);
  const stats = useLibrary((s) => (p && usesStats(p) ? s.statsVersion : 0));
  const plList = usePlaylists((s) => (p && usesPlaylists(p) ? s.list : null));
  return useMemo(() => (p ? playlistIds(p) : EMPTY), [p, version, stats, plList]);
}

const metaCache = new WeakMap<TrackId[], { version: number; meta: ListMeta }>();
const badgeCache = new WeakMap<Track, string>();
const badgeOf = (t: Track) => { let b = badgeCache.get(t); if (b === undefined) { b = formatBadge(t); badgeCache.set(t, b); } return b; };
export interface ListMeta { count: number; seconds: number; format: string }

/** Count, total duration and the dominant format badge («FLAC 24/96»). Cached per ids array + library version. */
export function listMeta(ids: TrackId[]): ListMeta {
  const { tracks, version } = useLibrary.getState();
  const c = metaCache.get(ids); if (c && c.version === version) return c.meta;
  let seconds = 0; const fmts = new Map<string, number>();
  for (const id of ids) {
    const t = tracks.get(id); if (!t) continue;
    seconds += t.duration;
    const b = badgeOf(t); fmts.set(b, (fmts.get(b) ?? 0) + 1);
  }
  let format = '', best = 0;
  for (const [f, n] of fmts) if (n > best) { best = n; format = f; }
  const meta = { count: ids.length, seconds, format };
  metaCache.set(ids, { version, meta });
  return meta;
}

/** «12 треков · 41 мин · FLAC 24/96» */
export function metaLine(m: ListMeta): string {
  if (!m.count) return t('playlist.header.noTracksYet');
  return [tracksWord(m.count), formatTotal(m.seconds), m.format].filter(Boolean).join(' · ');
}

/** First `n` distinct albums appearing in `ids` (for sidebar mosaics). */
export function firstAlbums(ids: TrackId[], n: number): Album[] {
  const { tracks, albums } = useLibrary.getState();
  const seen = new Set<number>(); const out: Album[] = [];
  for (const id of ids) {
    const t = tracks.get(id); if (!t || seen.has(t.albumId)) continue;
    seen.add(t.albumId);
    const a = albums.get(t.albumId); if (a) out.push(a);
    if (out.length >= n) break;
  }
  return out;
}
