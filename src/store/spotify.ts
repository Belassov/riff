/**
 * Spotify store: login status, playlists/albums, loaded lists (track ids per list key) and search.
 * Track objects themselves go into the library store (`mergeExternalTracks`), so the table rows,
 * queue, transport and right panel render Spotify tracks like local ones.
 */
import { create } from 'zustand';
import { t } from '@/i18n';
import { reportFailure } from '@/lib/fail';
import { latestRequest } from '@/lib/latestRequest';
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
  playlistsFailed: boolean;
  albums: SpAlbum[];
  albumsLoading: boolean;
  albumsFailed: boolean;
  lists: Record<string, ListState>;
  search: { query: string; result: SpSearch | null; loading: boolean; error: string | null };
  /** Names for album/artist list keys opened from search ('album:<id>' → «In Rainbows»). */
  titles: Record<string, { kind: 'album' | 'artist' | 'playlist'; name: string; sub?: string }>;
}

export const useSpotify = create<SpotifyStore>(() => ({
  status: null, playlists: [], playlistsLoading: false, playlistsFailed: false, albums: [], albumsLoading: false, albumsFailed: false, lists: {},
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

let enableCycle = 0;
const statusRequest = latestRequest();
const playlistsRequest = latestRequest();
const albumsRequest = latestRequest();
const bitrateRequest = latestRequest();

export async function refreshStatus(onFailure?: (error: unknown) => void) {
  const cycle = enableCycle;
  const latest = statusRequest.start();
  const current = () => latest() && cycle === enableCycle && useSettings.getState().spotifyEnabled;
  try {
    const status = await spotify.status();
    if (!current()) return null;
    S.setState({ status });
    return status;
  } catch (e) { if (current()) onFailure?.(e); return null; }
}

export async function loadPlaylists(force = false) {
  const current = playlistsRequest.start();
  S.setState({ playlistsLoading: true, playlistsFailed: false });
  try {
    const playlists = await spotify.playlists(force);
    if (current()) S.setState({ playlists, playlistsLoading: false });
  } catch (e) {
    if (!current()) return;
    S.setState({ playlistsLoading: false, playlistsFailed: true });
    reportFailure('spotify.failureTopics.playlists', e, () => { if (current()) return loadPlaylists(true); }, 'load');
  }
}

export async function loadAlbums(force = false) {
  const current = albumsRequest.start();
  S.setState({ albumsLoading: true, albumsFailed: false });
  try {
    const albums = await spotify.savedAlbums(force);
    if (current()) S.setState({ albums, albumsLoading: false });
  } catch (e) {
    if (!current()) return;
    S.setState({ albumsLoading: false, albumsFailed: true });
    reportFailure('spotify.failureTopics.albums', e, () => { if (current()) return loadAlbums(true); }, 'load');
  }
}

const inflight = new Map<string, Promise<void>>();
const emptyList: ListState = { ids: [], fetchedAt: 0, refreshing: false, loading: false, error: null };
/** Load a list (cached lists come back instantly; stale ones refresh in the background). */
export function loadList(key: string, force = false): Promise<void> {
  const cur = inflight.get(key); if (cur && !force) return cur;
  // The in-flight promise is the generation for this key, including after a forced refresh.
  const current = () => inflight.get(key) === p;
  const p = spotify.list(key, force).then((list) => { if (current()) applyList(list); }, (e) => {
    if (!current()) return;
    S.setState((s) => ({ lists: { ...s.lists, [key]: { ...(s.lists[key] ?? emptyList), loading: false, refreshing: false, error: msg(e) } } }));
  }).finally(() => { if (current()) inflight.delete(key); });
  inflight.set(key, p);
  S.setState((s) => ({ lists: { ...s.lists, [key]: { ...(s.lists[key] ?? emptyList), loading: true, error: null } } }));
  return p;
}

let bitrateQueue = Promise.resolve();

export function setSpotifyBitrate(kbps: number): Promise<void> {
  const latest = bitrateRequest.start();
  const cycle = enableCycle;
  const current = () => latest() && cycle === enableCycle && useSettings.getState().spotifyEnabled;
  const refresh = () => refreshStatus((e) => {
    if (current()) reportFailure('spotify.failureTopics.status', e, () => { if (current()) return refresh(); }, 'load');
  });
  const save = async () => {
    if (!current()) return;
    try { await spotify.setBitrate(kbps); }
    catch (e) {
      if (current()) reportFailure('spotify.failureTopics.quality', e, () => { if (current()) return setSpotifyBitrate(kbps); });
    }
    if (current()) void refresh();
  };
  bitrateQueue = bitrateQueue.then(save);
  return bitrateQueue;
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
  const cycle = enableCycle;
  try {
    const status = await spotify.login(ownClient);
    if (cycle !== enableCycle) return;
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
  invalidateRequests();
  S.setState({ playlists: [], playlistsLoading: false, playlistsFailed: false, albums: [], albumsLoading: false, albumsFailed: false,
    lists: {}, search: { query: '', result: null, loading: false, error: null } });
  await refreshStatus();
  toast(t('spotify.toast.loggedOut'));
}

async function afterLogin() {
  void loadPlaylists();
  void loadAlbums();
  void loadList('saved');
  try { mergeExternalTracks(await spotify.knownTracks()); } catch { /* ignore */ }
}

function invalidateRequests() {
  enableCycle++;
  statusRequest.invalidate();
  playlistsRequest.invalidate();
  albumsRequest.invalidate();
  bitrateRequest.invalidate();
  inflight.clear();
  searchSeq++;
}

export function resetSpotifyStatus() {
  invalidateRequests();
  const { lists, search } = S.getState();
  S.setState({ status: null, playlistsLoading: false, albumsLoading: false, search: { ...search, loading: false },
    lists: Object.fromEntries(Object.entries(lists).filter(([, st]) => !st.loading || st.fetchedAt > 0)
      .map(([key, st]) => [key, { ...st, loading: false, refreshing: false }])) });
}

/** Status + known tracks (so restored queues render); lists load when the view opens. */
async function loadEnabled() {
  const cycle = enableCycle;
  const st = await refreshStatus();
  if (cycle !== enableCycle) return;
  try {
    const known = await spotify.knownTracks();
    if (cycle === enableCycle && known.length) mergeExternalTracks(known);
  } catch { /* ignore */ }
  if (cycle === enableCycle && st?.loggedIn) { void loadPlaylists(); void loadAlbums(); }
}

let subscribed = false;
/** Called on enable after the backend is ready. */
export function initSpotify() {
  if (!subscribed) {
    subscribed = true;
    spotify.on((e) => {
      if (!useSettings.getState().spotifyEnabled) return;
      if (e.kind === 'status') void refreshStatus();
      else if (e.kind === 'playlists') void loadPlaylists();
      else if (e.kind === 'albums') void loadAlbums();
      else if (e.kind === 'list' && S.getState().lists[e.key]) void loadList(e.key);
    });
  }
  void loadEnabled();
}
