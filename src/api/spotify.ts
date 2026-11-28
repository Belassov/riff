/**
 * Spotify contract (M7). Rust side: crates/riff-spotify (models in src/webapi.rs + src/lib.rs),
 * commands in src-tauri/src/spotify.rs (TS `foo` ↔ Rust `spotify_foo`), event `spotify:changed`.
 *
 * Spotify tracks are ordinary `Track`s with NEGATIVE ids (stable, mapped from their URI by the
 * backend); `path` is the `spotify:track:<id>` URI. Merge them into the library store
 * (`mergeExternalTracks`) and play them with the normal player API — the engine streams them.
 *
 * In a plain browser (`npm run dev`) a mock with fake playlists/tracks is used.
 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { Track, TrackId, Unsubscribe } from './types';
import { mockExtraTracks } from './mockExtra';
import { lower, t } from '@/i18n';

export interface SpUser { id: string; name: string; product: string | null; country: string | null; coverKey: string | null }

export type SpStreamState = 'idle' | 'connecting' | 'ready' | 'error';

export interface SpStatus {
  loggedIn: boolean;
  /** Browser login in progress (waiting for the redirect). */
  loggingIn: boolean;
  user: SpUser | null;
  /** User's own Spotify Developer app Client ID (Web API only), if set. */
  clientId: string | null;
  /** The own Client ID has been authorized (its token is used for Web API calls). */
  clientIdConnected: boolean;
  /** Preferred stream bitrate: 320 | 160 | 96. */
  bitrate: number;
  /** librespot streaming session. */
  streaming: SpStreamState;
  /** Last user-facing problem (Russian). */
  error: string | null;
}

export interface SpPlaylist { id: string; name: string; owner: string; own: boolean; description: string; coverKey: string | null; total: number; snapshotId: string | null }
export interface SpAlbum { id: string; name: string; artist: string; year: number | null; coverKey: string | null; total: number }
export interface SpArtist { id: string; name: string; coverKey: string | null }

/** List key: 'saved' | 'playlist:<id>' | 'album:<id>' | 'artist:<id>'. */
export type SpListKey = string;

export interface SpList {
  key: SpListKey;
  trackIds: TrackId[];
  /** Tracks referenced by trackIds (deduplicated). */
  tracks: Track[];
  fetchedAt: number;
  /** A background refresh is running; a `list` event follows if contents changed. */
  refreshing: boolean;
}

export interface SpSearch { query: string; trackIds: TrackId[]; tracks: Track[]; albums: SpAlbum[]; artists: SpArtist[]; playlists: SpPlaylist[] }

export type SpEvent = { kind: 'status' } | { kind: 'playlists' } | { kind: 'albums' } | { kind: 'list'; key: SpListKey };

/** Redirect URI the user must register in their own developer app (Client ID mode). */
export const SPOTIFY_CUSTOM_REDIRECT = 'http://127.0.0.1:43219/callback';

export interface SpotifyBackend {
  /**
   * Report `settings.spotifyEnabled` to the backend (at boot and on every toggle). The backend does
   * nothing Spotify-related — no token read, no session, no network — until this was called with
   * `true`; every other method rejects with «Spotify отключён» before that.
   */
  setEnabled(on: boolean): Promise<void>;
  status(): Promise<SpStatus>;
  /** Opens the system browser; resolves after the redirect (or rejects: cancelled / timeout / denied). */
  login(ownClient?: boolean): Promise<SpStatus>;
  cancelLogin(): Promise<void>;
  logout(): Promise<void>;
  setClientId(clientId: string | null): Promise<void>;
  setBitrate(kbps: number): Promise<void>;
  playlists(force?: boolean): Promise<SpPlaylist[]>;
  list(key: SpListKey, force?: boolean): Promise<SpList>;
  savedAlbums(force?: boolean): Promise<SpAlbum[]>;
  search(query: string): Promise<SpSearch>;
  tracks(ids: TrackId[]): Promise<Track[]>;
  /** Every Spotify track the backend knows (for restored queues / sessions). */
  knownTracks(): Promise<Track[]>;
  on(cb: (e: SpEvent) => void): Unsubscribe;
}

const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

function createTauriSpotify(): SpotifyBackend {
  const call = <T = void>(cmd: string, args?: Record<string, unknown>) => invoke<T>(cmd, args);
  return {
    setEnabled: (on) => call('spotify_set_enabled', { on }),
    status: () => call('spotify_status'),
    login: (ownClient = false) => call('spotify_login', { ownClient }),
    cancelLogin: () => call('spotify_cancel_login'),
    logout: () => call('spotify_logout'),
    setClientId: (clientId) => call('spotify_set_client_id', { clientId }),
    setBitrate: (kbps) => call('spotify_set_bitrate', { kbps }),
    playlists: (force = false) => call('spotify_playlists', { force }),
    list: (key, force = false) => call('spotify_list', { key, force }),
    savedAlbums: (force = false) => call('spotify_saved_albums', { force }),
    search: (query) => call('spotify_search', { query }),
    tracks: (ids) => call('spotify_tracks', { ids }),
    knownTracks: () => call('spotify_known_tracks'),
    on: (cb) => {
      let un: (() => void) | null = null; let dead = false;
      listen<SpEvent>('spotify:changed', (e) => cb(e.payload)).then((u) => { if (dead) u(); else un = u; });
      return () => { dead = true; un?.(); };
    },
  };
}

