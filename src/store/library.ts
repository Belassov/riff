/**
 * Library store: all tracks/albums in memory (≈10k tracks is tiny). Indexed for O(1) lookups.
 *
 * `apply(snapshot)` is called for every `library:changed` event (the backend re-sends the whole
 * library: after a scan, a play-count bump, a ♥ …). It keeps the previous Track / Album objects
 * when their fields are unchanged, so
 *   - rows (`useLibrary(s => s.tracks.get(id))`) re-render only for tracks that really changed,
 *   - per-Track WeakMap caches (search haystacks, sort keys, badges) survive,
 *   - an identical snapshot is a no-op (no `version` bump → nothing downstream recomputes).
 * Play statistics (playCount / lastPlayed, bumped on every track start) bump only `statsVersion`:
 * only the «Часто играю» / «Давно не играл» auto playlists depend on them, so a track change does not
 * re-filter tables, rebuild search indexes or recompute every sidebar mosaic.
 */
import { create } from 'zustand';
import { api } from '@/api';
import { intlLocale } from '@/i18n';
import type { Album, AlbumId, LibrarySnapshot, ScanProgress, Track, TrackId } from '@/api/types';

export interface ArtistEntry { name: string; albumIds: AlbumId[]; }

interface LibraryStore {
  loaded: boolean;
  tracks: Map<TrackId, Track>;
  /** All track ids in library order (artist → year → album → disc/track). */
  allIds: TrackId[];
  albums: Map<AlbumId, Album>;
  albumList: Album[];
  artists: ArtistEntry[];
  roots: string[];
  scan: ScanProgress;
  /** Bumped on every effective change except play statistics; use as memo dependency. */
  version: number;
  /** Bumped when only play statistics (playCount / lastPlayed) changed. */
  statsVersion: number;
  /**
   * Bumped when only computed ReplayGain values changed (the background analysis sends `library:patch` once per
   * album, up to 3 a second, for as long as a pass runs). Nothing about lists, sorting, search or smart rules
   * depends on them, so `version` stays put — otherwise every album re-sorted the open playlist, rebuilt the
   * palette index and re-fetched statistics / duplicates. Only aggregates over the gains listen to this.
   */
  gainVersion: number;
  apply(snapshot: LibrarySnapshot): void;
  load(): Promise<void>;
}

let collatorLang = '';
let collatorInst: Intl.Collator | null = null;
const collator = {
  compare(a: string, b: string): number {
    const l = intlLocale();
    if (!collatorInst || collatorLang !== l) { collatorLang = l; collatorInst = new Intl.Collator(l, { sensitivity: 'base', numeric: true }); }
    return collatorInst.compare(a, b);
  },
};

/** Track fields that change on playback (not tags / files). */
const STATS: ReadonlySet<string> = new Set(['playCount', 'lastPlayed']);
/** Track fields the background analysis fills in (computed ReplayGain). */
const GAINS: ReadonlySet<string> = new Set(['rgTrackGain', 'rgAlbumGain', 'rgTrackPeak', 'rgAlbumPeak']);
/** Neither changes what a list contains or how it is ordered. */
const QUIET: ReadonlySet<string> = new Set([...STATS, ...GAINS]);

/** Field-wise equality for flat JSON records (Track / Album fields are primitives or id arrays). */
function sameRecord(a: object, b: object, skip?: ReadonlySet<string>): boolean {
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
  for (const k in y) {
    if (skip?.has(k)) continue;
    const u = x[k], v = y[k];
    if (u === v) continue;
    if (Array.isArray(u) && Array.isArray(v) && sameArray(u, v)) continue;
    return false;
  }
  for (const k in x) if (!(k in y)) return false;
  return true;
}
const sameArray = (a: readonly unknown[], b: readonly unknown[]) => a === b || (a.length === b.length && a.every((x, i) => x === b[i]));

/** Tracks from outside the local library (Spotify: negative ids). Survive every `apply`. */
const external = new Map<TrackId, Track>();

