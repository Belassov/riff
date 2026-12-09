/** Commands owned by the library feature. */
import { t } from '@/i18n';
import { enqueue, playTracks } from '@/actions';
import { registerCommands, type Command } from '@/commands/registry';
import { useLibrary } from '@/store/library';
import { useSettings } from '@/store/settings';
import { openAlbumEq, useUi } from '@/store/ui';
import { ALBUM_SORTS, CARD_SIZES, setAlbumSort, setCardSize } from './albumSort';
import { parentFolder } from './BrowseModes';
import { enqueueArtist, playArtist, playArtistRadio, playShuffled } from './libActions';

const inLibrary = () => useSettings.getState().view === 'library';
const openAlbum = () => { const id = useUi.getState().library.albumId; return id != null ? useLibrary.getState().albums.get(id) : undefined; };
/** Artist whose page is shown (library view, an artist chosen, no album open). */
const openArtistName = () => { const l = useUi.getState().library; return inLibrary() && l.albumId == null ? l.artist : null; };

registerCommands([
  {
    id: 'library.focusFilter', title: () => t('library.cmd.focusFilter'), group: 'library', keys: ['Ctrl+F'], keywords: () => t('library.cmd.focusFilterKw'),
    // Reuse the artist's grid when it offers a filter. A one-album artist searches the full library.
    enabled: inLibrary,
    run: () => {
      const focus = () => { const el = document.querySelector<HTMLInputElement>('input[data-lib-filter]'); el?.focus(); el?.select(); return !!el; };
      const l = useUi.getState().library;
      if (l.albumId == null && focus()) return;
      const artist = useLibrary.getState().artists.find((a) => a.name === l.artist);
      useUi.setState({ library: { artist: artist && artist.albumIds.length > 1 ? artist.name : null, albumId: null } });
      let n = 0; const retry = () => { if (!focus() && ++n < 10) requestAnimationFrame(retry); };
      requestAnimationFrame(retry);
    },
  },
  {
    id: 'library.back', title: () => t('library.cmd.back'), group: 'library', keys: ['Backspace', 'Alt+ArrowLeft'],
    enabled: () => {
      const l = useUi.getState().library;
      if (!inLibrary()) return false;
      if (l.mode === 'genres') return !!l.genre;
      if (l.mode === 'folders') return !!l.folder && parentFolder(l.folder, useLibrary.getState().roots) !== null;
      return l.albumId != null || l.artist != null;
    },
    run: () => {
      const l = useUi.getState().library;
      if (l.mode === 'genres') {
        useUi.setState({ library: { mode: 'genres', artist: null, albumId: null, genre: null } });
        return;
      }
      if (l.mode === 'folders') {
        const up = parentFolder(l.folder ?? null, useLibrary.getState().roots);
        useUi.setState({ library: { mode: 'folders', artist: null, albumId: null, folder: up } });
        return;
      }
      useUi.setState({ library: l.albumId != null ? { artist: l.artist, albumId: null } : { artist: null, albumId: null } });
    },
  },
  {
    id: 'library.playAlbum', title: () => t('library.cmd.playAlbum'), group: 'library',
    enabled: () => inLibrary() && !!openAlbum(),
    run: () => { const a = openAlbum(); if (a) void playTracks(a.trackIds, 0, `album:${a.id}`, a.title); },
  },
  {
    id: 'library.shuffleAlbum', title: () => t('library.cmd.shuffleAlbum'), group: 'library',
    enabled: () => inLibrary() && !!openAlbum(),
    run: () => { const a = openAlbum(); if (a) void playShuffled(a.trackIds, `album:${a.id}`, a.title); },
  },
  {
    id: 'library.enqueueAlbum', title: () => t('library.cmd.enqueueAlbum'), group: 'library',
    enabled: () => inLibrary() && !!openAlbum(),
    run: () => { const a = openAlbum(); if (a) void enqueue(a.trackIds); },
  },
  {
    id: 'library.albumAutoEq', title: () => t('library.cmd.albumAutoEq'), group: 'sound', keywords: () => t('overlays.cmd.albumAutoEqKw'),
    enabled: () => inLibrary() && !!openAlbum(),
    run: () => { const a = openAlbum(); if (a) openAlbumEq(a.id); },
  },
  // the open artist page (the grid of one artist, no album open)
  {
    id: 'library.playArtist', title: () => t('library.cmd.playArtist'), group: 'library', keywords: () => t('library.cmd.artistKw'),
    enabled: () => openArtistName() != null, run: () => { const a = openArtistName(); if (a != null) void playArtist(a); },
  },
  {
    id: 'library.shuffleArtist', title: () => t('library.cmd.shuffleArtist'), group: 'library', keywords: () => t('library.cmd.artistKw'),
    enabled: () => openArtistName() != null, run: () => { const a = openArtistName(); if (a != null) void playArtist(a, true); },
  },
  {
    id: 'library.enqueueArtist', title: () => t('library.cmd.enqueueArtist'), group: 'library', keywords: () => t('library.cmd.artistKw'),
    enabled: () => openArtistName() != null, run: () => { const a = openArtistName(); if (a != null) void enqueueArtist(a); },
  },
  {
    id: 'library.artistRadio', title: () => t('library.cmd.artistRadio'), group: 'library', keywords: () => t('library.cmd.artistKw'),
    enabled: () => openArtistName() != null, run: () => { const a = openArtistName(); if (a != null) void playArtistRadio(a); },
  },
  // album grid order / card size (the size's home is «Оформление»)
  ...ALBUM_SORTS.map(([k, l]): Command => ({
    id: `library.sort.${k}`, title: () => t('library.cmd.sortAlbums', { by: t(l) }), group: 'library', noHotkeys: true, paletteSub: true, keywords: () => t('library.cmd.sortAlbumsKw'),
    run: () => setAlbumSort(k),
  })),
  ...CARD_SIZES.map(([k, l]): Command => ({
    id: `library.cards.${k}`, title: () => t('library.cmd.cardSize', { size: t(l) }), group: 'library', noHotkeys: true, paletteSub: true, keywords: () => t('library.cmd.cardSizeKw'),
    run: () => setCardSize(k),
  })),
]);
