import { foldText, MAX_GAP, normalize, REACH_LEN, swapLayout, tokenScore } from './searchIndex';

type Range = [number, number];

/** Called for displayed hits only. The index's full-library scoring path keeps no match positions. */
function positions(field: string, token: string): number[] {
  const first = field.indexOf(token);
  if (first !== -1) {
    const word = field.indexOf(' ' + token);
    const start = first === 0 || word === -1 ? first : word + 1;
    return Array.from({ length: token.length }, (_, i) => start + i);
  }

  // Trace a valid fuzzy hit, backtracking if an early occurrence strands the next letter.
  const limit = Math.min(field.length, REACH_LEN), path: number[] = [];
  const failed = new Set<number>();
  function find(letter: number, previous: number): boolean {
    if (letter === token.length) return true;
    const key = letter * (limit + 1) + previous + 1;
    if (failed.has(key)) return false;
    for (let p = field.indexOf(token[letter], previous + 1); p !== -1 && p < limit; p = field.indexOf(token[letter], p + 1)) {
      const wordStart = p === 0 || field[p - 1] === ' ';
      if (!wordStart && (previous === -1 || p - previous - 1 > MAX_GAP)) continue;
      path.push(p);
      if (find(letter + 1, p)) return true;
      path.pop();
    }
    failed.add(key);
    return false;
  }
  find(0, -1);
  return path;
}

/** Original UTF-16 offsets for folded characters, including ligatures, accents and collapsed punctuation. */
function sourceOffsets(text: string): Range[] {
  const offsets: Range[] = [];
  let space = true;
  for (const match of text.matchAll(/.\p{M}*/gsu)) {
    const range: Range = [match.index!, match.index! + match[0].length];
    const folded = foldText(match[0]);
    for (let i = 0; i < folded.length; i++) {
      const nextSpace = folded[i] === ' ';
      if (!space || !nextSpace) offsets.push(range);
      space = nextSpace;
    }
  }
  return offsets;
}

/** Ranges refer to the original label, even when the match used the other keyboard layout. */
export function matchRanges(text: string, query: string): Range[] {
  if (!query.trim()) return [];
  const field = normalize(text);
  const direct = normalize(query).split(' ').filter(Boolean);
  const swapped = normalize(swapLayout(query)).split(' ').filter(Boolean);
  const matched = new Set<number>();
  for (const tokens of [direct, swapped]) {
    const phrase = tokens.join(' ');
    if (tokens.length > 1 && field.includes(phrase)) {
      for (const pos of positions(field, phrase)) if (field[pos] !== ' ') matched.add(pos);
      break;
    }
    for (const token of tokens) {
      if (!tokenScore(field, token)) continue;
      for (const pos of positions(field, token)) matched.add(pos);
    }
    if (matched.size) break;
  }
  if (!matched.size) return [];
  const offsets = sourceOffsets(text);
  const ranges: Range[] = [];
  for (const pos of [...matched].sort((a, b) => a - b)) {
    const [start, end] = offsets[pos];
    const last = ranges.at(-1);
    if (last && last[1] >= start) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }
  return ranges;
}
