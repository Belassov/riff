/**
 * Mock covers (browser only, opt-in with `?covers=1`): generated SVG posters as data: URLs so features that need
 * real images — «Акцент из обложки», the fullscreen view's blurred backdrop, cover crossfades — can be checked
 * without the Tauri backend. Without the flag the mock has no covers (placeholder posters), as before.
 * Every fifth album is greyscale on purpose (accent fallback).
 */
const enabled = typeof location !== 'undefined' && new URLSearchParams(location.search).has('covers');

/** Cover key for a mock album id, or null when mock covers are off. */
export const mockCoverKey = (albumId: number): string | null => (enabled ? `demo:${albumId}` : null);

const cache = new Map<string, string>();

/** `api.coverUrl` of the mock: a data: URL for `demo:<n>` keys, '' otherwise (the size is ignored — SVG scales). */
export function mockCoverUrl(coverKey: string): string {
  const m = /^demo:(\d+)$/.exec(coverKey);
  if (!m) return '';
  let url = cache.get(coverKey);
  if (!url) {
    const n = Number(m[1]);
    const grey = n % 5 === 0;
    const hue = (n * 67) % 360, hue2 = (hue + 28 + (n % 3) * 40) % 360;
    const c = (h: number, s: number, l: number) => `hsl(${h} ${grey ? 0 : s}% ${l}%)`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200">`
      + `<rect width="200" height="200" fill="${c(hue, 62, 22 + (n % 4) * 9)}"/>`
      + `<circle cx="${60 + (n * 13) % 90}" cy="${70 + (n * 29) % 70}" r="${48 + (n % 5) * 9}" fill="${c(hue, 82, 52)}"/>`
      + `<rect x="${(n * 17) % 90}" y="${120 + (n * 7) % 40}" width="150" height="26" fill="${c(hue2, 75, 62)}"/>`
      + `<rect x="14" y="14" width="${40 + (n % 4) * 20}" height="6" fill="${c(hue2, 20, 92)}"/>`
      + `</svg>`;
    url = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    cache.set(coverKey, url);
  }
  return url;
}
