/**
 * Ctrl+K «Spotify» group: instant fuzzy hits over Spotify tracks already known (loaded lists),
 * replaced by live Web API search results once they arrive (debounced, own slot so the palette
 * never changes the Spotify view's search page).
 */
import { t as tr, useT } from '@/i18n';
import { useEffect, useLayoutEffect, useMemo } from 'react';
import { create } from 'zustand';
import type { Track, TrackId } from '@/api/types';
import { spotify, type SpSearch } from '@/api/spotify';
import * as A from '@/actions';
import { formatTime, tracksWord } from '@/lib/format';
import { SearchIndex } from '@/lib/searchIndex';
import { mergeExternalTracks, useLibrary } from '@/store/library';
import { spSourceId, useSpotify } from '@/store/spotify';
import { closeOverlay } from '@/store/ui';
import { nameList, openSpotifyList, playSpotifyList } from './actions';

type Mods = { shift: boolean; ctrl: boolean };
export interface PaletteItem {
  key: string; primary: string; secondary: string; right: string;
  thumb: { kind: 'cover'; coverKey: string | null; artist: string; album: string };
  run: (m: Mods) => void;
}
export interface SpotifyPaletteResults { query: string; items: PaletteItem[] }

const usePaletteSpotify = create<{ query: string; result: SpSearch | null }>(() => ({ query: '', result: null }));

let seq = 0;
/** Debounced live search for the palette query (no-op when logged out). */
function useSpotifyPaletteSearch(query: string, loggedIn: boolean) {
  useEffect(() => {
    const q = query.trim();
    if (!loggedIn || q.length < 2) return;
    if (usePaletteSpotify.getState().query === q) return;
    const my = ++seq;
    const t = setTimeout(() => {
      spotify.search(q).then((result) => {
        if (my !== seq) return;
        mergeExternalTracks(result.tracks);
        usePaletteSpotify.setState({ query: q, result });
      }, () => { /* offline / rate limited: keep the local hits */ });
    }, 350);
    return () => { seq++; clearTimeout(t); };
  }, [query, loggedIn]);
}

/** Supply optional results without suspending the palette input or its local search. */
export function SpotifyPaletteSource({ query, onResults }: { query: string; onResults: (results: SpotifyPaletteResults) => void }) {
  const loggedIn = useSpotify((s) => !!s.status?.loggedIn);
  const live = usePaletteSpotify((s) => s.result);
  const version = useLibrary((s) => s.version);
  const t = useT();
  useSpotifyPaletteSearch(query, loggedIn);
  const items = useMemo(() => spotifyPaletteItems(query), [query, loggedIn, live, version, t]);
  useLayoutEffect(() => { onResults({ query, items }); }, [onResults, query, items]);
  return null;
}

let idx: { version: number; index: SearchIndex<Track> } | null = null;
function knownIndex() {
  const s = useLibrary.getState();
  if (!idx || idx.version !== s.version) {
    const list: Track[] = [];
    for (const t of s.tracks.values()) if (t.id < 0) list.push(t);
    idx = { version: s.version, index: new SearchIndex(list, (t) => [t.title, t.artist, t.album], [1, 0.85, 0.7]) };
  }
  return idx.index;
}

const close = () => closeOverlay();

function trackItem(t: Track, all: TrackId[]): PaletteItem {
  return {
    key: `sp-t${t.id}`, primary: t.title, secondary: `${t.artist} — ${t.album} · Spotify`, right: formatTime(t.duration),
    thumb: { kind: 'cover', coverKey: t.coverKey, artist: t.artist, album: t.album },
    run: ({ ctrl }) => {
      close();
      if (ctrl) { void A.enqueue([t.id]); return; }
      const i = Math.max(0, all.indexOf(t.id));
      void A.playTracks(all.length ? all : [t.id], i, spSourceId('search'), tr('spotify.list.search'));
    },
  };
}

/** Items for the palette's «Spotify» group (empty when logged out or no query). */
function spotifyPaletteItems(query: string): PaletteItem[] {
  const q = query.trim();
  if (!q || !useSpotify.getState().status?.loggedIn) return [];
  const live = usePaletteSpotify.getState();
  const lib = useLibrary.getState();
  if (live.result && live.query === q) {
    const r = live.result;
    const tracks = r.trackIds.map((id) => lib.tracks.get(id)).filter((t): t is Track => !!t);
    const items = tracks.slice(0, 5).map((t) => trackItem(t, r.trackIds));
    for (const a of r.albums.slice(0, 2)) {
      const k = `album:${a.id}`;
      items.push({
        key: `sp-a${a.id}`, primary: a.name, secondary: tr('spotify.palette.album', { artist: a.artist, year: a.year ? ` · ${a.year}` : '' }), right: a.total ? tracksWord(a.total) : '',
        thumb: { kind: 'cover', coverKey: a.coverKey, artist: a.artist, album: a.name },
        run: ({ shift, ctrl }) => { close(); nameList(k, 'album', a.name, a.artist); if (shift || ctrl) void playSpotifyList(k); else openSpotifyList(k); },
      });
    }
    for (const p of r.playlists.slice(0, 2)) {
      const k = `playlist:${p.id}`;
      items.push({
        key: `sp-p${p.id}`, primary: p.name, secondary: tr('spotify.palette.playlist', { owner: p.owner }), right: p.total ? tracksWord(p.total) : '',
        thumb: { kind: 'cover', coverKey: p.coverKey, artist: p.owner, album: p.name },
        run: ({ shift, ctrl }) => { close(); nameList(k, 'playlist', p.name); if (shift || ctrl) void playSpotifyList(k); else openSpotifyList(k); },
      });
    }
    return items;
  }
  const hits = knownIndex().search(q, 5).map((h) => h.item);
  return hits.map((t) => trackItem(t, hits.map((h) => h.id)));
}
