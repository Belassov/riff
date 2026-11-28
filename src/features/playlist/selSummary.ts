/**
 * Count + total duration of a table's selection, for the playlist header («Выделено 4 · 19 мин · Esc — снять»).
 * The table writes it (TrackTable, coalesced per task), the header reads two primitives — no React state in the
 * table and no re-render of anything else when the selection changes.
 */
import { useSyncExternalStore } from 'react';

export class SelSummary {
  count = 0;
  seconds = 0;
  private subs = new Set<() => void>();
  set(count: number, seconds: number) {
    if (count === this.count && seconds === this.seconds) return;
    this.count = count; this.seconds = seconds;
    this.subs.forEach((cb) => cb());
  }
  subscribe = (cb: () => void) => { this.subs.add(cb); return () => { this.subs.delete(cb); }; };
}

export function useSelSummary(s: SelSummary): [count: number, seconds: number] {
  const count = useSyncExternalStore(s.subscribe, () => s.count);
  const seconds = useSyncExternalStore(s.subscribe, () => s.seconds);
  return [count, seconds];
}
