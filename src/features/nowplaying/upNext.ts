/**
 * «Далее» — what comes next. The source of truth is the engine's promise `PlayerState.upNext` (queue first, then
 * the context in play order — the real shuffle order too). Pure helpers; shared by the queue tab, the mini player
 * and fullscreen.
 */
import type { PlayerState, TrackId } from '@/api/types';

export const UP_NEXT = 5;

/** An entry of `upNext` after the queue part: its index in `upNext` (for `api.playUpNext`) + track. */
export type UpNextEntry = { index: number; trackId: TrackId };

/**
 * The context part of `upNext`: every entry except the user-queue ones (the queue tab lists those itself). The queue
 * leads `upNext`; a track the decoder already took in (the last seconds of a track) may stand before it — so queue
 * entries are taken out by count, not by position.
 */
export function upNextContext(s: Pick<PlayerState, 'upNext' | 'queue'>, n = UP_NEXT): UpNextEntry[] {
  const left = new Map<TrackId, number>();
  for (const id of s.queue) left.set(id, (left.get(id) ?? 0) + 1);
  const out: UpNextEntry[] = [];
  s.upNext.forEach((trackId, index) => {
    const k = left.get(trackId) ?? 0;
    if (k > 0) { left.set(trackId, k - 1); return; }
    if (out.length < n) out.push({ index, trackId });
  });
  return out;
}

/**
 * What the natural end of the current track does that `upNext` does not say: the engine's promise ignores
 * stop-after-current and repeat-one (`compute_next` checks them first, in this order). Surfaces show the note
 * instead of «next: <track>».
 */
export type NextNote = 'stopAfter' | 'again';
export function nextNote(s: Pick<PlayerState, 'trackId' | 'repeat' | 'stopAfterCurrent'>): NextNote | null {
  if (s.trackId == null) return null;
  if (s.stopAfterCurrent) return 'stopAfter';
  return s.repeat === 'one' ? 'again' : null;
}

/** Is `upNext[0]` a user-queue entry (and not a context track the decoder has already taken in)? */
export function headFromQueue(s: Pick<PlayerState, 'upNext' | 'queue'>): boolean {
  if (!s.upNext.length || !s.queue.length) return false;
  return upNextContext(s, 1)[0]?.index !== 0;
}

/**
 * Indices into context.trackIds of the next tracks in CONTEXT order (respects repeat-all wrap) — not the play order
 * when shuffling. Superseded by `PlayerState.upNext`; kept for older importers.
 */
export function upNextIndices(s: Pick<PlayerState, 'context' | 'repeat'>, n = UP_NEXT): number[] {
  const c = s.context; if (!c || !c.trackIds.length) return [];
  const out: number[] = [];
  for (let k = 1; k <= n; k++) {
    let i = c.index + k;
    if (i >= c.trackIds.length) { if (s.repeat !== 'all') break; i %= c.trackIds.length; if (i === c.index) break; }
    out.push(i);
  }
  return out;
}
