/**
 * «Why is this row here?» for the playlist filter: when a row matches only through a field whose column is not on
 * screen (album / year hidden by the user or for lack of room), the row shows that field after the title.
 * Mirrors `filterOrder` in lib/search.ts: every token must match one field; the other keyboard layout is tried too.
 */
import type { Track } from '@/api/types';
import { normalize, queryTokens } from '@/lib/search';
import { swapLayout } from '@/lib/searchIndex';

/** Hidden columns, as a bit mask for row props (primitive). */
export const HIDE_ALBUM = 1, HIDE_YEAR = 2, HIDE_GENRE = 4;

export interface HiddenHit { field: 'album' | 'year' | 'genre'; text: string; token: string }

const SEP = String.fromCharCode(1);

function check(t: Track, tokens: string[]): { album: string; year: string; genre: string } | null {
  if (!tokens.length) return null;
  const shown = normalize(t.artist) + SEP + normalize(t.title);
  const album = normalize(t.album), year = t.year != null ? String(t.year) : '', genre = normalize(t.genre ?? '');
  let a = '', y = '', g = '';
  for (const tok of tokens) {
    if (shown.includes(tok)) continue;
    if (album.includes(tok)) { a ||= tok; continue; }
    if (year.includes(tok)) { y ||= tok; continue; }
    if (genre.includes(tok)) { g ||= tok; continue; }
    return null;
  }
  return { album: a, year: y, genre: g };
}

/** The hidden field that explains why `t` matches `query`, or null (no filter / matched on screen / no match). */
export function hiddenHit(t: Track | undefined, query: string, hidden: number): HiddenHit | null {
  if (!t || !hidden || !query.trim()) return null;
  const r = check(t, queryTokens(query)) ?? check(t, queryTokens(swapLayout(query)));
  if (!r) return null;
  if (r.album && hidden & HIDE_ALBUM && t.album) return { field: 'album', text: t.album, token: r.album };
  if (r.year && hidden & HIDE_YEAR && t.year != null) return { field: 'year', text: String(t.year), token: r.year };
  if (r.genre && hidden & HIDE_GENRE && t.genre) return { field: 'genre', text: t.genre, token: r.genre };
  return null;
}
