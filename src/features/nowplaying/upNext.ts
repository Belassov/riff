/** «Далее» — which tracks of the play context come next. Pure; shared by the queue tab, the mini player and fullscreen. */
import type { PlayerState } from '@/api/types';

export const UP_NEXT = 5;

/** Indices into context.trackIds of the next tracks (respects repeat-all wrap). Pure. */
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
