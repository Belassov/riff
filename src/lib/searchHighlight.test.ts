import { describe, expect, it } from 'vitest';
import { matchRanges } from './searchHighlight';

const marked = (text: string, query: string) => matchRanges(text, query).map(([a, b]) => text.slice(a, b));

describe('palette highlights', () => {
  it('preserves original accents, ligatures, punctuation and the keyboard layout', () => {
    expect(marked('«Déjà… Œuvre»', 'deja oeuvre')).toEqual(['Déjà', 'Œuvre']);
    expect(marked('Cafe\u0301', 'cafe')).toEqual(['Cafe\u0301']);
    expect(marked('Muse', 'ьгы')).toEqual(['Mus']);
    expect(marked('Butterfly — Fly', 'fly')).toEqual(['Fly']);
    expect(marked('Run Run Run', 'run run run')).toEqual(['Run', 'Run', 'Run']);
  });
  it('highlights only reachable letters of a fuzzy hit', () => {
    expect(marked('Hybrid Theory', 'hbt')).toEqual(['H', 'b', 'T']);
    expect(marked('la lnk linkin', 'lnkn').join('')).toBe('lnkn');
    expect(marked('MU', 'x')).toEqual([]);
  });
});
