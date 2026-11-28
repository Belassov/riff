/**
 * Row selection for track lists, outside React state: a Set of row keys (indices into the list's
 * `base`) with per-key subscriptions, so changing the selection re-renders only the rows whose
 * membership actually changed (`useSelected(sel, key)`).
 *
 * `anchorKey` / `cursorKey` are keys, not visible positions, so they survive filter/sort changes.
 */
import { useCallback, useSyncExternalStore } from 'react';

export class Selection {
  private keys = new Set<number>();
  private subs = new Map<number, Set<() => void>>();
  private anySubs = new Set<() => void>();
  anchorKey = -1;
  private cursor = -1;
  /** Keyboard cursor row (a key). The rows that were / become the cursor are notified (`useCursorRow`). */
  get cursorKey() { return this.cursor; }
  set cursorKey(k: number) {
    if (k === this.cursor) return;
    const old = this.cursor; this.cursor = k;
    this.notify([old, k]);
  }

  has(k: number) { return this.keys.has(k); }
  get size() { return this.keys.size; }
  /** Selected keys, in the given visible order (or ascending if omitted). */
  list(order?: number[]): number[] {
    if (!this.keys.size) return [];
    if (order) { if (this.keys.size === 1) { const [k] = this.keys; return order.includes(k) ? [k] : []; } return order.filter((k) => this.keys.has(k)); }
    return [...this.keys].sort((a, b) => a - b);
  }

  set(next: Iterable<number>) {
    const n = next instanceof Set ? new Set(next as Set<number>) : new Set(next);
    const old = this.keys; const changed: number[] = [];
    for (const k of old) if (!n.has(k)) changed.push(k);
    for (const k of n) if (!old.has(k)) changed.push(k);
    this.keys = n;
    if (changed.length) this.notify(changed);
  }
  toggle(k: number) {
    const n = new Set(this.keys); if (n.has(k)) n.delete(k); else n.add(k);
    this.set(n);
  }
  clear() { this.set([]); this.anchorKey = this.cursorKey = -1; }

  subscribe(k: number, cb: () => void) {
    let s = this.subs.get(k); if (!s) this.subs.set(k, (s = new Set()));
    s.add(cb);
    return () => { s!.delete(cb); if (!s!.size) this.subs.delete(k); };
  }
  subscribeAny(cb: () => void) { this.anySubs.add(cb); return () => { this.anySubs.delete(cb); }; }

  private notify(changed: number[]) {
    if (this.subs.size) for (const k of changed) this.subs.get(k)?.forEach((cb) => cb());
    this.anySubs.forEach((cb) => cb());
  }
}

/** True when `key` is selected; re-renders only when that key's membership changes. */
export function useSelected(sel: Selection, key: number): boolean {
  const sub = useCallback((cb: () => void) => sel.subscribe(key, cb), [sel, key]);
  return useSyncExternalStore(sub, () => sel.has(key));
}

/** True when `key` is the keyboard cursor row; re-renders only the old and the new cursor row. */
export function useCursorRow(sel: Selection, key: number): boolean {
  const sub = useCallback((cb: () => void) => sel.subscribe(key, cb), [sel, key]);
  return useSyncExternalStore(sub, () => sel.cursorKey === key);
}

/**
 * Carry row keys (indices) of `prev` over to `next` when a list's contents change underneath the
 * selection (undo, a drop from elsewhere, a library refresh of an auto playlist …).
 * A key stays put when the same track is still at that index; otherwise it moves to the first
 * unclaimed occurrence of its track in `next` (duplicates are matched one-to-one). Tracks that are
 * gone are dropped. Result is ascending.
 */
export function remapKeys<T>(prev: readonly T[], next: readonly T[], keys: Iterable<number>): number[] {
  const out = new Set<number>(); const moved: T[] = [];
  for (const k of keys) {
    if (k < 0 || k >= prev.length) continue;
    if (next[k] === prev[k] && !out.has(k)) out.add(k); else moved.push(prev[k]);
  }
  if (moved.length) {
    const want = new Map<T, number>();
    for (const id of moved) want.set(id, (want.get(id) ?? 0) + 1);
    for (let i = 0; i < next.length && want.size; i++) {
      const n = want.get(next[i]);
      if (n === undefined || out.has(i)) continue;
      out.add(i);
      if (n > 1) want.set(next[i], n - 1); else want.delete(next[i]);
    }
  }
  return [...out].sort((a, b) => a - b);
}

/** Keys between visible positions a..b inclusive. */
export function rangeKeys(order: number[], a: number, b: number): number[] {
  if (a < 0 || b < 0) return [];
  const lo = Math.max(0, Math.min(a, b)), hi = Math.min(order.length - 1, Math.max(a, b));
  return order.slice(lo, hi + 1);
}

/**
 * Move the items at `indices` so they land, in their original relative order, at the boundary
 * `insertAt` (0..list.length, measured in the ORIGINAL list). Returns the new list, the new
 * indices of the moved items (contiguous) and `from[j]` = original index of the item now at j
 * (used to glide rows into place after a drop).
 */
export function moveIndices<T>(list: T[], indices: number[], insertAt: number): { list: T[]; indices: number[]; from: number[] } {
  const pick = new Set(indices.filter((i) => i >= 0 && i < list.length));
  const moved = [...pick].sort((a, b) => a - b);
  let at = Math.max(0, Math.min(list.length, insertAt));
  const rest: number[] = [];
  for (let i = 0; i < list.length; i++) {
    if (pick.has(i)) { if (i < insertAt) at--; } else rest.push(i);
  }
  const from = [...rest.slice(0, at), ...moved, ...rest.slice(at)];
  return { list: from.map((i) => list[i]), indices: moved.map((_, j) => at + j), from };
}

/** Insert `items` at boundary `at`. */
export function insertAt<T>(list: T[], at: number, items: T[]): T[] {
  const i = Math.max(0, Math.min(list.length, at));
  return [...list.slice(0, i), ...items, ...list.slice(i)];
}

export const sameList = <T,>(a: T[], b: T[]) => a === b || (a.length === b.length && a.every((x, i) => x === b[i]));
