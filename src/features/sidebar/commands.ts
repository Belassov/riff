/**
 * Commands owned by the sidebar feature: rename / delete playlist, and keyboard navigation of the
 * list while it has focus (↑/↓ open the previous/next playlist, Enter moves focus to the track table).
 */
import { deletePlaylist, openPlaylist, renamePlaylist } from '@/actions';
import { registerCommands } from '@/commands/registry';
import { usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';

const sidebarFocused = () => !!document.activeElement?.closest('.sb');
/** Focused sidebar item, else the open playlist (when the playlist view is shown). */
function targetId(): string | null {
  const focused = (document.activeElement?.closest('[data-pid]') as HTMLElement | null)?.dataset.pid;
  if (focused && sidebarFocused()) return focused;
  return useSettings.getState().view === 'playlist' ? useUi.getState().activePlaylistId : null;
}
/** Built-in auto playlists can be neither renamed nor deleted (the context menu doesn't offer it either). */
const BUILTIN_RULES = new Set(['all', 'hires', 'recent', 'most-played', 'loved', 'forgotten']);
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

registerCommands([
  {
    id: 'playlist.rename', title: 'Переименовать плейлист', group: 'Плейлист', keys: ['F2'],
    enabled: () => editable(targetId()), run: () => { const id = targetId(); if (id) void renamePlaylist(id); },
  },
  {
    id: 'playlist.delete', title: 'Удалить плейлист', group: 'Плейлист',
    enabled: () => editable(targetId()),
    run: () => { const id = targetId(); if (id) void deletePlaylist(id); },
  },
  {
    // Delete key only when the sidebar has focus (in the table Delete removes tracks instead).
    id: 'playlist.deleteKey', title: 'Удалить плейлист (в списке плейлистов)', group: 'Плейлист', keys: ['Delete'], hidden: true,
    enabled: () => sidebarFocused() && editable(targetId()),
    run: () => { const id = targetId(); if (id) void deletePlaylist(id); },
  },
  { id: 'sidebar.next', title: 'Следующий плейлист', group: 'Плейлист', keys: ['ArrowDown'], hidden: true, enabled: () => noLayer() && sidebarFocused(), run: () => step(1) },
  { id: 'sidebar.prev', title: 'Предыдущий плейлист', group: 'Плейлист', keys: ['ArrowUp'], hidden: true, enabled: () => noLayer() && sidebarFocused(), run: () => step(-1) },
  {
    id: 'sidebar.toTable', title: 'К списку треков', group: 'Плейлист', keys: ['Enter'], hidden: true,
    enabled: () => noLayer() && sidebarFocused() && useSettings.getState().view === 'playlist',
    run: () => document.querySelector<HTMLElement>('.tt-scroll')?.focus(),
  },
]);
