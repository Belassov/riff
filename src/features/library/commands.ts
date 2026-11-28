/** Commands owned by the library feature. */
import { enqueue, playTracks } from '@/actions';
import { registerCommands } from '@/commands/registry';
import { useLibrary } from '@/store/library';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';

const inLibrary = () => useSettings.getState().view === 'library';
const openAlbum = () => { const id = useUi.getState().library.albumId; return id != null ? useLibrary.getState().albums.get(id) : undefined; };

registerCommands([
  {
    id: 'library.focusFilter', title: 'Фильтр альбомов', group: 'Библиотека', keys: ['Ctrl+F'], keywords: 'найти поиск filter',
    // On an album page: back to the grid (same artist) and into its filter — Ctrl+F is never a dead key here.
    enabled: inLibrary,
    run: () => {
      const focus = () => { const el = document.querySelector<HTMLInputElement>('input[data-lib-filter]'); el?.focus(); el?.select(); return !!el; };
      const l = useUi.getState().library;
      if (l.albumId == null) { focus(); return; }
      useUi.setState({ library: { artist: l.artist, albumId: null } });
      let n = 0; const retry = () => { if (!focus() && ++n < 10) requestAnimationFrame(retry); };
      requestAnimationFrame(retry);
    },
  },
  {
    id: 'library.back', title: 'Библиотека: назад', group: 'Библиотека', keys: ['Backspace', 'Alt+ArrowLeft'],
    enabled: () => { const l = useUi.getState().library; return inLibrary() && (l.albumId != null || l.artist != null); },
    run: () => {
      const l = useUi.getState().library;
      useUi.setState({ library: l.albumId != null ? { artist: l.artist, albumId: null } : { artist: null, albumId: null } });
    },
  },
  {
    id: 'library.playAlbum', title: 'Слушать открытый альбом', group: 'Библиотека',
    enabled: () => inLibrary() && !!openAlbum(),
    run: () => { const a = openAlbum(); if (a) void playTracks(a.trackIds, 0, `album:${a.id}`, a.title); },
  },
  {
    id: 'library.enqueueAlbum', title: 'Открытый альбом в очередь', group: 'Библиотека',
    enabled: () => inLibrary() && !!openAlbum(),
    run: () => { const a = openAlbum(); if (a) void enqueue(a.trackIds); },
  },
]);
