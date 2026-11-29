import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DuplicateGroup, HeadphoneSearchResult, HeadphoneSettings, HistoryStats, StatsRange } from '@/api/types';
import { DuplicatesModal } from '@/features/duplicates/DuplicatesModal';
import { HeadphonesTab } from '@/features/headphones/HeadphonesTab';
import { StatsView } from '@/features/stats/StatsView';
import { t } from '@/i18n';
import { deferred } from '@/lib/testDeferred';
import { useHeadphones } from '@/store/headphones';
import { useLibrary } from '@/store/library';
import { usePlaylists } from '@/store/playlists';
import { useUi } from '@/store/ui';

const calls = vi.hoisted(() => ({ findDuplicates: vi.fn(), historyStats: vi.fn(), searchHeadphoneProfiles: vi.fn() }));
vi.mock('@/api', () => ({ api: { ...calls, on: () => () => {} }, isTauri: false }));
vi.mock('@/actions', () => ({ openAlbum: vi.fn(), playTracks: vi.fn() }));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useLibrary.setState(useLibrary.getInitialState(), true);
  usePlaylists.setState(usePlaylists.getInitialState(), true);
  useHeadphones.setState(useHeadphones.getInitialState(), true);
  useUi.setState({ modal: null });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function byText(text: string) {
  const button = [...host.querySelectorAll('button')].find((button) => button.textContent === text);
  expect(button).toBeDefined();
  return button!;
}

const result = (name: string): HeadphoneSearchResult => ({ id: name, name, source: 'AutoEQ', rig: null, form: '', cached: false });

it('ignores out-of-order headphone searches and invalidates a pending search when shortened', async () => {
  vi.useFakeTimers();
  const settings: HeadphoneSettings = { enabled: false, profile: null, strength: 1, bassStrength: 1, crossfeed: 'off' };
  useHeadphones.setState({ s: settings });
  const older = deferred<HeadphoneSearchResult[]>();
  const newer = deferred<HeadphoneSearchResult[]>();
  const cleared = deferred<HeadphoneSearchResult[]>();
  calls.searchHeadphoneProfiles.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise).mockReturnValueOnce(cleared.promise);
  act(() => root.render(<HeadphonesTab />));
  const input = host.querySelector<HTMLInputElement>('.hp-search input')!;
  const change = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  change('HD 600');
  act(() => vi.advanceTimersByTime(220));
  change('HD 650');
  act(() => vi.advanceTimersByTime(220));
  await act(async () => newer.resolve([result('HD 650')]));
  await act(async () => older.reject(new Error('obsolete error')));
  expect(host.querySelector('[role="listbox"]')?.textContent).toContain('HD 650');
  expect(host.textContent).not.toContain('obsolete error');

  change('MDR');
  act(() => vi.advanceTimersByTime(220));
  change('M');
  await act(async () => cleared.resolve([result('MDR-7506')]));
  expect(host.querySelector('[role="listbox"]')).toBeNull();
  expect(host.querySelector('.hp-spin')).toBeNull();
  change('DT 770');
  act(() => root.render(null));
  act(() => vi.advanceTimersByTime(220));
  expect(calls.searchHeadphoneProfiles.mock.calls).toEqual([['HD 600'], ['HD 650'], ['MDR']]);
});

const stats = (range: StatsRange, plays: number): HistoryStats => ({
  range, plays, from: null, seconds: 200, totalPlays: 30, firstPlayAt: null,
  tracks: 1, artists: 1, albums: 1, topArtists: [], topAlbums: [], topTracks: [], heat: [],
  hiresSeconds: 0, losslessSeconds: 0, lossySeconds: 0, codecs: [],
  newTracks: 0, newAlbums: 0, newArtists: 0, newAlbumList: [], streak: 0, bestStreak: 0,
});

it('labels and dims the previous stats period, replaces it on failure and retries the selected period', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const week = deferred<HistoryStats>();
  const year = deferred<HistoryStats>();
  const retry = deferred<HistoryStats>();
  calls.historyStats.mockResolvedValueOnce(stats('month', 17)).mockReturnValueOnce(week.promise).mockReturnValueOnce(year.promise).mockReturnValueOnce(retry.promise);
  await act(async () => root.render(<StatsView />));
  act(() => byText(t('stats.range.week')).click());
  expect(host.querySelector('.st-results[data-stale]')?.textContent).toContain('17');
  expect(host.querySelector('[role="status"]')?.textContent).toContain(t('stats.range.month'));
  act(() => byText(t('stats.range.year')).click());
  await act(async () => year.reject(new Error('load failed')));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(t('stats.loadFailed'));
  expect(host.querySelector('.st-results')).toBeNull();
  await act(async () => week.resolve(stats('week', 19)));
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  act(() => byText(t('common.action.retry')).click());
  await act(async () => retry.resolve(stats('year', 23)));
  expect(calls.historyStats.mock.calls).toEqual([['month'], ['week'], ['year'], ['year']]);
  expect(host.querySelector('.st-results[data-stale]')).toBeNull();
  expect(host.querySelector('.st-results')?.textContent).toContain('23');
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it('disables duplicate actions for stale results and ignores an older criterion response', async () => {
  const scrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  try {
    const groups: DuplicateGroup[] = [{ tracks: [{ id: 1, fileSize: 100 }, { id: 2, fileSize: 50 }] }];
    const withinAlbum = deferred<DuplicateGroup[]>();
    const acrossAlbums = deferred<DuplicateGroup[]>();
    calls.findDuplicates.mockResolvedValueOnce(groups).mockReturnValueOnce(withinAlbum.promise).mockReturnValueOnce(acrossAlbums.promise);
    usePlaylists.setState({ list: [{ id: 'playlist', name: 'Playlist', kind: 'normal', trackIds: [2] }] });
    await act(async () => root.render(<DuplicatesModal />));
    const swap = () => host.querySelector<HTMLButtonElement>('.ov-head-actions button')!;
    const criterion = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(swap().disabled).toBe(false);
    act(() => criterion.click());
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t('dupes.stale'));
    expect(swap().disabled).toBe(true);
    act(() => criterion.click());
    await act(async () => acrossAlbums.resolve([]));
    await act(async () => withinAlbum.resolve(groups));
    expect(calls.findDuplicates.mock.calls).toEqual([[false], [true], [false]]);
    expect(host.textContent).toContain(t('dupes.noneLibrary'));
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(swap().disabled).toBe(true);
  } finally {
    if (scrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', scrollTo);
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
  }
});
