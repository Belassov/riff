/**
 * Commands owned by the sidebar feature: rename / delete playlist, and keyboard navigation of the
 * list while it has focus (↑/↓ open the previous/next playlist, Enter moves focus to the track table).
 */
import { deletePlaylist, openPlaylist, renamePlaylist } from '@/actions';
import { registerCommands } from '@/commands/registry';
import { t } from '@/i18n';
import { savePlaylistOrder, usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';

/**
 * The keyboard is on a playlist item. Not merely «somewhere in the sidebar»: the «+» button and the «Статистика»
 * link live there too, and Enter / Delete / arrows pressed on them must reach those buttons (Enter on «+» used
 * to jump to the track table instead of opening the «Создать» menu).
 */
const sidebarFocused = () => !!document.activeElement?.closest('.sb [data-pid]');
/** Focused sidebar item, else the open playlist (when the playlist view is shown). */
function targetId(): string | null {
  const focused = (document.activeElement?.closest('.sb [data-pid]') as HTMLElement | null)?.dataset.pid;
  if (focused) return focused;
  return useSettings.getState().view === 'playlist' ? useUi.getState().activePlaylistId : null;
}
/** Built-in auto playlists can be neither renamed nor deleted (the context menu doesn't offer it either). */
const BUILTIN_RULES = new Set(['all', 'hires', 'recent', 'most-played', 'loved']);
const editable = (id: string | null) => { const p = id ? usePlaylists.getState().byId(id) : undefined; return !!p && (p.kind === 'normal' || !BUILTIN_RULES.has(p.rule ?? '')); };
const noLayer = () => { const u = useUi.getState(); return !u.menu && !u.modal && !u.overlay; };

/** Open the playlist `delta` steps away from the focused one and move focus onto its item. */
function step(delta: number) {
  const list = usePlaylists.getState().list; const cur = targetId();
  const i = Math.max(0, Math.min(list.length - 1, list.findIndex((p) => p.id === cur) + delta));
  const id = list[i]?.id; if (!id) return;
  openPlaylist(id);
  const el = document.querySelector<HTMLElement>(`.sb [data-pid="${CSS.escape(id)}"]`);
  el?.focus(); el?.scrollIntoView({ block: 'nearest' });
}

/** «Все треки» is pinned first: nothing moves above it, and it does not move. */
const FIXED_FIRST = 'all';
/** The focused playlist can go one step up / down in the sidebar order (the keyboard twin of dragging it). */
function canShift(delta: number): boolean {
  if (!noLayer() || !sidebarFocused()) return false;
  const list = usePlaylists.getState().list, i = list.findIndex((p) => p.id === targetId()), to = i + delta;
  return i >= 0 && list[i].id !== FIXED_FIRST && to >= 0 && to < list.length && list[to].id !== FIXED_FIRST;
}
function shift(delta: number) {
  if (!canShift(delta)) return;
  const list = usePlaylists.getState().list, id = targetId()!, i = list.findIndex((p) => p.id === id);
  const next = [...list]; next.splice(i, 1); next.splice(i + delta, 0, list[i]);
  usePlaylists.setState({ list: next });
  void savePlaylistOrder(next.map((p) => p.id));
  // the item's element moved in the DOM: keep the keyboard on it
  requestAnimationFrame(() => { const el = document.querySelector<HTMLElement>(`.sb [data-pid="${CSS.escape(id)}"]`); el?.focus(); el?.scrollIntoView({ block: 'nearest' }); });
}

registerCommands([
  { id: 'sidebar.moveUp', title: () => t('sidebar.cmd.moveUp'), group: 'playlist', keys: ['Alt+ArrowUp'], hidden: true, enabled: () => canShift(-1), run: () => shift(-1) },
  { id: 'sidebar.moveDown', title: () => t('sidebar.cmd.moveDown'), group: 'playlist', keys: ['Alt+ArrowDown'], hidden: true, enabled: () => canShift(1), run: () => shift(1) },
  {
    id: 'playlist.rename', title: () => t('sidebar.cmd.rename'), group: 'playlist', keys: ['F2'],
    enabled: () => editable(targetId()), run: () => { const id = targetId(); if (id) void renamePlaylist(id); },
  },
  {
    id: 'playlist.delete', title: () => t('sidebar.cmd.delete'), group: 'playlist',
    enabled: () => editable(targetId()),
    run: () => { const id = targetId(); if (id) void deletePlaylist(id); },
  },
  {
    // Delete key only when the sidebar has focus (in the table Delete removes tracks instead).
    id: 'playlist.deleteKey', title: () => t('sidebar.cmd.deleteKey'), group: 'playlist', keys: ['Delete'], hidden: true,
    enabled: () => sidebarFocused() && editable(targetId()),
    run: () => { const id = targetId(); if (id) void deletePlaylist(id); },
  },
  { id: 'sidebar.next', title: () => t('sidebar.cmd.next'), group: 'playlist', keys: ['ArrowDown'], hidden: true, noHotkeys: true, enabled: () => noLayer() && sidebarFocused(), run: () => step(1) },
  { id: 'sidebar.prev', title: () => t('sidebar.cmd.prev'), group: 'playlist', keys: ['ArrowUp'], hidden: true, noHotkeys: true, enabled: () => noLayer() && sidebarFocused(), run: () => step(-1) },
  {
    id: 'sidebar.toTable', title: () => t('sidebar.cmd.toTable'), group: 'playlist', keys: ['Enter'], hidden: true, noHotkeys: true,
    enabled: () => noLayer() && sidebarFocused() && useSettings.getState().view === 'playlist',
    run: () => document.querySelector<HTMLElement>('.tt-scroll')?.focus(),
  },
]);
