/**
 * Mock of the library tools (browser dev): fake listening history + stats, duplicate finder,
 * missing-files cleanup, smart playlists. Mirrors riff-library `history.rs` / `dupes.rs` closely
 * enough for UI work; spread into the mock backend (see mock.ts).
 */
import type { Backend, BackendEvents, DuplicateGroup, HistoryStats, LibrarySnapshot, Playlist, StatsEntry, StatsRange, Track, TrackId } from './types';

interface Play { trackId: TrackId; at: number; seconds: number }

export interface MockToolsCtx {
  lib: LibrarySnapshot;
  emit<K extends keyof BackendEvents>(k: K, p: BackendEvents[K]): void;
  getPlaylists(): Playlist[];
  /** Replace the playlists and notify the UI. */
  setPlaylists(next: Playlist[]): void;
}

type ToolMethods = Pick<Backend, 'historyStats' | 'setHistoryEnabled' | 'clearHistory' | 'findDuplicates' | 'removeMissingTracks' | 'createSmartPlaylist' | 'setPlaylistRule' | 'updateSmartPlaylist' | 'duplicatePlaylist' | 'freezePlaylist' | 'unfreezePlaylist'>;

const DAY = 86400_000;
const isHiRes = (t: Track) => t.codec.startsWith('DSD') || ((t.bitDepth ?? 0) > 16 && t.sampleRate > 88000);
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const quality = (t: Track) => (t.codec.startsWith('DSD') ? 4e9 + t.sampleRate / 1000 : t.lossless ? 2e9 + (t.bitDepth ?? 16) * 1e6 + t.sampleRate / 100 : t.bitrate ?? 0);

function rng(seed: number) { return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }; }

/** ~14 months of plausible listening: a few favourite albums, evenings and weekends busier, some gaps. */
function fakeHistory(lib: LibrarySnapshot): Play[] {
  const albums = lib.albums.filter((a) => a.trackIds.length); if (!albums.length) return [];
  const byId = new Map(lib.tracks.map((t) => [t.id, t]));
  const r = rng(7); const now = Date.now(); const plays: Play[] = [];
  // favourites: the first albums + a random handful; the tail gets occasional plays
  const fav = albums.slice(0, Math.min(7, albums.length));
  for (let i = 0; i < 18 && albums.length > 7; i++) fav.push(albums[Math.floor(r() * albums.length)]);
  for (let d = 420; d >= 0; d--) {
    if (d > 2 && r() < 0.22) continue; // days without music
    const day = new Date(now - d * DAY); const weekend = day.getDay() === 0 || day.getDay() === 6;
    const sessions = 1 + Math.floor(r() * (weekend ? 3 : 2));
    for (let s = 0; s < sessions; s++) {
      // newer albums enter the rotation over time → «новое за период» has something to show
      const pool = r() < 0.75 ? fav.slice(0, Math.max(3, Math.round(fav.length * (1 - d / 520)))) : albums;
      const al = pool[Math.floor(r() * pool.length)];
      const hour = weekend ? 11 + Math.floor(r() * 12) : (r() < 0.7 ? 18 + Math.floor(r() * 6) : 8 + Math.floor(r() * 10));
      let at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, Math.floor(r() * 60)).getTime();
      const from = Math.floor(r() * al.trackIds.length), n = 2 + Math.floor(r() * 7);
      for (let k = 0; k < n && from + k < al.trackIds.length; k++) {
        const t = byId.get(al.trackIds[from + k]); if (!t || at > now) break;
        const full = r() < 0.8;
        plays.push({ trackId: t.id, at, seconds: full ? t.duration : t.duration * (0.5 + r() * 0.4) });
        at += t.duration * 1000;
      }
    }
  }
  return plays;
}

const dayNo = (ms: number) => { const d = new Date(ms); return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY); };

