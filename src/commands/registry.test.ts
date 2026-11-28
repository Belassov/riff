import { describe, expect, it } from 'vitest';
import { comboFromEvent } from './registry';

describe('comboFromEvent', () => {
  it('uses physical key for letters (works on Russian layout)', () => {
    expect(comboFromEvent(new KeyboardEvent('keydown', { key: 'л', code: 'KeyK', ctrlKey: true }))).toBe('Ctrl+K');
  });
  it('space', () => { expect(comboFromEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space' }))).toBe('Space'); });
});
