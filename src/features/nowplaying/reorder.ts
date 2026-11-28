/** Tiny pure helpers for the queue's local drag-to-reorder (kept separate from src/lib/dnd.ts on purpose). */

/**
 * Move item `from` so it lands before the item currently at `gap` (0..length; length = end).
 * Returns a new array; no-op moves return an equal copy.
 */
export function moveToGap<T>(arr: readonly T[], from: number, gap: number): T[] {
  const out = arr.slice();
  if (from < 0 || from >= arr.length) return out;
  gap = Math.max(0, Math.min(arr.length, gap));
  const [item] = out.splice(from, 1);
  out.splice(gap > from ? gap - 1 : gap, 0, item);
  return out;
}

/** Gap index (0..mids.length) for pointer y given each row's vertical midpoint (ascending). */
export function gapAt(y: number, mids: readonly number[]): number {
  let i = 0;
  while (i < mids.length && y > mids[i]) i++;
  return i;
}

/** A gap directly before or after the dragged row would not move it. */
export const isNoopGap = (from: number, gap: number) => gap === from || gap === from + 1;
