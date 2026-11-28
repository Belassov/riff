/**
 * Derived playlist data shared by the sidebar, playlist view and library (memoized, identity-stable).
 */
import { useMemo } from 'react';
import type { Album, Playlist, PlaylistId, TrackId } from '@/api/types';
import { useLibrary } from '@/store/library';
import { resolvePlaylistIds } from '@/store/playlists';
import { formatBadge, formatTotal, tracksWord } from '@/lib/format';
import { sameList } from './selection';

const EMPTY: TrackId[] = [];
const cache = new Map<PlaylistId, { key: string; version: number; src: TrackId[] | null; ids: TrackId[] }>();

/**
 * Track ids of a playlist. Auto playlists are resolved from the library (cached per library version);
 * normal playlists keep a stable array identity while their contents are unchanged (the backend
 * re-sends cloned lists on every change, which must not re-sort / re-render the table).
 */
export function playlistIds(p: Playlist, version: number): TrackId[] {
  const c = cache.get(p.id);
  if (p.kind === 'normal') {
    if (c && c.key === 'normal' && c.src && sameList(c.src, p.trackIds)) { c.src = p.trackIds; return c.ids; }
    cache.set(p.id, { key: 'normal', version, src: p.trackIds, ids: p.trackIds });
    return p.trackIds;
  }
  const key = `auto:${p.rule ?? ''}`;
  if (c && c.key === key && c.version === version) return c.ids;
  const ids = resolvePlaylistIds(p);
  cache.set(p.id, { key, version, src: null, ids });
  return ids;
}

export function usePlaylistIds(p: Playlist | undefined): TrackId[] {
  const version = useLibrary((s) => s.version);
  return useMemo(() => (p ? playlistIds(p, version) : EMPTY), [p, version]);
}

const metaCache = new WeakMap<TrackId[], { version: number; meta: ListMeta }>();
export interface ListMeta { count: number; seconds: number; format: string }

/** Count, total duration and the dominant format badge («FLAC 24/96»). Cached per ids array + library version. */
export function listMeta(ids: TrackId[]): ListMeta {
  const { tracks, version } = useLibrary.getState();
  const c = metaCache.get(ids); if (c && c.version === version) return c.meta;
  let seconds = 0; const fmts = new Map<string, number>();
  for (const id of ids) {
    const t = tracks.get(id); if (!t) continue;
    seconds += t.duration;
    const b = formatBadge(t); fmts.set(b, (fmts.get(b) ?? 0) + 1);
  }
  let format = '', best = 0;
  for (const [f, n] of fmts) if (n > best) { best = n; format = f; }
  const meta = { count: ids.length, seconds, format };
  metaCache.set(ids, { version, meta });
  return meta;
}

/** «12 треков · 41 мин · FLAC 24/96» */
export function metaLine(m: ListMeta): string {
  if (!m.count) return 'Пока без треков';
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
