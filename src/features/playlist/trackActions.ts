/**
 * Track-list actions that sit between the keyboard commands (commands.ts) and the track menu
 * (overlays/ContextMenu.tsx): copy names / paths, «Стоп после этого трека» for any track, and the recently used
 * «Добавить в плейлист» targets.
 */
import { api } from '@/api';
import type { PlaylistId, TrackId } from '@/api/types';
import { t } from '@/i18n';
import { getTrack } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { toast } from '@/store/ui';

// ---- copy ----

/** «Artist — Title» (just the title when the artist tag is empty); null for ids the library does not know. */
export function artistTitle(id: TrackId): string | null {
  const tr = getTrack(id); if (!tr) return null;
  const a = tr.artist?.trim();
  return a ? `${a} — ${tr.title}` : tr.title;
}

/** Ctrl+C = «Artist — Title» per line, Ctrl+Shift+C = file paths (local tracks only). */
export async function copyTracks(ids: TrackId[], what: 'names' | 'paths') {
  const lines = what === 'names'
    ? ids.map(artistTitle).filter((s): s is string => !!s)
    : ids.map((id) => (id > 0 ? getTrack(id)?.path : undefined)).filter((s): s is string => !!s);
  if (!lines.length) { toast(t('playlist.copy.nothing')); return; }
  try {
    await navigator.clipboard.writeText(lines.join('\r\n'));
    toast(what === 'names' ? t('playlist.copy.names', { n: lines.length }) : t('playlist.copy.paths', { n: lines.length }));
  } catch { toast(t('playlist.copy.failed')); }
}

// ---- stop after a given track ----

/** Track that will arm the engine's «stop after current» when it starts (null = none). */
let armed: TrackId | null = null;
let unsub: (() => void) | null = null;
const disarm = () => { armed = null; unsub?.(); unsub = null; };

/** True when playback will stop after `id` (it is playing with stop-after-current on, or it is armed). */
export function stopsAfter(id: TrackId): boolean {
  const s = usePlayer.getState();
  return armed === id || (s.trackId === id && s.stopAfterCurrent);
}

/**
 * «Стоп после этого трека». The engine only knows «stop after the current track», so for a track that is not
 * playing yet the flag is set at the moment it starts. Calling it again for the same track cancels.
 */
export async function toggleStopAfter(id: TrackId) {
  const title = getTrack(id)?.title ?? '';
  const s = usePlayer.getState();
  if (s.trackId === id) {
    const on = !s.stopAfterCurrent;
    disarm();
    await api.setStopAfterCurrent(on);
    toast(on ? t('playlist.stopAfter.on', { title }) : t('playlist.stopAfter.off'));
    return;
  }
  if (armed === id) { disarm(); toast(t('playlist.stopAfter.off')); return; }
  disarm();
  armed = id;
  unsub = usePlayer.subscribe((st, prev) => {
    if (armed == null || st.trackId !== armed || prev.trackId === armed) return;
    disarm();
    void api.setStopAfterCurrent(true);
  });
  toast(t('playlist.stopAfter.armed', { title }), { label: t('common.action.undo'), run: disarm });
}

// ---- recently used playlists (the «Добавить в плейлист» submenu lists them first) ----

const RECENT_MAX = 5;
/** Remember `id` as the latest «add to playlist» target. */
export function notePlaylistUse(id: PlaylistId) {
  const s = useSettings.getState();
  const cur = s.recentPlaylists ?? [];
  if (cur[0] === id) return;
  s.set({ recentPlaylists: [id, ...cur.filter((x) => x !== id)].slice(0, RECENT_MAX) });
}
