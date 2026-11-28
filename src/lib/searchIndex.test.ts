import { describe, expect, it } from 'vitest';
import { normalize, SearchIndex, swapLayout, tokenScore } from './searchIndex';

interface T { id: number; title: string; artist: string; album: string }

const WORDS = ['Black', 'Static', 'Glass', 'Echo', 'Iron', 'Neon', 'Silent', 'Burning', 'Cold', 'Signal', 'Ghost', 'Riot', 'Velvet', 'Hollow', 'Electric', 'Paper', 'Crimson', 'Ashes', 'Wire', 'Satellite', 'Machine', 'Fever', 'Ocean', 'Gravity', 'Мгла', 'Пепел', 'Сигнал', 'Кровь', 'Зима'];
const ARTISTS = ['Breaking Benjamin', 'Chevelle', 'Disturbed', 'Evanescence', 'Arctic Monkeys', 'Aphex Twin', 'Daft Punk', 'Deftones', 'Coldplay', 'Depeche Mode', 'Bad Omens', 'Alice in Chains', 'Crossfade', 'Celldweller', 'Fatboy Slim', 'Кино', 'Сплин', 'Би-2', 'Ария', 'Florence and the Machine'];

function rng(seed: number) { return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }; }

/** Same shape/size as the mock backend's big library (~9k tracks). */
function bigLibrary(): T[] {
  const r = rng(42); const out: T[] = [];
  const fixed: Array<[string, string, string]> = [
    ['Papercut', 'Linkin Park', 'Hybrid Theory'], ['Crawling', 'Linkin Park', 'Hybrid Theory'], ['In the End', 'Linkin Park', 'Hybrid Theory'],
    ['Super Massive', 'Muse', 'Absolution'], ['Supermassive Black Hole', 'Muse', 'Black Holes and Revelations'],
    ['Группа крови', 'Кино', 'Группа крови'], ['Ёлка', 'Ёлкин', 'Зелёный'], ['Déjà Vu', 'Beyoncé', 'B’Day'], ['Мой рок-н-ролл', 'Би-2', 'Мяу кисс ми'],
    ['Be Quiet and Drive (Far Away)', 'Deftones', 'Around the Fur'], ['Paper Thin', 'Someone', 'Superb'],
  ];
  for (const [title, artist, album] of fixed) out.push({ id: out.length + 1, title, artist, album });
  for (let a = 0; a < 960; a++) {
    const artist = ARTISTS[Math.floor(r() * ARTISTS.length)];
    const album = `${WORDS[Math.floor(r() * WORDS.length)]} ${WORDS[Math.floor(r() * WORDS.length)]}`;
    const n = 6 + Math.floor(r() * 9);
    for (let i = 0; i < n; i++) out.push({ id: out.length + 1, title: `${WORDS[Math.floor(r() * WORDS.length)]} ${WORDS[Math.floor(r() * WORDS.length)]}`, artist, album });
  }
  return out;
}

const make = (items: T[]) => new SearchIndex(items, (t) => [t.title, t.artist, t.album], [1, 0.85, 0.7]);

describe('normalize', () => {
  it('lowercases, ё→е, strips diacritics and punctuation', () => {
    expect(normalize('Ёлка')).toBe('елка');
    expect(normalize('Beyoncé — Déjà Vu!')).toBe('beyonce deja vu');
    expect(normalize('  Dear   Diary, ')).toBe('dear diary');
    expect(normalize('Би-2')).toBe('би 2');
  });
  it('keeps й (not turned into и)', () => { expect(normalize('Мой')).toBe('мой'); });
});

describe('swapLayout', () => {
  it('ru → en and en → ru', () => {
    expect(swapLayout('ыгзук')).toBe('super');
    expect(swapLayout('ghbdtn')).toBe('привет');
    expect(swapLayout('rbyj')).toBe('кино');
  });
});

describe('tokenScore', () => {
  it('ranks prefix > word start > substring > subsequence', () => {
    const prefix = tokenScore('papercut', 'pap');
    const word = tokenScore('thin paper', 'pap');
    const sub = tokenScore('wallpaper', 'pap');
    const subseq = tokenScore('pale apple', 'pap');
    expect(prefix).toBeGreaterThan(word);
    expect(word).toBeGreaterThan(sub);
    expect(sub).toBeGreaterThan(subseq);
    expect(subseq).toBeGreaterThan(0);
    expect(tokenScore('xpap', 'pq')).toBe(0);
  });
  it('subsequence must start at a word start', () => {
    expect(tokenScore('linkin park', 'lnkn')).toBeGreaterThan(0);
    expect(tokenScore('olinkin', 'lnkn')).toBe(0);
  });
  it('subsequence letters stay close together or start a word (no scattered-letter noise)', () => {
    expect(tokenScore('hybrid theory', 'hbt')).toBeGreaterThan(0);
    expect(tokenScore('supermassive black hole', 'spmsv')).toBeGreaterThan(0);
    expect(tokenScore('metallica', 'mtlca')).toBeGreaterThan(0);
    // «кино» is not «КоррекцИя НаушникОв», and its layout twin "rbyj" is not "Right … Billy … Jak"
    expect(tokenScore('коррекция наушников вкл выкл', 'кино')).toBe(0);
    expect(tokenScore('act right feat billy dean thomas vaaal future funk squad s jak 100 remix', 'rbyj')).toBe(0);
    expect(tokenScore('почти монохром как e ink ничего не отвлекает', 'кино')).toBe(0);
    // a later word start can succeed where the first one fails
    expect(tokenScore('la lnk linkin', 'lnkn')).toBeGreaterThan(0);
  });
});

