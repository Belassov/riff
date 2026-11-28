/**
 * Name of what is playing («Все треки», a playlist, an album, «Радио: …») for the queue tab and the fullscreen view.
 *
 * `PlayerState.context.sourceName` is the text the UI passed when playback started, and it is saved with the
 * session — so after a language switch (or a restart in another language) it would still read «ВСЕ ТРЕКИ» in a
 * German UI. Shown names are therefore derived again from `sourceId` where the source is ours: a playlist shows its
 * current (localized, possibly renamed) name, a radio and opened / dropped files their translated label; anything
 * else keeps the stored text.
 */
import { t, useT } from '@/i18n';
import type { Playlist } from '@/api/types';
import { getTrack } from '@/store/library';
import { usePlayer } from '@/store/player';
import { usePlaylists } from '@/store/playlists';

/** Context of files opened with Riff / dropped on the window and played at once (`handle_external_files`, lib.rs). */
export const FILES_OPENED = 'files';
/** Context of dropped files played later from the «files added» toast (main.tsx). */
export const FILES_ADDED = 'files:added';

export function contextName(sourceId: string, stored: string, playlists: readonly Playlist[]): string {
  const pl = playlists.find((p) => p.id === sourceId);
  if (pl) return pl.name;
  // files from outside Riff: the backend names its context during startup («Открыть с помощью Riff»), before the
  // UI has reported its language — so that one would always read English
  if (sourceId === FILES_OPENED) return t('backend.sources.openedFiles');
  if (sourceId === FILES_ADDED) return t('app.toast.filesSource');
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