function computeStats(lib: LibrarySnapshot, plays: Play[], range: StatsRange): HistoryStats {
  const now = Date.now();
  const from = range === 'all' ? null : now - (range === 'week' ? 7 : range === 'month' ? 30 : 365) * DAY;
  const out: HistoryStats = {
    range, from, plays: 0, seconds: 0, tracks: 0, artists: 0, albums: 0, topArtists: [], topAlbums: [], topTracks: [], heat: new Array(168).fill(0),
    hiresSeconds: 0, losslessSeconds: 0, lossySeconds: 0, codecs: [], newTracks: 0, newAlbums: 0, newArtists: 0, newAlbumList: [], streak: 0, bestStreak: 0,
    totalPlays: plays.length, firstPlayAt: plays.length ? Math.min(...plays.map((p) => p.at)) : null,
  };
  if (!plays.length) return out;
  const byId = new Map(lib.tracks.map((t) => [t.id, t]));
  const albumById = new Map(lib.albums.map((a) => [a.id, a]));
  type Agg = { plays: number; seconds: number };
  const add = <K>(m: Map<K, Agg>, k: K, s: number) => { const a = m.get(k); if (a) { a.plays++; a.seconds += s; } else m.set(k, { plays: 1, seconds: s }); };
  const tr = new Map<TrackId, Agg>(), al = new Map<number, Agg>(), ar = new Map<string, Agg>(), arAlbums = new Map<string, Map<number, Agg>>(), codecs = new Map<string, number>();
  const firstTrack = new Map<TrackId, number>(), firstAlbum = new Map<number, number>(), firstArtist = new Map<string, number>();
  const first = <K>(m: Map<K, number>, k: K, at: number) => { const v = m.get(k); if (v === undefined || at < v) m.set(k, at); };
  const days = new Set<number>();
  for (const p of plays) {
    days.add(dayNo(p.at));
    const t = byId.get(p.trackId);
    if (t) { first(firstTrack, t.id, p.at); first(firstAlbum, t.albumId, p.at); first(firstArtist, t.artist, p.at); }
    if (from !== null && p.at < from) continue;
    out.plays++; out.seconds += p.seconds;
    const d = new Date(p.at); out.heat[((d.getDay() + 6) % 7) * 24 + d.getHours()] += p.seconds;
    if (!t) continue;
    add(tr, t.id, p.seconds); add(al, t.albumId, p.seconds); add(ar, t.artist, p.seconds);
    let m = arAlbums.get(t.artist); if (!m) arAlbums.set(t.artist, (m = new Map())); add(m, t.albumId, p.seconds);
    if (isHiRes(t)) out.hiresSeconds += p.seconds; else if (t.lossless) out.losslessSeconds += p.seconds; else out.lossySeconds += p.seconds;
    codecs.set(t.codec, (codecs.get(t.codec) ?? 0) + p.seconds);
  }
  out.tracks = tr.size; out.albums = al.size; out.artists = ar.size;
  const top = (list: StatsEntry[], n: number) => list.sort((a, b) => b.plays - a.plays || b.seconds - a.seconds || a.title.localeCompare(b.title)).slice(0, n);
  const albumEntry = (id: number, a: Agg): StatsEntry => { const x = albumById.get(id); return { title: x?.title ?? '', subtitle: x?.artist ?? '', coverKey: x?.coverKey ?? null, plays: a.plays, seconds: a.seconds, trackId: null, albumId: id }; };
  out.topTracks = top([...tr].map(([id, a]) => { const t = byId.get(id)!; return { title: t.title, subtitle: t.artist, coverKey: t.coverKey, plays: a.plays, seconds: a.seconds, trackId: id, albumId: t.albumId }; }), 10);
  out.topAlbums = top([...al].map(([id, a]) => albumEntry(id, a)), 10);
  out.topArtists = top([...ar].map(([name, a]) => {
    const best = [...(arAlbums.get(name) ?? [])].sort((x, y) => y[1].plays - x[1].plays)[0]?.[0] ?? null;
    return { title: name, subtitle: '', coverKey: best != null ? albumById.get(best)?.coverKey ?? null : null, plays: a.plays, seconds: a.seconds, trackId: null, albumId: best };
  }), 10);
  out.codecs = [...codecs].map(([codec, seconds]) => ({ codec, seconds })).sort((a, b) => b.seconds - a.seconds);
  if (from !== null) {
    for (const at of firstTrack.values()) if (at >= from) out.newTracks++;
    for (const at of firstArtist.values()) if (at >= from) out.newArtists++;
    const fresh = [...firstAlbum].filter(([id, at]) => at >= from && al.has(id)).map(([id]) => albumEntry(id, al.get(id)!));
    out.newAlbums = fresh.length; out.newAlbumList = top(fresh, 8);
  }
  const sorted = [...days].sort((a, b) => a - b); let run = 0, prev: number | null = null;
  for (const d of sorted) { run = prev === d - 1 ? run + 1 : 1; out.bestStreak = Math.max(out.bestStreak, run); prev = d; }
  const today = dayNo(now);
  out.streak = prev !== null && (prev === today || prev === today - 1) ? run : 0;
  return out;
}

function findDuplicates(lib: LibrarySnapshot, sameAlbum: boolean): DuplicateGroup[] {
  const groups = new Map<string, Track[]>();
  for (const t of lib.tracks) {
    if (t.missing) continue;
    const a = norm(t.artist), ti = norm(t.title); if (!a || !ti) continue;
    const key = `${a}\u001f${ti}\u001f${sameAlbum ? norm(t.album) : ''}`;
    const g = groups.get(key); if (g) g.push(t); else groups.set(key, [t]);
  }
  const out: DuplicateGroup[] = [];
  for (const key of [...groups.keys()].sort()) {
    const v = groups.get(key)!; if (v.length < 2) continue;
    v.sort((a, b) => a.duration - b.duration || a.id - b.id);
    for (let i = 0; i < v.length;) {
      let j = i + 1; while (j < v.length && v[j].duration - v[i].duration <= 2) j++;
      if (j - i > 1) out.push({ tracks: v.slice(i, j).sort((a, b) => quality(b) - quality(a) || a.id - b.id).map((t) => ({ id: t.id, fileSize: Math.round(t.duration * (t.bitrate ?? 900) * 125) })) });
      i = j;
    }
  }
  return out;
}

