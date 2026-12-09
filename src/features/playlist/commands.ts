/**
 * Commands owned by the playlist feature. List keys (↑/↓, Enter, Ctrl+A, Delete…) act on the
 * mounted track list (playlist table or album page) — see trackList.ts `getActiveList()` —
 * and only when focus is in that list (or nowhere), so they never fire in the sidebar/inputs.
 */
import { enqueue, playNext, playPlaylist } from '@/actions';
import { registerCommands } from '@/commands/registry';
import { t } from '@/i18n';
import { usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { openSettings } from '@/features/overlays/settingsNav';
import { toast, useUi } from '@/store/ui';
import type { SortKey } from '@/lib/search';
import { finder, getActiveList, listFocusedStrict, listHasFocus, sorter } from './trackList';
import { copyTracks } from './trackActions';

/** No menu / modal / overlay on top (they own the keyboard then). */
const noLayer = () => { const u = useUi.getState(); return !u.menu && !u.modal && !u.overlay; };
const listOk = () => noLayer() && listHasFocus() && !!getActiveList()?.hasRows();
/** The focus is in the list and some rows are selected. */
const selOk = () => noLayer() && listFocusedStrict() && (getActiveList()?.selectedIds().length ?? 0) > 0;
/** Text selected on the page (track details, a path): Ctrl+C is the browser's copy then. */
const textSelected = () => { const s = window.getSelection?.(); return !!s && !s.isCollapsed && s.toString().trim() !== ''; };
const L = () => getActiveList()!;
const inPlaylistView = () => useSettings.getState().view === 'playlist';
const activePlaylist = () => usePlaylists.getState().byId(useUi.getState().activePlaylistId);

/** Sortable columns: key, label for the command title (`by …`), extra palette keywords. */
const SORTS: Array<[SortKey, () => string, () => string]> = [
  ['artist', () => t('playlist.cmd.byArtist'), () => t('playlist.cmd.byArtistKw')],
  ['title', () => t('playlist.cmd.byTitle'), () => t('playlist.cmd.byTitleKw')],
  ['album', () => t('playlist.cmd.byAlbum'), () => t('playlist.cmd.byAlbumKw')],
  ['year', () => t('playlist.cmd.byYear'), () => t('playlist.cmd.byYearKw')],
  ['dur', () => t('playlist.cmd.byDur'), () => t('playlist.cmd.byDurKw')],
];

/** Play the open playlist in its displayed order; `shuffle` turns shuffle on, otherwise the mode is kept. */
async function playActive(shuffle: boolean) {
  const p = activePlaylist(); if (p) await playPlaylist(p.id, shuffle || undefined);
}

registerCommands([
  {
    id: 'playlist.focusFilter', title: () => t('playlist.cmd.focusFilter'), group: 'playlist', keys: ['Ctrl+F'], keywords: () => t('playlist.cmd.focusFilterKw'),
    // Also the Spotify view (its table has the same filter field); the library has its own command.
    enabled: () => useSettings.getState().view !== 'library',
    run: () => { const el = document.querySelector<HTMLInputElement>('input[data-pl-filter]'); el?.focus(); el?.select(); },
  },
  {
    id: 'playlist.findNext', title: () => t('playlist.cmd.findNext'), group: 'playlist', keys: ['F3'], global: true, keywords: () => t('playlist.cmd.findNextKw'),
    enabled: () => inPlaylistView() && noLayer() && !!finder.current, run: () => finder.current?.(1),
  },
  {
    id: 'playlist.findPrev', title: () => t('playlist.cmd.findPrev'), group: 'playlist', keys: ['Shift+F3'], global: true, keywords: () => t('playlist.cmd.findPrevKw'),
    enabled: () => inPlaylistView() && noLayer() && !!finder.current, run: () => finder.current?.(-1),
  },
  {
    id: 'playlist.filterHighlight', title: () => t('playlist.cmd.filterHighlight'), group: 'playlist', keywords: () => t('playlist.cmd.filterHighlightKw'),
    run: () => { const s = useSettings.getState(); const on = !s.filterHighlight; s.set({ filterHighlight: on }); toast(on ? t('playlist.cmd.highlightOnToast') : t('playlist.cmd.highlightOffToast')); },
  },
  { id: 'playlist.play', title: () => t('playlist.cmd.play'), group: 'playlist', enabled: () => !!activePlaylist(), run: () => playActive(false) },
  { id: 'playlist.shufflePlay', title: () => t('playlist.cmd.shufflePlay'), group: 'playlist', enabled: () => !!activePlaylist(), run: () => playActive(true) },

  // ---- list keyboard (hidden from palette, shown in hotkeys help) ----
  { id: 'list.selectAll', title: () => t('playlist.cmd.selectAll'), group: 'playlist', keys: ['Ctrl+A'], hidden: true, enabled: listOk, run: () => L().selectAll() },
  { id: 'list.playSelected', title: () => t('playlist.cmd.playSelected'), group: 'playlist', keys: ['Enter'], hidden: true, enabled: listOk, run: () => L().playCursor() },
  {
    id: 'playlist.removeSelected', title: () => t('playlist.cmd.removeSelected'), group: 'playlist', keys: ['Delete'], hidden: true,
    enabled: () => noLayer() && listHasFocus() && !!getActiveList()?.canRemove(), run: () => L().removeSelected(),
  },
  { id: 'list.down', title: () => t('playlist.cmd.down'), group: 'playlist', keys: ['ArrowDown'], hidden: true, noHotkeys: true, enabled: listOk, run: () => L().move(1, false) },
  { id: 'list.up', title: () => t('playlist.cmd.up'), group: 'playlist', keys: ['ArrowUp'], hidden: true, noHotkeys: true, enabled: listOk, run: () => L().move(-1, false) },
  { id: 'list.extendDown', title: () => t('playlist.cmd.extendDown'), group: 'playlist', keys: ['Shift+ArrowDown'], hidden: true, noHotkeys: true, enabled: listOk, run: () => L().move(1, true) },
  { id: 'list.extendUp', title: () => t('playlist.cmd.extendUp'), group: 'playlist', keys: ['Shift+ArrowUp'], hidden: true, noHotkeys: true, enabled: listOk, run: () => L().move(-1, true) },
  { id: 'list.home', title: () => t('playlist.cmd.home'), group: 'playlist', keys: ['Home'], hidden: true, noHotkeys: true, enabled: listOk, run: () => L().moveEdge(false, false) },
  { id: 'list.end', title: () => t('playlist.cmd.end'), group: 'playlist', keys: ['End'], hidden: true, noHotkeys: true, enabled: listOk, run: () => L().moveEdge(true, false) },
  { id: 'list.extendHome', title: () => t('playlist.cmd.extendHome'), group: 'playlist', keys: ['Shift+Home'], hidden: true, noHotkeys: true, enabled: listOk, run: () => L().moveEdge(false, true) },
  { id: 'list.extendEnd', title: () => t('playlist.cmd.extendEnd'), group: 'playlist', keys: ['Shift+End'], hidden: true, noHotkeys: true, enabled: listOk, run: () => L().moveEdge(true, true) },
  { id: 'list.pageDown', title: () => t('playlist.cmd.pageDown'), group: 'playlist', keys: ['PageDown'], hidden: true, noHotkeys: true, enabled: listOk, run: () => L().page(1, false) },
  { id: 'list.pageUp', title: () => t('playlist.cmd.pageUp'), group: 'playlist', keys: ['PageUp'], hidden: true, noHotkeys: true, enabled: listOk, run: () => L().page(-1, false) },
  // Menu key / Shift+F10 while the keyboard is "nowhere" (focus on the page body — the arrows already drive the list then).
  // With the focus inside the list its own handler opens the same menu first.
  { id: 'list.menu', title: () => t('playlist.cmd.menu'), group: 'playlist', keys: ['ContextMenu', 'Shift+F10'], hidden: true, enabled: listOk, run: () => { L().menuAtCursor(); } },
  // Keyboard twin of drag-to-reorder (a normal playlist shown in its own order, no filter).
  { id: 'playlist.moveUp', title: () => t('playlist.cmd.moveUp'), group: 'playlist', keys: ['Alt+ArrowUp'], hidden: true, enabled: () => listOk() && L().canMove(), run: () => L().moveSelected(-1) },
  { id: 'playlist.moveDown', title: () => t('playlist.cmd.moveDown'), group: 'playlist', keys: ['Alt+ArrowDown'], hidden: true, enabled: () => listOk() && L().canMove(), run: () => L().moveSelected(1) },
  // Queue / copy the selection. Only with the focus inside the list (a bare letter or Ctrl+C anywhere else must not
  // act on rows the user is not looking at), and Ctrl+C leaves a real text selection to the native copy.
  { id: 'list.enqueue', title: () => t('playlist.cmd.enqueue'), group: 'playlist', keys: ['Q'], hidden: true, enabled: selOk, run: () => enqueue(L().selectedIds()) },
  { id: 'list.playNext', title: () => t('playlist.cmd.playNext'), group: 'playlist', keys: ['Shift+Q'], hidden: true, enabled: selOk, run: () => playNext(L().selectedIds()) },
  { id: 'list.copy', title: () => t('playlist.cmd.copy'), group: 'playlist', keys: ['Ctrl+C'], hidden: true, enabled: () => selOk() && !textSelected(), run: () => copyTracks(L().selectedIds(), 'names') },
  { id: 'list.copyPaths', title: () => t('playlist.cmd.copyPaths'), group: 'playlist', keys: ['Ctrl+Shift+C'], hidden: true, enabled: () => selOk() && !textSelected(), run: () => copyTracks(L().selectedIds(), 'paths') },
  {
    id: 'playlist.followPlayback', title: () => t('playlist.cmd.followPlayback'), group: 'playlist', keywords: () => t('playlist.cmd.followPlaybackKw'),
    run: () => {
      const s = useSettings.getState(); const on = !s.followPlayback; s.set({ followPlayback: on });
      toast(on ? t('playlist.cmd.followOnToast') : t('playlist.cmd.followOffToast'), { label: t('common.action.configure'), run: () => openSettings('sound') });
    },
  },

  // ---- sorting (the table header is mouse-only; these are its keyboard / palette twins) ----
  ...SORTS.map(([key, by, kw]) => ({
    id: `playlist.sort.${key}`, title: () => t('playlist.cmd.sortBy', { by: by() }), group: 'playlist' as const, noHotkeys: true, paletteSub: true, keywords: () => t('playlist.cmd.sortKw', { kw: kw() }),
    enabled: () => inPlaylistView() && !!sorter.current,
    run: () => {
      const s = sorter.current?.(key); if (!s) return;
      toast(t(!s.key ? 'playlist.cmd.sortOffToast' : s.dir === 1 ? 'playlist.cmd.sortAsc' : 'playlist.cmd.sortDesc', { by: by() }));
    },
  })),
  {
    id: 'playlist.sort.none', title: () => t('playlist.cmd.sortNone'), group: 'playlist', noHotkeys: true, paletteSub: true, keywords: () => t('playlist.cmd.sortNoneKw'),
    enabled: () => inPlaylistView() && !!sorter.current, run: () => { sorter.current?.(null); toast(t('playlist.cmd.sortNoneToast')); },
  },
]);