describe('SearchIndex', () => {
  const items = bigLibrary();
  const idx = make(items);

  it('finds by title prefix first', () => {
    const hits = idx.search('paper', 5);
    expect(hits[0].item.title).toBe('Papercut');
  });

  it('multi-token query matches across fields (AND)', () => {
    const hits = idx.search('linkin crawl', 3);
    expect(hits[0].item.title).toBe('Crawling');
    expect(idx.search('linkin zzzz', 3)).toHaveLength(0);
  });

  it('Cyrillic and ё-insensitive', () => {
    expect(idx.search('группа', 3)[0].item.title).toBe('Группа крови');
    expect(idx.search('елка', 3)[0].item.title).toBe('Ёлка');
    expect(idx.search('ЁЛКА', 3)[0].item.title).toBe('Ёлка');
  });

  it('diacritics-insensitive', () => { expect(idx.search('deja vu', 3)[0].item.title).toBe('Déjà Vu'); });

  it('wrong keyboard layout: «ыгзук» finds "super", "uheggf" finds «группа»', () => {
    const hits = idx.search('ыгзук', 5).map((h) => h.item.title);
    expect(hits.slice(0, 2).sort()).toEqual(['Super Massive', 'Supermassive Black Hole']);
    expect(idx.search('uheggf', 3)[0].item.title).toBe('Группа крови');
  });

  it('subsequence fallback: "spmsv" finds Supermassive', () => {
    expect(idx.search('spmsv', 3).map((h) => h.item.title)).toContain('Supermassive Black Hole');
  });

  it('exact/shorter title ranks above longer one', () => {
    const hits = idx.search('super massive', 2).map((h) => h.item.title);
    expect(hits[0]).toBe('Super Massive');
  });

  it('incremental narrowing gives the same result as a fresh search', () => {
    const fresh = make(items);
    idx.search('s', 10);
    idx.search('si', 10); idx.search('sig', 10);
    const inc = idx.search('sign', 10).map((h) => h.index);
    expect(inc).toEqual(fresh.search('sign', 10).map((h) => h.index));
    // 2 → 3 letters turns on subsequence matching: must not be narrowed to the 2-letter substring hits
    idx.search('sp', 50);
    expect(idx.search('spm', 50).map((h) => h.index)).toEqual(fresh.search('spm', 50).map((h) => h.index));
    // backspace → full rescan
    expect(idx.search('sig', 10).map((h) => h.index)).toEqual(fresh.search('sig', 10).map((h) => h.index));
  });

  it('answers < 5 ms per keystroke on ~9k tracks', () => {
    expect(items.length).toBeGreaterThan(9000);
    const queries = ['linkin park', 'ыгзук ьфыышму', 'сигнал зима', 'electric', 'spmsv', 'breaking benjamin glass'];
    // warm up JIT
    for (let w = 0; w < 3; w++) for (const q of queries) { const ix = make(items); for (let i = 1; i <= q.length; i++) ix.search(q.slice(0, i), 6); }
    // Each typing sequence runs 3× on fresh indexes; per keystroke keep the best run (filters scheduler noise).
    const times: number[] = [];
    for (const q of queries) {
      const best = new Array(q.length).fill(Infinity);
      for (let rep = 0; rep < 3; rep++) {
        const ix = make(items);
        for (let i = 1; i <= q.length; i++) {
          const t0 = performance.now(); ix.search(q.slice(0, i), 6); best[i - 1] = Math.min(best[i - 1], performance.now() - t0);
        }
      }
      times.push(...best);
    }
    // cold (non-incremental) single queries
    const cold: number[] = [];
    for (const q of queries) { idx.search('', 1); const t1 = performance.now(); idx.search(q, 6); cold.push(performance.now() - t1); }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)];
    const p95 = times[Math.floor(times.length * 0.95)];
    const t0 = performance.now(); make(items); const build = performance.now() - t0;
    console.log(`search ${items.length} tracks: median ${median.toFixed(2)} ms, p95 ${p95.toFixed(2)} ms, max ${times[times.length - 1].toFixed(2)} ms, cold max ${Math.max(...cold).toFixed(2)} ms, build ${build.toFixed(1)} ms`);
    expect(median).toBeLessThan(5);
    expect(p95).toBeLessThan(5);
  });
});
