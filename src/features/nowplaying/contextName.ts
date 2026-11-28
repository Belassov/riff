/**
 * Name of what is playing («Все треки», a playlist, an album, «Радио: …») for the queue tab and the fullscreen view.
 *
 * `PlayerState.context.sourceName` is the text the UI passed when playback started, and it is saved with the
 * session — so after a language switch (or a restart in another language) it would still read «ВСЕ ТРЕКИ» in a
 * German UI. Shown names are therefore derived again from `sourceId` where the source is ours: a playlist shows its
 * current (localized, possibly renamed) name, a radio its translated label; anything else keeps the stored text.
 */
import { t, useT } from '@/i18n';
import type { Playlist } from '@/api/types';
import { getTrack } from '@/store/library';
import { usePlayer } from '@/store/player';
import { usePlaylists } from '@/store/playlists';

export function contextName(sourceId: string, stored: string, playlists: readonly Playlist[]): string {
  const pl = playlists.find((p) => p.id === sourceId);
  if (pl) return pl.name;
  if (sourceId.startsWith('radio:')) {
    const seed = getTrack(Number(sourceId.slice(6)));
    if (seed) return t('listening.radio.sourceName', { title: seed.title });
  }
  return stored;
}

/** The playing context's name in the current language (null = nothing playing from a context). */
export function useContextName(): string | null {
  useT(); // re-render on a language switch
  const id = usePlayer((s) => s.context?.sourceId ?? null);
  const stored = usePlayer((s) => s.context?.sourceName ?? null);
  const plName = usePlaylists((s) => (id == null ? undefined : s.list.find((p) => p.id === id)?.name));
  if (id == null || stored == null) return null;
  return plName ?? contextName(id, stored, []);
}
