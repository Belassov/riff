const HERO_PX = 320;
/** Thumbnail sizes the backend makes (riff-library `covers.rs` BUCKETS): a request is rounded UP to the next one. */
const BUCKETS = [64, 128, 256, 512, 1024];
/**
 * Thumbnail size (px) to request for a cover drawn `cssPx` wide.
 *
 * A decoded thumbnail costs width × height × 4 bytes in the WebView (and again as a GPU texture), and Chromium
 * keeps decoded images of rows that scrolled away until its cache budget is full — so the album grid's memory is
 * simply «albums × bucket²». Each bucket is 4× the one below, so a cover that is a few px over a bucket must not
 * jump to the next one: lists and grids accept up to 12 % upscaling (251 px cards used to ask for 280 → the
 * 512 px file, 1 MB decoded each, 350 MB for the library; now the 256 px file, 4× less). Hero covers (one image
 * on screen: right panel, fullscreen) stay exact.
 */
export function thumbSize(cssPx: number, dpr = window.devicePixelRatio || 1): number {
  const need = Math.max(1, cssPx * dpr), slack = cssPx >= HERO_PX ? 1 : 1.12;
  return BUCKETS.find((b) => b * slack >= need) ?? BUCKETS[BUCKETS.length - 1];
}