// ------------------------------------------------------------------ mock

const MOCK_SONGS: Array<[string, string, string, number, number]> = [
  // artist, title, album, year, seconds
  ['Radiohead', 'Weird Fishes / Arpeggi', 'In Rainbows', 2007, 318], ['Radiohead', 'Reckoner', 'In Rainbows', 2007, 290],
  ['Radiohead', 'Nude', 'In Rainbows', 2007, 255], ['Massive Attack', 'Teardrop', 'Mezzanine', 1998, 330],
  ['Massive Attack', 'Angel', 'Mezzanine', 1998, 379], ['Portishead', 'Roads', 'Dummy', 1994, 305],
  ['Portishead', 'Glory Box', 'Dummy', 1994, 301], ['Tame Impala', 'Let It Happen', 'Currents', 2015, 467],
  ['Tame Impala', 'The Less I Know the Better', 'Currents', 2015, 216], ['Daft Punk', 'Instant Crush', 'Random Access Memories', 2013, 337],
  ['Daft Punk', 'Get Lucky', 'Random Access Memories', 2013, 369], ['Muse', 'Hysteria', 'Absolution', 2003, 227],
  ['Muse', 'Time Is Running Out', 'Absolution', 2003, 237], ['Земфира', 'Хочешь?', 'Земфира', 1999, 240], // i18n-ok: demo data
  ['Кино', 'Группа крови', 'Группа крови', 1988, 285], ['Кино', 'Кукушка', 'Чёрный альбом', 1990, 401], // i18n-ok: demo data
  ['The Weeknd', 'Blinding Lights', 'After Hours', 2020, 200], ['Arctic Monkeys', 'Do I Wanna Know?', 'AM', 2013, 272],
  ['Arctic Monkeys', 'R U Mine?', 'AM', 2013, 201], ['Gorillaz', 'Feel Good Inc.', 'Demon Days', 2005, 222],
  ['Gorillaz', 'DARE', 'Demon Days', 2005, 245], ['Röyksopp', 'Eple', 'Melody A.M.', 2001, 220],
  ['Moderat', 'A New Error', 'Moderat', 2009, 342], ['Bonobo', 'Kerala', 'Migration', 2017, 243],
];

