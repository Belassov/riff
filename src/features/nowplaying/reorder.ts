/** Order changes for the explicit queue, including repeated tracks. */

export const canShuffleQueue = <T>(items: readonly T[]) => items.some((item) => item !== items[0]);

/** Fisher–Yates on a copy. If it happens to reproduce the input, swap two distinct items. */
export function shuffledQueue<T>(items: readonly T[], equal = (a: T, b: T) => a === b): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  if (out.every((item, i) => equal(item, items[i]))) {
    const other = out.findIndex((item) => !equal(item, out[0]));
    if (other >= 0) [out[0], out[other]] = [out[other], out[0]];
  }
  return out;
}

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
