/**
 * Fast in-memory fuzzy search for the command palette (≈10k tracks answer in ~1–3 ms).
 *
 * - Every field is normalized once at build time: lowercase, ё→е, diacritics stripped
 *   (й kept), punctuation → single spaces.
 * - The query is also tried with the keyboard layout swapped (ЙЦУКЕН ↔ QWERTY), so «ыгзук» finds
 *   "super" and "ghbdtn" finds «привет». Swapped hits score slightly lower.
 * - Query = space-separated tokens, ALL must match (in any field). Per token:
 *   prefix of field (100) > word start (80) > substring (50) > subsequence starting at a word start (≤45).
 * - Typing more characters only narrows the previous result, so the scan is restricted to the
 *   previous candidates (incremental search).
 */

const MARKS = /[̀-ͯ]/g;
const NON_WORD = /[^\p{L}\p{N}]+/gu;
const NON_WORD_ASCII = /[^a-z0-9]+/g;
// eslint-disable-next-line no-control-regex
const NON_ASCII = /[^\x00-\x7f]/;
const SPECIAL: Record<string, string> = { 'ø': 'o', 'ł': 'l', 'æ': 'ae', 'œ': 'oe', 'ß': 'ss', 'đ': 'd', 'ı': 'i', 'þ': 'th' };
const SPECIAL_RE = /[øłæœßđıþ]/g;

/** Normalize text for matching: "Ёлка, Beyoncé — Déjà Vu!" → "елка beyonce deja vu". */
export function normalize(s: string): string {
  let out = s.toLowerCase();
  if (NON_ASCII.test(out)) {
    out = out.replace(/ё/g, 'е').replace(/й/g, '').normalize('NFD').replace(MARKS, '').replace(//g, 'й').replace(SPECIAL_RE, (c) => SPECIAL[c]);
    out = out.replace(NON_WORD, ' ');
  } else {
    out = out.replace(NON_WORD_ASCII, ' ');
  }
  return out.trim();
}

const EN = "qwertyuiop[]asdfghjkl;'zxcvbnm,.`";
const RU = 'йцукенгшщзхъфывапролджэячсмитьбюё';
const EN2RU = new Map<string, string>();
const RU2EN = new Map<string, string>();
for (let i = 0; i < EN.length; i++) { EN2RU.set(EN[i], RU[i]); RU2EN.set(RU[i], EN[i]); }

/** Text typed in the wrong keyboard layout → what the user meant ("ыгзук" → "super", "ghbdtn" → "привет"). */
export function swapLayout(s: string): string {
  let out = '';
  for (const ch of s.toLowerCase()) out += RU2EN.get(ch) ?? EN2RU.get(ch) ?? ch;
  return out;
}

const SPACE = 32;
/** Shorter tokens only match as substrings (2-letter subsequences are noise and the slowest case). */
const MIN_SUBSEQ = 3;

/** Score one token against one normalized field. 0 = no match. */
export function tokenScore(field: string, tok: string): number {
  const n = field.length;
  if (!n || tok.length > n) return 0;
  let p = field.indexOf(tok);
  if (p === 0) return n === tok.length ? 110 : 100;
  if (p > 0) {
    while (p !== -1) {
      if (field.charCodeAt(p - 1) === SPACE) return 80;
      p = field.indexOf(tok, p + 1);
    }
    return 50;
  }
  if (tok.length < MIN_SUBSEQ) return 0;
  // Subsequence that starts at a word start: "lnkn" → "linkin park", "hbt" → "hybrid theory".
  const c0 = tok.charCodeAt(0);
  let best = 0;
  for (let s = 0; s < n; s++) {
    if (field.charCodeAt(s) !== c0 || (s > 0 && field.charCodeAt(s - 1) !== SPACE)) continue;
    let i = 1, last = s, words = 1;
    for (let j = s + 1; j < n && i < tok.length; j++) {
      if (field.charCodeAt(j) === tok.charCodeAt(i)) {
        if (field.charCodeAt(j - 1) === SPACE) words++;
        last = j; i++;
      }
    }
    if (i < tok.length) break; // later starts only have fewer chars left
    const span = last - s + 1;
    const sc = Math.min(45, 12 + (24 * tok.length) / span + 3 * words);
    if (sc > best) best = sc;
  }
  return best;
}

/**
 * True when every match of `next` is guaranteed to be a match of `prev` (so the scan can be narrowed):
 * `next` only appends characters, and the one token that grows was already long enough to use the same rules.
 */
function extends_(prev: string, next: string): boolean {
  if (!next.startsWith(prev)) return false;
  if (next.length === prev.length || next[prev.length] === ' ') return true; // same tokens + new ones
  const last = prev.slice(prev.lastIndexOf(' ') + 1);
  return last.length >= MIN_SUBSEQ;
}

function charMask(s: string): number {
  let m = 0;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c !== SPACE) m |= 1 << (c & 31); }
  return m;
}

