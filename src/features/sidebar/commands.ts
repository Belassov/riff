/** Commands owned by the sidebar feature (rename / delete playlist). */
import { deletePlaylist, renamePlaylist } from '@/actions';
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
const exists = (id: string | null) => !!id && !!usePlaylists.getState().byId(id);

registerCommands([
  {
    id: 'playlist.rename', title: 'Переименовать плейлист', group: 'Плейлист', keys: ['F2'],
    enabled: () => exists(targetId()), run: () => { const id = targetId(); if (id) void renamePlaylist(id); },
  },
  {
    id: 'playlist.delete', title: 'Удалить плейлист', group: 'Плейлист',
    enabled: () => { const id = targetId(); return exists(id) && id !== 'all'; },
    run: () => { const id = targetId(); if (id) void deletePlaylist(id); },
  },
  {
    // Delete key only when the sidebar has focus (in the table Delete removes tracks instead).
    id: 'playlist.deleteKey', title: 'Удалить плейлист (в списке плейлистов)', group: 'Плейлист', keys: ['Delete'], hidden: true,
    enabled: () => { const id = targetId(); return sidebarFocused() && exists(id) && id !== 'all'; },
    run: () => { const id = targetId(); if (id) void deletePlaylist(id); },
  },
]);
