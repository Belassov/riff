import { describe, expect, it } from 'vitest';
import type { Track } from '@/api/types';
import { HIDE_ALBUM, HIDE_GENRE, HIDE_YEAR, hiddenHit } from './filterWhy';

const tr = (artist: string, title: string, album: string, year: number | null = 2008, genre = 'Metal') => ({ artist, title, album, year, genre } as Track);
const sulfur = tr('Slipknot', 'Sulfur', 'All Hope Is Gone');

describe('hiddenHit', () => {
  it('names the hidden album when only it explains the match', () => {
    expect(hiddenHit(sulfur, 'gone', HIDE_ALBUM)).toEqual({ field: 'album', text: 'All Hope Is Gone', token: 'gone' });
  });
  it('says nothing when the match is on screen or the column is shown', () => {
    expect(hiddenHit(sulfur, 'sulf', HIDE_ALBUM)).toBeNull();
    expect(hiddenHit(sulfur, 'slipknot gone', 0)).toBeNull();
    expect(hiddenHit(sulfur, 'gone', HIDE_YEAR)).toBeNull();
  });
  it('mixed tokens: one on screen, one only in the hidden album', () => {
    expect(hiddenHit(sulfur, 'slipknot hope', HIDE_ALBUM)?.field).toBe('album');
  });
  it('the year column', () => {
    expect(hiddenHit(sulfur, '2008', HIDE_ALBUM | HIDE_YEAR)).toEqual({ field: 'year', text: '2008', token: '2008' });
  });
  it('explains matches through the hidden genre field', () => {
    expect(hiddenHit(sulfur, 'metal', HIDE_GENRE)).toEqual({ field: 'genre', text: 'Metal', token: 'metal' });
  });
  it('no match at all → null; wrong keyboard layout is tried', () => {
    expect(hiddenHit(sulfur, 'metallica', HIDE_ALBUM)).toBeNull();
    expect(hiddenHit(sulfur, 'пщту', HIDE_ALBUM)?.field).toBe('album');
  });
});
