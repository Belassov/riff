/**
 * Spotify store: login status, playlists/albums, loaded lists (track ids per list key) and search.
 * Track objects themselves go into the library store (`mergeExternalTracks`), so the table rows,
 * queue, transport and right panel render Spotify tracks like local ones.
 */
import { create } from 'zustand';
import { t } from '@/i18n';
import type { TrackId } from '@/api/types';
import { spotify, type SpAlbum, type SpList, type SpPlaylist, type SpSearch, type SpStatus } from '@/api/spotify';
import { mergeExternalTracks } from '@/store/library';
import { useSettings } from '@/store/settings';
import { toast } from '@/store/ui';

export interface ListState { ids: TrackId[]; loading: boolean; error: string | null; fetchedAt: number; refreshing: boolean }

interface SpotifyStore {
  status: SpStatus | null;
  playlists: SpPlaylist[];
  playlistsLoading: boolean;
  albums: SpAlbum[];
  albumsLoading: boolean;
  lists: Record<string, ListState>;
  search: { query: string; result: SpSearch | null; loading: boolean; error: string | null };
  /** Names for album/artist list keys opened from search ('album:<id>' → «In Rainbows»). */
  titles: Record<string, { kind: 'album' | 'artist' | 'playlist'; name: string; sub?: string }>;
}

export const useSpotify = create<SpotifyStore>(() => ({
  status: null, playlists: [], playlistsLoading: false, albums: [], albumsLoading: false, lists: {},
  search: { query: '', result: null, loading: false, error: null }, titles: {},
}));

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const S = useSpotify;

export const isSpotifyId = (id: TrackId) => id < 0;
/** PlayContext.sourceId of a Spotify list. */
export const spSourceId = (key: string) => `sp:${key}`;

function applyList(l: SpList) {
  mergeExternalTracks(l.tracks);
  S.setState((s) => ({ lists: { ...s.lists, [l.key]: { ids: l.trackIds, loading: false, error: null, fetchedAt: l.fetchedAt, refreshing: l.refreshing } } }));
}

export async function refreshStatus() {
  try { const status = await spotify.status(); S.setState({ status }); return status; } catch { return null; }
}

export async function loadPlaylists(force = false) {
  S.setState({ playlistsLoading: true });
  try { S.setState({ playlists: await spotify.playlists(force), playlistsLoading: false }); }
  catch (e) { S.setState({ playlistsLoading: false }); if (force) toast(msg(e)); }
}

export async function loadAlbums(force = false) {
  S.setState({ albumsLoading: true });
  try { S.setState({ albums: await spotify.savedAlbums(force), albumsLoading: false }); }
  catch (e) { S.setState({ albumsLoading: false }); if (force) toast(msg(e)); }
}

const inflight = new Map<string, Promise<void>>();
/** Load a list (cached lists come back instantly; stale ones refresh in the background). */
export function loadList(key: string, force = false): Promise<void> {
  const cur = inflight.get(key); if (cur && !force) return cur;
  S.setState((s) => ({ lists: { ...s.lists, [key]: { ...(s.lists[key] ?? { ids: [], fetchedAt: 0, refreshing: false }), loading: true, error: null } } }));
  const p = spotify.list(key, force).then(applyList, (e) => {
    S.setState((s) => ({ lists: { ...s.lists, [key]: { ...(s.lists[key] ?? { ids: [], fetchedAt: 0, refreshing: false }), loading: false, error: msg(e) } } }));
  }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

let searchSeq = 0;
export async function runSearch(query: string) {
  const q = query.trim();
  const seq = ++searchSeq;
  if (!q) { S.setState({ search: { query: '', result: null, loading: false, error: null } }); return; }
  S.setState((s) => ({ search: { ...s.search, query: q, loading: true, error: null } }));
  try {
    const result = await spotify.search(q);
    if (seq !== searchSeq) return;
    mergeExternalTracks(result.tracks);
    S.setState({ search: { query: q, result, loading: false, error: null } });
  } catch (e) {
    if (seq === searchSeq) S.setState((s) => ({ search: { ...s.search, loading: false, error: msg(e) } }));
  }
}

export async function login(ownClient = false) {
  try {
    const status = await spotify.login(ownClient);
    S.setState({ status });
    if (!ownClient) { toast(status.user ? t('spotify.toast.loggedInAs', { name: status.user.name }) : t('spotify.toast.loggedIn')); void afterLogin(); }
    else toast(t('spotify.toast.ownClient'));
  } catch (e) {
    await refreshStatus();
    const m = msg(e); if (m !== t('spotify.err.loginCancelled')) toast(m);
  }
}

export async function logout() {
  await spotify.logout();
  S.setState({ playlists: [], albums: [], lists: {}, search: { query: '', result: null, loading: false, error: null } });
  await refreshStatus();
  toast(t('spotify.toast.loggedOut'));
}

async function afterLogin() {
  void loadPlaylists();
  void loadAlbums();
  void loadList('saved');
  try { mergeExternalTracks(await spotify.knownTracks()); } catch { /* ignore */ }
}

/**
 * The backend follows `settings.spotifyEnabled`: it stays completely inert (no token read, no
 * session, no network) until told the switch is on. Reported once the settings are loaded — also
 * when it is OFF, so a backend that remembers «on» from an earlier run is corrected — and on
 * every toggle. Calls are chained, so the backend always ends up with the latest value.
 */
let started = false;
let reported: boolean | null = null;
let reporting: Promise<void> = Promise.resolve();
function syncEnabled(): Promise<void> {
  const { loaded, spotifyEnabled: on } = useSettings.getState();
  if (loaded && on !== reported) {
    reported = on;
    reporting = reporting.then(() => spotify.setEnabled(on)).catch(() => { reported = null; });
    if (!on) S.setState({ status: null });
    else if (started) void reporting.then(loadEnabled); // switched back on in this run
  }
  return reporting;
}
useSettings.subscribe(() => { void syncEnabled(); });

/** Status + known tracks (so restored queues render); lists load when the view opens. */
async function loadEnabled() {
  const st = await refreshStatus();
  try { const known = await spotify.knownTracks(); if (known.length) mergeExternalTracks(known); } catch { /* ignore */ }
  if (st?.loggedIn) { void loadPlaylists(); void loadAlbums(); }
}

/** Called when Spotify mode is on (boot or first toggle): enable the backend, subscribe, load. */
export async function initSpotify() {
  if (started) return; started = true;
  spotify.on((e) => {
    if (!useSettings.getState().spotifyEnabled) return;
    if (e.kind === 'status') void refreshStatus();
    else if (e.kind === 'playlists') void loadPlaylists();
    else if (e.kind === 'albums') void loadAlbums();
    else if (e.kind === 'list' && S.getState().lists[e.key]) void loadList(e.key);
  });
  await syncEnabled(); // the backend must be switched on before anything else is asked of it
  await loadEnabled();
}
