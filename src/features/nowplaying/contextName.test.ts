import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/api', () => ({ api: { kind: 'mock', on: () => () => {} }, isTauri: false }));

import { loadLocale, setActive } from '@/i18n';
import ru from '@/i18n/locales/ru';
import type { Tree } from '@/i18n/types';
import { contextName, FILES_ADDED, FILES_OPENED } from './contextName';

describe('contextName', () => {
  afterAll(() => setActive('ru', ru as unknown as Tree));

  it('files opened before the UI reported its language read in the current one, not the stored English', async () => {
    // the backend names this context during startup — Rust's English default
    expect(contextName(FILES_OPENED, 'Opened files', [])).toBe('Открытые файлы');
    expect(contextName(FILES_ADDED, 'Added files', [])).toBe('Добавленные файлы');
    setActive('de', await loadLocale('de'));
    expect(contextName(FILES_OPENED, 'Открытые файлы', [])).not.toBe('Открытые файлы');
  });

  it('a playlist shows its current name; an unknown source keeps the stored text', () => {
    const pl = { id: 'p1', name: 'Road' } as Parameters<typeof contextName>[2][number];
    expect(contextName('p1', 'Old name', [pl])).toBe('Road');
    expect(contextName('album:7', 'Some album', [])).toBe('Some album');
  });
});
