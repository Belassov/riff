/**
 * Keeps recently shown cover thumbnails "the same image" for the WebView, so scrolling a virtualized grid back
 * and forth does not pile up memory.
 *
 * What was measured in the real app (memory-infra dump of the WebView2 renderer while scrolling the album grid):
 * a row that scrolls away unmounts its <img>; nothing references the image resource any more, so when the row
 * comes back Chromium loads and decodes the SAME file as a NEW image. The old decoded copy stays in its image
 * cache until that is purged (age / budget: up to ~2 000 entries), the old encoded bytes until the next GC —
 * 339 albums turned into 1 745 decoded copies (312 MB) + 200 MB of encoded buffers within five minutes.
 * While any element still holds the resource, a re-mounted <img> with the same URL gets the very same image
 * (one decoded copy, a cache hit) — measured: 20 covers re-mounted 10 times = 20 cache entries, kept alive = 0 new.
 *
 * So: a small LRU of detached `Image` objects, one per URL. It holds only the ENCODED file (a 256 px JPEG is
 * 20–60 KB); decoded pixels stay under Chromium's own management (dropped when not painted for a while).
 * Bounded by a decoded-size-equivalent budget, so a HiDPI screen (512 px files) keeps fewer entries.
 */

/**
 * Budget in "decoded bytes" (width × height × 4 of the kept files): ≈ 180 covers of 256 px, ≈ 45 of 512 px — a
 * couple of screens of the album grid to scroll back to. (Was 128 MB / 600: the renderer kept growing toward it over
 * a long session, docs/audit/round6-perf.md ★5.)
 */
const BUDGET = 48 * 1024 * 1024;
/** …and never more than this many entries (a library of tiny thumbnails must not keep thousands of objects). */
const MAX_ENTRIES = 300;
/** Hidden window (tray / minimized) this long → let every kept cover go (WebView2 trims its caches meanwhile). */
const HIDDEN_CLEAR_MS = 10_000;

const pool = new Map<string, { img: HTMLImageElement; cost: number }>();
let total = 0;

function drop(url: string) {
  const e = pool.get(url); if (!e) return;
  pool.delete(url); total -= e.cost;
  e.img.src = ''; // let go of the resource right away instead of waiting for the GC
}

/** Call when a cover <img> has loaded (or is shown again): its file stays alive for the next mount. */
export function keepCover(el: HTMLImageElement) {
  const url = el.currentSrc || el.src;
  if (!url || !el.naturalWidth) return;
  const had = pool.get(url);
  if (had) { pool.delete(url); pool.set(url, had); return; } // most recently used last
  const cost = el.naturalWidth * el.naturalHeight * 4;
  if (cost > BUDGET / 4) return; // something huge: not worth a quarter of the budget
  const img = new Image();
  img.decoding = 'async';
  img.src = url; // same URL while `el` holds the resource → the same resource, no second download or decode
  pool.set(url, { img, cost }); total += cost;
  for (const k of pool.keys()) {
    if (total <= BUDGET && pool.size <= MAX_ENTRIES) break;
    if (k !== url) drop(k);
  }
}

/** Let go of every kept cover (the window is hidden: nothing is scrolled back to soon). */
export function clearCoverKeep() {
  for (const url of [...pool.keys()]) drop(url);
}

if (typeof document !== 'undefined') {
  let timer: ReturnType<typeof setTimeout> | undefined;
  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    if (document.visibilityState === 'hidden') timer = setTimeout(() => { if (document.visibilityState === 'hidden') clearCoverKeep(); }, HIDDEN_CLEAR_MS);
  });
}

/** For tests and measurements. */
export const coverKeepStats = () => ({ entries: pool.size, bytes: total, budget: BUDGET, maxEntries: MAX_ENTRIES });
