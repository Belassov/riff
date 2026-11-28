/**
 * Commands owned by the playlist feature. List keys (↑/↓, Enter, Ctrl+A, Delete…) act on the
 * mounted track list (playlist table or album page) — see trackList.ts `getActiveList()` —
 * and only when focus is in that list (or nowhere), so they never fire in the sidebar/inputs.
 */
import { api } from '@/api';
import { playTracks } from '@/actions';
import { registerCommands } from '@/commands/registry';
import { usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';
import { playlistIds } from './data';
import { useLibrary } from '@/store/library';
import { getActiveList, listHasFocus } from './trackList';

/** No menu / modal / overlay on top (they own the keyboard then). */
const noLayer = () => { const u = useUi.getState(); return !u.menu && !u.modal && !u.overlay; };
const listOk = () => noLayer() && listHasFocus() && !!getActiveList()?.hasRows();
const L = () => getActiveList()!;
const inPlaylistView = () => useSettings.getState().view === 'playlist';
const activePlaylist = () => usePlaylists.getState().byId(useUi.getState().activePlaylistId);

async function playActive(shuffle: boolean) {
  const p = activePlaylist(); if (!p) return;
  const ids = playlistIds(p, useLibrary.getState().version); if (!ids.length) return;
  if (shuffle) await api.setShuffle(true);
  await playTracks(ids, shuffle ? Math.floor(Math.random() * ids.length) : 0, p.id, p.name);
}

registerCommands([
  {
    id: 'playlist.focusFilter', title: 'Фильтр плейлиста', group: 'Плейлист', keys: ['Ctrl+F'], keywords: 'найти поиск filter',
    enabled: inPlaylistView,
    run: () => { const el = document.querySelector<HTMLInputElement>('input[data-pl-filter]'); el?.focus(); el?.select(); },
  },
  { id: 'playlist.play', title: 'Слушать плейлист', group: 'Плейлист', enabled: () => !!activePlaylist(), run: () => playActive(false) },
  { id: 'playlist.shufflePlay', title: 'Перемешать и слушать плейлист', group: 'Плейлист', enabled: () => !!activePlaylist(), run: () => playActive(true) },

  // ---- list keyboard (hidden from palette, shown in hotkeys help) ----
  { id: 'list.selectAll', title: 'Выделить все треки', group: 'Плейлист', keys: ['Ctrl+A'], hidden: true, enabled: listOk, run: () => L().selectAll() },
  { id: 'list.playSelected', title: 'Воспроизвести выделенный', group: 'Плейлист', keys: ['Enter'], hidden: true, enabled: listOk, run: () => L().playCursor() },
  {
    id: 'playlist.removeSelected', title: 'Убрать выделенные из плейлиста', group: 'Плейлист', keys: ['Delete'], hidden: true,
    enabled: () => noLayer() && listHasFocus() && !!getActiveList()?.canRemove(), run: () => L().removeSelected(),
  },
  { id: 'list.down', title: 'Выделение вниз', group: 'Плейлист', keys: ['ArrowDown'], hidden: true, enabled: listOk, run: () => L().move(1, false) },
  { id: 'list.up', title: 'Выделение вверх', group: 'Плейлист', keys: ['ArrowUp'], hidden: true, enabled: listOk, run: () => L().move(-1, false) },
  { id: 'list.extendDown', title: 'Расширить выделение вниз', group: 'Плейлист', keys: ['Shift+ArrowDown'], hidden: true, enabled: listOk, run: () => L().move(1, true) },
  { id: 'list.extendUp', title: 'Расширить выделение вверх', group: 'Плейлист', keys: ['Shift+ArrowUp'], hidden: true, enabled: listOk, run: () => L().move(-1, true) },
  { id: 'list.home', title: 'К первому треку', group: 'Плейлист', keys: ['Home'], hidden: true, enabled: listOk, run: () => L().moveEdge(false, false) },
  { id: 'list.end', title: 'К последнему треку', group: 'Плейлист', keys: ['End'], hidden: true, enabled: listOk, run: () => L().moveEdge(true, false) },
  { id: 'list.extendHome', title: 'Выделить до начала', group: 'Плейлист', keys: ['Shift+Home'], hidden: true, enabled: listOk, run: () => L().moveEdge(false, true) },
  { id: 'list.extendEnd', title: 'Выделить до конца', group: 'Плейлист', keys: ['Shift+End'], hidden: true, enabled: listOk, run: () => L().moveEdge(true, true) },
  { id: 'list.pageDown', title: 'Страница вниз', group: 'Плейлист', keys: ['PageDown'], hidden: true, enabled: listOk, run: () => L().page(1, false) },
  { id: 'list.pageUp', title: 'Страница вверх', group: 'Плейлист', keys: ['PageUp'], hidden: true, enabled: listOk, run: () => L().page(-1, false) },
]);
