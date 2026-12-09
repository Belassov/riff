/**
 * Search indexes for the palette, rebuilt lazily once per library `version` (tracks/albums/artists)
 * and per playlists list identity. Warm them on idle after boot so the first Ctrl+K is instant.
 */
import type { Album, Playlist, Track } from '@/api/types';
import { SearchIndex } from '@/lib/searchIndex';
import { useLibrary, type ArtistEntry } from '@/store/library';
import { usePlaylists } from '@/store/playlists';
import { allCommands, commandSearchText, type Command } from '@/commands/registry';
import { getLang } from '@/i18n';

let libCache: { version: number; tracks: SearchIndex<Track>; albums: SearchIndex<Album>; artists: SearchIndex<ArtistEntry> } | null = null;
export interface GenreEntry { name: string; ids: number[] }
let genreCache: { version: number; index: SearchIndex<GenreEntry> } | null = null;
let plCache: { list: Playlist[]; index: SearchIndex<Playlist> } | null = null;
let cmdCache: { n: number; lang: string; index: SearchIndex<Command> } | null = null;
let subCmdCache: { n: number; lang: string; index: SearchIndex<Command> } | null = null;

export function libraryIndexes() {
  const s = useLibrary.getState();
  if (!libCache || libCache.version !== s.version) {
    const tracks = s.allIds.map((id) => s.tracks.get(id)!).filter(Boolean);
    libCache = {
      version: s.version,
      tracks: new SearchIndex(tracks, (t) => [t.title, t.artist, t.album, t.albumArtist !== t.artist ? t.albumArtist : ''], [1, 0.85, 0.7, 0.6]),
      albums: new SearchIndex(s.albumList, (a) => [a.title, a.artist, a.year ? String(a.year) : ''], [1, 0.8, 0.5]),
      artists: new SearchIndex(s.artists, (a) => [a.name]),
    };
  }
  return libCache;
}

/** Genres of the library («Grunge» → its tracks), rebuilt with the library `version` like the other indexes. */
export function genreIndex() {
  const s = useLibrary.getState();
  if (!genreCache || genreCache.version !== s.version) {
    const by = new Map<string, number[]>();
    for (const id of s.allIds) { const g = s.tracks.get(id)?.genre.trim(); if (g) { const l = by.get(g); if (l) l.push(id); else by.set(g, [id]); } }
    genreCache = { version: s.version, index: new SearchIndex([...by].map(([name, ids]) => ({ name, ids })), (g) => [g.name]) };
  }
  return genreCache.index;
}

export function playlistIndex() {
  const list = usePlaylists.getState().list;
  if (!plCache || plCache.list !== list) plCache = { list, index: new SearchIndex(list, (p) => [p.name]) };
  return plCache.index;
}

export function commandIndex() {
  const cmds = allCommands().filter((c) => !c.hidden && !c.paletteSub);
  // Current language + English (title, keywords): an English word finds a command in every UI language.
  const lang = getLang();
  if (!cmdCache || cmdCache.n !== cmds.length || cmdCache.lang !== lang) cmdCache = { n: cmds.length, lang, index: new SearchIndex(cmds, (c) => { const s = commandSearchText(c); return [s.title, s.keywords, s.group, s.english]; }, [1, 0.7, 0.4, 0.6]) };
  return cmdCache.index;
}

/** Flat enum commands backed by a 2-step picker — surfaced only on specific leaf queries (e.g. «Мини-плеер: карточка»). */
export function subCommandIndex() {
  const cmds = allCommands().filter((c) => !c.hidden && !!c.paletteSub);
  const lang = getLang();
  if (!subCmdCache || subCmdCache.n !== cmds.length || subCmdCache.lang !== lang) subCmdCache = { n: cmds.length, lang, index: new SearchIndex(cmds, (c) => { const s = commandSearchText(c); return [s.title, s.english]; }, [1, 0.6]) };
  return subCmdCache.index;
}

/** Build indexes in idle time (call after library load and on every library change). */
export function warmSearch() {
  const idle = (window as Window & { requestIdleCallback?: (cb: () => void) => number }).requestIdleCallback ?? ((cb: () => void) => setTimeout(cb, 200));
  idle(() => { libraryIndexes(); genreIndex(); playlistIndex(); commandIndex(); });
}
