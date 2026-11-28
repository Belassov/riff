/** Library store: all tracks/albums in memory (≈10k tracks is tiny). Indexed for O(1) lookups. */
import { create } from 'zustand';
import { api } from '@/api';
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
  /** Bumped on every change; use as memo dependency. */
  version: number;
  apply(snapshot: LibrarySnapshot): void;
  load(): Promise<void>;
}

const collator = new Intl.Collator('ru', { sensitivity: 'base', numeric: true });

export const useLibrary = create<LibraryStore>((set, get) => ({
  loaded: false,
  tracks: new Map(), allIds: [], albums: new Map(), albumList: [], artists: [], roots: [],
  scan: { phase: 'idle', done: 0, total: 0, currentPath: null },
  version: 0,
  apply(s) {
    const tracks = new Map(s.tracks.map((t) => [t.id, t]));
    const albumList = [...s.albums].sort((a, b) => collator.compare(a.artist, b.artist) || (a.year ?? 0) - (b.year ?? 0) || collator.compare(a.title, b.title));
    const albums = new Map(albumList.map((a) => [a.id, a]));
    const byArtist = new Map<string, AlbumId[]>();
    for (const a of albumList) { const l = byArtist.get(a.artist); if (l) l.push(a.id); else byArtist.set(a.artist, [a.id]); }
    const artists = [...byArtist].map(([name, albumIds]) => ({ name, albumIds })).sort((a, b) => collator.compare(a.name, b.name));
    const allIds = albumList.flatMap((a) => a.trackIds).filter((id) => tracks.has(id));
    set({ loaded: true, tracks, albums, albumList, artists, allIds, roots: s.roots, version: get().version + 1 });
  },
  async load() { get().apply(await api.getLibrary()); },
}));

api.on('library:changed', (s) => useLibrary.getState().apply(s));
api.on('library:scan', (scan) => useLibrary.setState({ scan }));

export const getTrack = (id: TrackId) => useLibrary.getState().tracks.get(id);
