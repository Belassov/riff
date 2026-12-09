/**
 * Album grid order + card size (settings `albumSort`, `albumCardSize`) and their palette commands' actions.
 * Orders: artist = library order (artist → year → album) · year = newest first (no year last) · added = newest
 * file first · plays = most played album first (sum of its tracks' play counts) · title = A→Z. Ties keep the
 * library order. Card sizes are target widths: the grid fits as many columns as come closest to it.
 */
import type { Album, Track, TrackId } from '@/api/types';
import { t, type Key } from '@/i18n';
import { normalize } from '@/lib/search';
import { useSettings, type UiSettings } from '@/store/settings';
import { openOverlay, toast } from '@/store/ui';

export type AlbumSort = UiSettings['albumSort'];
export type CardSize = UiSettings['albumCardSize'];

export const ALBUM_SORTS: Array<[AlbumSort, Key]> = [
  ['artist', 'library.sort.artist'], ['year', 'library.sort.year'], ['added', 'library.sort.added'], ['plays', 'library.sort.plays'], ['title', 'library.sort.title'],
];
export const CARD_SIZES: Array<[CardSize, Key]> = [['s', 'library.cards.s'], ['m', 'library.cards.m'], ['l', 'library.cards.l']];
/** Target card width (cover) in px per size — far enough apart that neighbouring sizes rarely share a column count. */
export const CARD_TARGET: Record<CardSize, number> = { s: 130, m: 180, l: 250 };

/** `sort` (unknown values = library order) applied to `albums`; `reverse` flips direction. */
export function sortAlbums(albums: Album[], sort: AlbumSort, track: (id: TrackId) => Track | undefined, reverse = false): Album[] {
  if (sort !== 'year' && sort !== 'added' && sort !== 'plays' && sort !== 'title') {
    return reverse ? [...albums].reverse() : albums;
  }
  const key = new Map<Album, number | string>();
  for (const a of albums) {
    if (sort === 'year') key.set(a, a.year ?? -Infinity);
    else if (sort === 'title') key.set(a, normalize(a.title));
    else {
      let v = 0;
      for (const id of a.trackIds) { const tk = track(id); if (tk) v = sort === 'added' ? Math.max(v, tk.addedAt) : v + tk.playCount; }
      key.set(a, v);
    }
  }
  const idx = new Map(albums.map((a, i) => [a, i]));
  const asc = sort === 'title' ? !reverse : reverse;
  return [...albums].sort((a, b) => {
    const ka = key.get(a)!, kb = key.get(b)!;
    const c = typeof ka === 'string' ? (ka as string).localeCompare(kb as string) : (ka as number) - (kb as number);
    return (asc ? c : -c) || idx.get(a)! - idx.get(b)!;
  });
}

const label = (list: Array<[string, Key]>, v: string) => t(list.find(([k]) => k === v)?.[1] ?? list[0][1]);
export const sortLabel = (s: AlbumSort) => label(ALBUM_SORTS, s);
export const cardLabel = (s: CardSize) => label(CARD_SIZES, s);

export function setAlbumSort(albumSort: AlbumSort) {
  useSettings.getState().set({ albumSort });
  toast(t('library.toast.sort', { by: sortLabel(albumSort) }));
}
export function setCardSize(albumCardSize: CardSize) {
  useSettings.getState().set({ albumCardSize });
  toast(t('library.toast.cards', { size: cardLabel(albumCardSize) }), { label: t('common.action.configure'), run: () => openOverlay('layout') });
}
