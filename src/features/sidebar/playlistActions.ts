/**
 * Playlist menu actions with UX: «Дублировать» (normal / smart playlist → a copy right below it),
 * «Сделать обычным плейлистом» (a smart playlist keeps what it shows now and loses its rules — undoable),
 * «Сохранить как обычный плейлист» (built-in auto playlists: a dated snapshot). Contents are taken in the
 * order the playlist shows them (its remembered column sort, no filter), like «Слушать».
 */
import { api } from '@/api';
import type { Playlist, PlaylistId, TrackId } from '@/api/types';
import { openPlaylist } from '@/actions';
import { fmtDate, t } from '@/i18n';
import { tracksWord } from '@/lib/format';
import { computeOrder } from '@/lib/search';
import { getTrack } from '@/store/library';
import { resolvePlaylistIds, usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { toast } from '@/store/ui';
import { isSmartRule } from '@/features/smart/evaluate';

/** What the playlist shows: resolved contents in its remembered column sort. */
function shownIds(p: Playlist): TrackId[] {
  const base = resolvePlaylistIds(p);
  const sort = useSettings.getState().sorts[p.id];
  return sort ? computeOrder(base, '', sort, getTrack).map((k) => base[k]) : base;
}

const fail = (e: unknown) => toast(t('sidebar.toast.failed', { err: String(e instanceof Error ? e.message : e) }));

export async function duplicatePlaylist(id: PlaylistId) {
  const p = usePlaylists.getState().byId(id); if (!p) return;
  try {
    const copy = await api.duplicatePlaylist(id, t('sidebar.copyName', { name: p.name }));
    await usePlaylists.getState().load();
    toast(t('sidebar.toast.duplicated', { name: copy.name }), { label: t('common.action.open'), run: () => openPlaylist(copy.id) });
  } catch (e) { fail(e); }
}

/** User smart playlist → normal playlist with its current tracks (same place / name); the toast can undo it. */
export async function freezePlaylist(id: PlaylistId) {
  const p = usePlaylists.getState().byId(id); if (!p || p.kind !== 'auto' || !isSmartRule(p.rule)) return;
  const ids = shownIds(p);
  try {
    const rule = await api.freezePlaylist(id, ids);
    await usePlaylists.getState().load();
    toast(t('sidebar.toast.frozen', { name: p.name, tracks: tracksWord(ids.length) }), {
      label: t('common.action.undo'),
      run: () => void api.unfreezePlaylist(id, rule).then(() => usePlaylists.getState().load()).then(() => toast(t('sidebar.toast.unfrozen', { name: p.name })), fail),
    });
  } catch (e) { fail(e); }
}

/** Built-in auto playlist («Часто играю», «Hi-Res» …) → a new normal playlist with today's contents. */
export async function snapshotPlaylist(id: PlaylistId) {
  const p = usePlaylists.getState().byId(id); if (!p) return;
  const ids = shownIds(p);
  const name = t('sidebar.snapshotName', { name: p.name, date: fmtDate(new Date(), { day: 'numeric', month: 'long', year: 'numeric' }) });
  try {
    const copy = await api.createPlaylist(name, ids);
    await usePlaylists.getState().load();
    toast(t('sidebar.toast.snapshot', { name: copy.name, tracks: tracksWord(ids.length) }), { label: t('common.action.open'), run: () => openPlaylist(copy.id) });
  } catch (e) { fail(e); }
}