export function createMockTools(ctx: MockToolsCtx): ToolMethods & { /** A track started in the mock player. */ onPlay(t: Track): void } {
  let plays: Play[] | null = null; // generated lazily (the library may be scanned in later: ?empty=1)
  let enabled = true;
  const history = () => (plays ??= fakeHistory(ctx.lib));
  const cache = new Map<StatsRange, HistoryStats>();
  const changed = () => { cache.clear(); ctx.emit('history:changed', null); };
  return {
    historyStats: async (range) => { let s = cache.get(range); if (!s) cache.set(range, (s = computeStats(ctx.lib, history(), range))); return structuredClone(s); },
    setHistoryEnabled: async (on) => { enabled = on; },
    clearHistory: async () => { plays = []; changed(); },
    findDuplicates: async (sameAlbum) => { await new Promise((r) => setTimeout(r, 80)); return findDuplicates(ctx.lib, sameAlbum); },
    removeMissingTracks: async (ids) => {
      const drop = new Set(ids.filter((id) => ctx.lib.tracks.some((t) => t.id === id && t.missing)));
      if (!drop.size) return 0;
      ctx.lib.tracks = ctx.lib.tracks.filter((t) => !drop.has(t.id));
      for (const a of ctx.lib.albums) a.trackIds = a.trackIds.filter((id) => !drop.has(id));
      ctx.emit('library:changed', structuredClone(ctx.lib));
      ctx.setPlaylists(ctx.getPlaylists().map((p) => ({ ...p, trackIds: p.trackIds.filter((id) => !drop.has(id)) })));
      return drop.size;
    },
    createSmartPlaylist: async (name, rule) => {
      if (!rule.startsWith('smart:')) throw new Error('smart rule must start with `smart:`');
      const p: Playlist = { id: 'p-' + Math.random().toString(36).slice(2, 9), name, kind: 'auto', rule, trackIds: [] };
      ctx.setPlaylists([...ctx.getPlaylists(), p]);
      return structuredClone(p);
    },
    setPlaylistRule: async (id, rule) => {
      const p = ctx.getPlaylists().find((x) => x.id === id);
      if (!p || p.kind !== 'auto' || !p.rule?.startsWith('smart:')) throw new Error(`not a smart playlist: ${id}`);
      ctx.setPlaylists(ctx.getPlaylists().map((x) => (x.id === id ? { ...x, rule } : x)));
    },
    updateSmartPlaylist: async (id, name, rule) => {
      const p = ctx.getPlaylists().find((x) => x.id === id);
      if (!p || p.kind !== 'auto' || !p.rule?.startsWith('smart:')) throw new Error(`not a smart playlist: ${id}`);
      ctx.setPlaylists(ctx.getPlaylists().map((x) => (x.id === id ? { ...x, name, rule } : x)));
    },
    duplicatePlaylist: async (id, name) => {
      const list = ctx.getPlaylists(); const at = list.findIndex((x) => x.id === id); const src = list[at];
      if (!src) throw new Error(`playlist not found: ${id}`);
      if (src.kind === 'auto' && !src.rule?.startsWith('smart:')) throw new Error(`built-in playlists cannot be duplicated: ${id}`);
      const p: Playlist = { ...structuredClone(src), id: 'p-' + Math.random().toString(36).slice(2, 9), name };
      ctx.setPlaylists([...list.slice(0, at + 1), p, ...list.slice(at + 1)]);
      return structuredClone(p);
    },
    freezePlaylist: async (id, trackIds) => {
      const p = ctx.getPlaylists().find((x) => x.id === id);
      if (!p || p.kind !== 'auto' || !p.rule?.startsWith('smart:')) throw new Error(`not a smart playlist: ${id}`);
      const rule = p.rule;
      ctx.setPlaylists(ctx.getPlaylists().map((x) => (x.id === id ? { ...x, kind: 'normal', rule: undefined, trackIds: [...trackIds] } : x)));
      return rule;
    },
    unfreezePlaylist: async (id, rule) => {
      const p = ctx.getPlaylists().find((x) => x.id === id);
      if (!p || p.kind !== 'normal' || !rule.startsWith('smart:')) throw new Error(`cannot restore the rules of ${id}`);
      ctx.setPlaylists(ctx.getPlaylists().map((x) => (x.id === id ? { ...x, kind: 'auto', rule, trackIds: [] } : x)));
    },
    // The mock has no listened-time tracking: a started track counts as heard to 80 %.
    onPlay: (t) => { if (!enabled || t.id < 0) return; history().push({ trackId: t.id, at: Date.now(), seconds: t.duration * 0.8 }); changed(); },
  };
}
