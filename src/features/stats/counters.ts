/**
 * Totals from the per-track play counters (`Track.playCount`) — what the «Статистика» page can still say while
 * the listening history is empty: right after the upgrade to 0.2 (the history starts with that version, the
 * counters are older) or after «Очистить историю». No dates and no really-listened time here, so the listened
 * time is an estimate (plays × track length) and is shown as such.
 */
import type { Album, AlbumId, StatsEntry, Track } from '@/api/types';

export interface CounterStats {
  plays: number;
  /** Estimated: every counted play as a full listen. */
  seconds: number;
  tracks: number;
  artists: number;
  albums: number;
  topArtists: StatsEntry[];
  topAlbums: StatsEntry[];
  topTracks: StatsEntry[];
}

const byPlays = (a: StatsEntry, b: StatsEntry) => b.plays - a.plays || b.seconds - a.seconds || a.title.localeCompare(b.title, 'ru');

export function counterStats(tracks: Iterable<Track>, albums: ReadonlyMap<AlbumId, Album>, top = 10): CounterStats {
  let plays = 0, seconds = 0, n = 0;
  const artists = new Map<string, StatsEntry & { best: number }>(), albumMap = new Map<AlbumId, StatsEntry>(), list: StatsEntry[] = [];
  for (const t of tracks) {
    const c = t.playCount;
    if (!(c > 0)) continue;
    const sec = c * (t.duration > 0 ? t.duration : 0);
    plays += c; seconds += sec; n++;
    list.push({ title: t.title, subtitle: t.artist, coverKey: t.coverKey, plays: c, seconds: sec, trackId: t.id, albumId: t.albumId });
    const name = t.albumArtist || t.artist;
    const a = artists.get(name);
    // the artist's picture = the cover of their most played track's album
    if (!a) artists.set(name, { title: name, subtitle: '', coverKey: t.coverKey, plays: c, seconds: sec, trackId: null, albumId: t.albumId, best: c });
    else { a.plays += c; a.seconds += sec; if (c > a.best) { a.best = c; a.coverKey = t.coverKey; a.albumId = t.albumId; } }
    const al = albumMap.get(t.albumId);
    if (!al) { const info = albums.get(t.albumId); albumMap.set(t.albumId, { title: info?.title ?? t.album, subtitle: info?.artist ?? name, coverKey: info?.coverKey ?? t.coverKey, plays: c, seconds: sec, trackId: null, albumId: t.albumId }); }
    else { al.plays += c; al.seconds += sec; }
  }
  const cut = (xs: StatsEntry[]) => xs.sort(byPlays).slice(0, top);
  return {
    plays, seconds, tracks: n, artists: artists.size, albums: albumMap.size,
    topArtists: cut([...artists.values()].map(({ best: _b, ...e }) => e)), topAlbums: cut([...albumMap.values()]), topTracks: cut(list),
  };
}
