/**
 * Fake «similar tracks» for the browser mock (the real one lives in crates/riff-library/src/similar.rs:
 * spectrum + loudness + genre + year + shared playlists). Here: same artist / close year / stable per-track
 * "sound" hash, then the same diversity rules — at most two in a row by one artist, never the same album
 * back-to-back — so radio and auto-continue behave like the real thing in the UI.
 */
import type { Track, TrackId } from './types';

const hash = (n: number) => { let x = (n * 2654435761) >>> 0; x ^= x >>> 15; x = Math.imul(x, 2246822519) >>> 0; x ^= x >>> 13; return (x >>> 0) / 4294967296; };

export function fakeSimilar(tracks: Track[], seedIds: TrackId[], n: number, exclude: TrackId[] = []): TrackId[] {
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const seeds = seedIds.map((id) => byId.get(id)).filter((t): t is Track => !!t);
  if (!seeds.length || n <= 0) return [];
  const skip = new Set<TrackId>([...seedIds, ...exclude]);
  const last = seeds[seeds.length - 1];
  const jitter = Math.random();
  const scored: Array<{ t: Track; d: number }> = [];
  for (const t of tracks) {
    if (skip.has(t.id) || t.missing) continue;
    let d = 0;
    for (const s of seeds) {
      d += Math.abs(hash(t.albumId * 7 + 1) - hash(s.albumId * 7 + 1)) * 1.4 // "sound" of the album
        + Math.min(1.5, Math.abs((t.year ?? 2000) - (s.year ?? 2000)) / 12) * 0.3
        - (t.artist === s.artist ? 0.25 : 0);
    }
    scored.push({ t, d: d / seeds.length + hash(t.id + jitter * 1e6) * 0.2 });
  }
  scored.sort((a, b) => a.d - b.d);
  const pool = scored.slice(0, Math.max(200, n * 8));
  const out: TrackId[] = [];
  const perArtist = new Map<string, number>();
  let prevArtist = last.artist, prevAlbum = last.albumId, run = 1;
  const cap = Math.max(3, Math.floor(n / 6));
  while (out.length < n) {
    const k = pool.findIndex(({ t }) => t.albumId !== prevAlbum && !(t.artist === prevArtist && run >= 2) && (perArtist.get(t.artist) ?? 0) < cap);
    if (k < 0) break;
    const { t } = pool.splice(k, 1)[0];
    run = t.artist === prevArtist ? run + 1 : 1;
    prevArtist = t.artist; prevAlbum = t.albumId;
    perArtist.set(t.artist, (perArtist.get(t.artist) ?? 0) + 1);
    out.push(t.id);
  }
  return out;
}

/** Context name of a list continued with similar tracks (mirrors `radio_name` in src-tauri/src/listening.rs). */
export const radioName = (name: string) => (name.trimEnd().endsWith('→ радио') ? name : `${name.trimEnd()} → радио`);
