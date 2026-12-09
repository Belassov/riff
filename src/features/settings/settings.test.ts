import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { matchesSetting, searchTokens } from './rows';

const SRC = join(__dirname, '..', '..');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');

describe('settings search', () => {
  it('tokenizes the query (case, ё, extra spaces)', () => {
    expect(searchTokens('')).toBeNull();
    expect(searchTokens('   ')).toBeNull();
    expect(searchTokens('  Трей  ЁЛКА ')).toEqual(['трей', 'елка']);
  });

  it('every token must occur in label + keywords + section title', () => {
    const hay = 'Закрывать в трей крестик свернуть фон Окно и трей tray';
    expect(matchesSetting(['трей'], hay)).toBe(true);
    expect(matchesSetting(['tray', 'крест'], hay)).toBe(true);
    expect(matchesSetting(['трей', 'discord'], hay)).toBe(false);
    expect(matchesSetting(['ещё'.replace('ё', 'е')], 'Ещё одна настройка')).toBe(true);
  });
});

describe('settings map (AGENTS.md «Where settings live»)', () => {
  const TABS = ['features/settings/SoundTab.tsx', 'features/settings/LibraryTab.tsx', 'features/settings/SystemTab.tsx', 'features/settings/AboutTab.tsx', 'features/headphones/HeadphonesTab.tsx', 'features/duplicates/LibraryTools.tsx'];
  const rowIds = (src: string) => [...src.matchAll(/<Row id="([^"]+)"/g)].map((m) => m[1]);

  it('row ids are unique across the settings tabs — one home per setting', () => {
    const ids = TABS.flatMap((f) => rowIds(read(f)));
    expect(ids.length).toBeGreaterThan(25);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  it('every row has a label and search keywords', () => {
    for (const f of TABS) {
      const rows = [...read(f).matchAll(/<Row id="([^"]+)"([^>]*)>/g)];
      for (const [, id, attrs] of rows) {
        expect(attrs, `${f}: Row ${id} needs label`).toMatch(/label=("[^"]+"|\{t\('[^']+'\)\})/);
        expect(attrs, `${f}: Row ${id} needs kw`).toMatch(/kw=("[^"]+"|\{t\('[^']+'\)\})/);
      }
    }
  });

  it('the tabs do not keep a private copy of backend settings (single source of truth = the stores)', () => {
    for (const f of readdirSync(join(SRC, 'features/settings')).filter((n) => n.endsWith('.tsx'))) {
      expect(read(`features/settings/${f}`), f).not.toMatch(/api\.(get|set)(Audio|Headphone|System)Settings/);
    }
  });

  it('the «Оформление» drawer controls are listed for the settings search', () => {
    const elsewhere = read('features/settings/elsewhere.ts');
    // every UiSettings key the drawer edits is findable through elsewhere.ts
    for (const key of ['style', 'density', 'columns', 'panels', 'zoom', 'animations', 'wavePulse', 'accentFromCover', 'customCovers', 'timeRemaining', 'npFull']) {
      expect(elsewhere, key).toContain(`'ui.${key}'`);
    }
  });
});