function createMockSpotify(): SpotifyBackend {
  const subs = new Set<(e: SpEvent) => void>();
  const emit = (e: SpEvent) => setTimeout(() => subs.forEach((f) => f(e)), 0);
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let loggedIn = false;
  try { loggedIn = localStorage.getItem('riff-mock-spotify') === '1'; } catch { /* ignore */ }
  const st: SpStatus = { loggedIn, loggingIn: false, user: null, clientId: null, clientIdConnected: false, bitrate: 320, streaming: 'idle', error: null };
  const user: SpUser = { id: 'demo', name: 'Demo', product: 'premium', country: 'KZ', coverKey: null };
  if (loggedIn) { st.user = user; st.streaming = 'ready'; }
  let loginAbort: (() => void) | null = null;

  const albumIds = new Map<string, number>();
  const tracks: Track[] = MOCK_SONGS.map(([artist, title, album, year, dur], i) => {
    if (!albumIds.has(album)) albumIds.set(album, -1000 - albumIds.size);
    return {
      id: -(i + 1), path: `spotify:track:mock${i}`, title, artist, albumArtist: artist, album, albumId: albumIds.get(album)!,
      trackNo: 1 + (i % 9), discNo: 1, year, genre: '', duration: dur, codec: 'Spotify', lossless: false, sampleRate: 44100,
      bitDepth: null, channels: 2, bitrate: 320, coverKey: null, rgTrackGain: null, rgAlbumGain: null, rgTrackPeak: null, rgAlbumPeak: null,
      playCount: 0, lastPlayed: null, addedAt: Date.now() - i * 86400_000, loved: false, missing: i === 13,
    };
  });
  for (const t of tracks) mockExtraTracks.set(t.id, t);
  const pick = (seed: number, n: number) => Array.from({ length: n }, (_, k) => tracks[(seed * 7 + k * 5) % tracks.length].id);
  const playlists: SpPlaylist[] = [
    ['Discover Weekly', 'Spotify', false, 18], ['Ночной трип', 'Demo', true, 14], ['Тренировка', 'Demo', true, 11], // i18n-ok: demo data
    ['Chill Electronica', 'Spotify', false, 20], ['Русский рок', 'Demo', true, 9], ['Release Radar', 'Spotify', false, 16], // i18n-ok: demo data
  ].map(([name, owner, own, total], i) => ({ id: `mockpl${i}`, name: name as string, owner: owner as string, own: own as boolean, description: '', coverKey: null, total: total as number, snapshotId: 's1' }));
  const lists = new Map<string, TrackId[]>(playlists.map((p, i) => [`playlist:${p.id}`, pick(i + 1, p.total)]));
  lists.set('saved', tracks.map((t) => t.id));
  const albums: SpAlbum[] = [...albumIds].map(([name, id]) => {
    const ts = tracks.filter((t) => t.albumId === id);
    lists.set(`album:mockal${-id}`, ts.map((t) => t.id));
    return { id: `mockal${-id}`, name, artist: ts[0].artist, year: ts[0].year, coverKey: null, total: ts.length };
  });
  const need = () => { if (!st.loggedIn) throw new Error(t('spotify.err.notLoggedIn')); };
  const listOf = (key: string): SpList => {
    const ids = lists.get(key) ?? (key.startsWith('artist:') ? tracks.filter((t) => `artist:${t.artist}` === key.replace('artist:mockar-', 'artist:')).map((t) => t.id) : []);
    return { key, trackIds: ids, tracks: ids.map((id) => tracks[-id - 1]), fetchedAt: Date.now(), refreshing: false };
  };
  

  return {
    setEnabled: async () => {},
    status: async () => structuredClone(st),
    login: async (ownClient = false) => {
      st.loggingIn = true; st.error = null; emit({ kind: 'status' });
      const ok = await Promise.race([wait(1500).then(() => true), new Promise<boolean>((r) => { loginAbort = () => r(false); })]);
      loginAbort = null; st.loggingIn = false;
      if (!ok) { st.error = t('spotify.err.loginCancelled'); emit({ kind: 'status' }); throw new Error(t('spotify.err.loginCancelled')); }
      if (ownClient) st.clientIdConnected = true;
      else { st.loggedIn = true; st.user = user; st.streaming = 'ready'; try { localStorage.setItem('riff-mock-spotify', '1'); } catch { /* ignore */ } }
      emit({ kind: 'status' });
      return structuredClone(st);
    },
    cancelLogin: async () => { loginAbort?.(); },
    logout: async () => {
      Object.assign(st, { loggedIn: false, user: null, clientIdConnected: false, streaming: 'idle', error: null });
      try { localStorage.removeItem('riff-mock-spotify'); } catch { /* ignore */ }
      emit({ kind: 'status' });
    },
    setClientId: async (id) => {
      const v = id?.trim() || null;
      if (v && !/^[0-9a-fA-F]{32}$/.test(v)) throw new Error(t('spotify.err.clientId'));
      st.clientId = v; st.clientIdConnected = false; emit({ kind: 'status' });
    },
    setBitrate: async (kbps) => { st.bitrate = kbps; emit({ kind: 'status' }); },
    playlists: async () => { need(); await wait(250); return structuredClone(playlists); },
    list: async (key) => { need(); await wait(300); return structuredClone(listOf(key)); },
    savedAlbums: async () => { need(); await wait(200); return structuredClone(albums); },
    search: async (query) => {
      need(); await wait(350);
      const q = lower(query.trim());
      if (!q) return { query, trackIds: [], tracks: [], albums: [], artists: [], playlists: [] };
      const ts = tracks.filter((t) => lower(`${t.title} ${t.artist} ${t.album}`).includes(q)).slice(0, 10);
      const artists = [...new Set(tracks.filter((t) => lower(t.artist).includes(q)).map((t) => t.artist))].map((name) => ({ id: `mockar-${name}`, name, coverKey: null }));
      return {
        query, trackIds: ts.map((t) => t.id), tracks: structuredClone(ts),
        albums: albums.filter((a) => lower(`${a.name} ${a.artist}`).includes(q)), artists,
        playlists: playlists.filter((p) => lower(p.name).includes(q)),
      };
    },
    tracks: async (ids) => ids.filter((id) => id < 0 && tracks[-id - 1]).map((id) => structuredClone(tracks[-id - 1])),
    knownTracks: async () => (st.loggedIn ? structuredClone(tracks) : []),
    on: (cb) => { subs.add(cb); return () => subs.delete(cb); },
  };
}

// Build-time condition (see api/index.ts): production bundles carry no Spotify mock either.
export const spotify: SpotifyBackend = !isTauri && (import.meta.env.DEV || import.meta.env.VITE_RIFF_MOCK === '1') ? createMockSpotify() : createTauriSpotify();