export interface SearchHit<T> { item: T; index: number; score: number }

type FieldsOf<T> = (item: T) => ReadonlyArray<string | null | undefined>;

export class SearchIndex<T> {
  readonly items: readonly T[];
  /** Normalized fields, flat: item i field f = norm[i * F + f]. */
  private readonly norm: string[];
  /** 32-bit "which characters occur" mask per field (code % 32) — rejects most fields before any string scan. */
  private readonly masks: Int32Array;
  private readonly F: number;
  private readonly weights: number[];
  private last: { q: string; alt: string; cand: Int32Array; count: number } | null = null;

  constructor(items: readonly T[], fields: FieldsOf<T>, weights: number[] = []) {
    this.items = items;
    const first = items.length ? fields(items[0]).length : weights.length || 1;
    this.F = first;
    this.weights = Array.from({ length: first }, (_, i) => weights[i] ?? 1);
    this.norm = new Array(items.length * first);
    this.masks = new Int32Array(items.length * first);
    const maskMemo = new Map<string, number>();
    const memo = new Map<string, string>();
    for (let i = 0; i < items.length; i++) {
      const fs = fields(items[i]);
      for (let f = 0; f < first; f++) {
        const raw = fs[f] ?? '';
        let v = memo.get(raw);
        if (v === undefined) { v = normalize(raw); memo.set(raw, v); }
        this.norm[i * first + f] = v;
        let m = maskMemo.get(v);
        if (m === undefined) { m = charMask(v); maskMemo.set(v, m); }
        this.masks[i * first + f] = m;
      }
    }
  }

  get size() { return this.items.length; }

  private scoreItem(i: number, toks: string[], tm: Int32Array, phrase: string | null): number {
    const F = this.F, base = i * F, norm = this.norm, w = this.weights, masks = this.masks;
    let total = 0;
    for (let t = 0; t < toks.length; t++) {
      let best = 0;
      for (let f = 0; f < F; f++) {
        if ((masks[base + f] & tm[t]) !== tm[t]) continue;
        const s = tokenScore(norm[base + f], toks[t]) * w[f];
        if (s > best) best = s;
      }
      if (best === 0) return 0;
      total += best;
    }
    if (phrase) for (let f = 0; f < F; f++) if (norm[base + f].includes(phrase)) { total += 25 * w[f]; break; }
    // Prefer shorter primary fields on ties ("Papercut" before "Papercut (Live)").
    return total - Math.min(4, norm[base].length / 25);
  }

  /** Best `limit` hits, highest score first (stable by item order on ties). */
  search(query: string, limit = 10): SearchHit<T>[] {
    const q = normalize(query);
    if (!q) { this.last = null; return []; }
    const alt = normalize(swapLayout(query));
    const useAlt = alt && alt !== q ? alt : '';
    const toks = q.split(' ');
    const altToks = useAlt ? useAlt.split(' ') : null;
    const tm = Int32Array.from(toks, charMask);
    const altTm = altToks ? Int32Array.from(altToks, charMask) : null;
    const phrase = toks.length > 1 ? q : null;
    const altPhrase = altToks && altToks.length > 1 ? useAlt : null;

    // Incremental: a longer query can only match a subset of the previous candidates.
    const prev = this.last;
    const narrow = !!prev && extends_(prev.q, q) && (!useAlt || (!!prev.alt && extends_(prev.alt, useAlt)));
    const n = this.items.length;
    const cand = new Int32Array(narrow ? prev!.count : n);
    let count = 0;

    const topI: number[] = [], topS: number[] = [];
    const scan = (i: number) => {
      let s = this.scoreItem(i, toks, tm, phrase);
      if (altToks) { const a = this.scoreItem(i, altToks, altTm!, altPhrase) * 0.9; if (a > s) s = a; }
      if (s <= 0) return;
      cand[count++] = i;
      if (topS.length === limit && s <= topS[limit - 1]) return;
      let k = topS.length < limit ? topS.length : limit - 1;
      while (k > 0 && topS[k - 1] < s) { topS[k] = topS[k - 1]; topI[k] = topI[k - 1]; k--; }
      topS[k] = s; topI[k] = i;
      if (topS.length > limit) { topS.length = limit; topI.length = limit; }
    };
    if (narrow) { const pc = prev!.cand; for (let j = 0; j < prev!.count; j++) scan(pc[j]); }
    else for (let i = 0; i < n; i++) scan(i);

    this.last = { q, alt: useAlt, cand, count };
    return topI.map((index, k) => ({ item: this.items[index], index, score: topS[k] }));
  }

  /** Number of items that matched the last query (for "and N more"). */
  get lastCount() { return this.last?.count ?? 0; }
}