export const useLibrary = create<LibraryStore>((set, get) => ({
  loaded: false,
  tracks: new Map(), allIds: [], albums: new Map(), albumList: [], artists: [], roots: [],
  scan: { phase: 'idle', done: 0, total: 0, currentPath: null },
  version: 0, statsVersion: 0, gainVersion: 0,
  apply(s) {
    const prev = get();
    // ---- tracks: reuse unchanged objects ----
    let tracksChanged = !prev.loaded || s.tracks.length + external.size !== prev.tracks.size, statsChanged = false;
    const tracks = new Map<TrackId, Track>();
    for (const t of s.tracks) {
      const old = prev.tracks.get(t.id);
      if (old && sameRecord(old, t)) { tracks.set(t.id, old); continue; }
      tracks.set(t.id, t);
      if (old && sameRecord(old, t, STATS)) statsChanged = true; else tracksChanged = true;
    }
    for (const [id, t] of external) tracks.set(id, t);
    // ---- albums: reuse unchanged objects; re-sort only when the album set/fields changed ----
    let albumsChanged = !prev.loaded || s.albums.length !== prev.albums.size;
    const fresh: Album[] = s.albums.map((a) => {
      const old = prev.albums.get(a.id);
      if (old && sameRecord(old, a)) return old;
      albumsChanged = true; return a;
    });
    const rootsChanged = !sameArray(prev.roots, s.roots);
    if (!tracksChanged && !albumsChanged) {
      if (statsChanged) set({ tracks, statsVersion: prev.statsVersion + 1, ...(rootsChanged ? { roots: s.roots } : {}) });
      else if (rootsChanged) set({ roots: s.roots });
      return;
    }
    let { albumList, albums, artists, allIds } = prev;
    if (albumsChanged) {
      albumList = fresh.sort((a, b) => collator.compare(a.artist, b.artist) || (a.year ?? 0) - (b.year ?? 0) || collator.compare(a.title, b.title));
      albums = new Map(albumList.map((a) => [a.id, a]));
      const byArtist = new Map<string, AlbumId[]>();
      for (const a of albumList) { const l = byArtist.get(a.artist); if (l) l.push(a.id); else byArtist.set(a.artist, [a.id]); }
      const nextArtists = [...byArtist].map(([name, albumIds]) => ({ name, albumIds })).sort((a, b) => collator.compare(a.name, b.name));
      if (!(nextArtists.length === artists.length && nextArtists.every((a, i) => a.name === artists[i].name && sameArray(a.albumIds, artists[i].albumIds)))) artists = nextArtists;
    }
    const nextAll: TrackId[] = [];
    for (const a of albumList) for (const id of a.trackIds) if (tracks.has(id)) nextAll.push(id);
    if (!sameArray(nextAll, allIds)) allIds = nextAll;
    set({ loaded: true, tracks, albums, albumList, artists, allIds, roots: rootsChanged ? s.roots : prev.roots, version: prev.version + 1, statsVersion: prev.statsVersion + (statsChanged ? 1 : 0) });
  },
  async load() { get().apply(await api.getLibrary()); },
}));

api.on('library:changed', (s) => useLibrary.getState().apply(s));
// Play count / last played / ♥ of a few tracks (backend: library:patch). Unknown ids are ignored —
// structural changes always come as library:changed.
api.on('library:patch', ({ tracks }) => applyLibraryPatch(tracks));
/** Replace the given tracks by id and bump the narrowest version that covers what changed. Exported for tests. */
export function applyLibraryPatch(changed: Track[]) {
  const prev = useLibrary.getState();
  if (!prev.loaded) return;
  let tracks: Map<TrackId, Track> | null = null; let structural = false, stats = false, gains = false;
  for (const t of changed) {
    const old = prev.tracks.get(t.id);
    if (!old || sameRecord(old, t)) continue;
    if (!sameRecord(old, t, QUIET)) structural = true;
    else { if (!sameRecord(old, t, GAINS)) stats = true; if (!sameRecord(old, t, STATS)) gains = true; }
    (tracks ??= new Map(prev.tracks)).set(t.id, t);
  }
  if (!tracks) return;
  useLibrary.setState(structural ? { tracks, version: prev.version + 1 }
    : { tracks, statsVersion: prev.statsVersion + (stats ? 1 : 0), gainVersion: prev.gainVersion + (gains ? 1 : 0) });
}
api.on('library:scan', (scan) => useLibrary.setState({ scan }));

export const getTrack = (id: TrackId) => useLibrary.getState().tracks.get(id);

/**
 * Merge tracks that are not in the local library (Spotify, negative ids) into `tracks`, so rows,
 * queue, transport, right panel and palette render them like any track. They never enter
 * `allIds` / albums (local views and auto playlists stay local). Unchanged tracks are a no-op.
 */
export function mergeExternalTracks(list: Track[]) {
  const prev = useLibrary.getState();
  let tracks: Map<TrackId, Track> | null = null; let structural = false;
  for (const t of list) {
    const old = external.get(t.id);
    const keep = old && sameRecord(old, t) ? old : t;
    external.set(t.id, keep);
    const cur = prev.tracks.get(t.id);
    if (cur === keep) continue;
    if (!cur || !sameRecord(cur, t, STATS)) structural = true;
    (tracks ??= new Map(prev.tracks)).set(t.id, keep);
  }
  if (tracks) useLibrary.setState(structural ? { tracks, version: prev.version + 1 } : { tracks, statsVersion: prev.statsVersion + 1 });
}
