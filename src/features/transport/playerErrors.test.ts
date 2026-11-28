import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/api', () => ({
  api: {
    kind: 'mock', on: () => () => {}, play: vi.fn(async () => {}), revealInExplorer: vi.fn(async () => {}),
    getAudioSettings: vi.fn(async () => ({ mode: 'exclusive' })), setAudioSettings: vi.fn(async () => {}),
  },
  isTauri: false,
}));

import type { PlayerState } from '@/api/types';
import { usePlayer } from '@/store/player';
import { useUi } from '@/store/ui';
import { errorKind, useDeviceError, usePlayFail } from './playerErrors';

const base = (): PlayerState => ({ ...usePlayer.getState(), status: 'playing', trackId: 1, lastError: null, lastErrorKind: null, lastErrorTrackId: null, lastErrorPath: null, loading: false, output: null });
const push = (patch: Partial<PlayerState>) => usePlayer.setState({ ...usePlayer.getState(), ...patch }, true);
const toasts = () => useUi.getState().toasts.map((t) => t.text);

describe('playback errors → user', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 60_000); // a fresh burst window for every test
    usePlayer.setState(base(), true);
    useUi.setState({ toasts: [] });
    usePlayFail.setState({ ids: {} });
    useDeviceError.setState({ error: null });
  });

  it('recovers the kind from the message of an older backend', () => {
    expect(errorKind({ lastError: 'Вывод звука недоступен: busy', lastErrorKind: null })).toBe('deviceFormat');
    expect(errorKind({ lastError: 'Ошибка устройства вывода: gone', lastErrorKind: null })).toBe('deviceLost');
    expect(errorKind({ lastError: 'Не удалось открыть a.flac: file not found', lastErrorKind: null })).toBe('fileNotFound');
    expect(errorKind({ lastError: 'Ошибка декодирования: bad frame', lastErrorKind: null })).toBe('decode');
    expect(errorKind({ lastError: 'x', lastErrorKind: 'network' })).toBe('network');
  });

  it('a missing file: one toast with «Потерянные файлы» (not «Показать в Проводнике»), the row is marked, the same state is not repeated', () => {
    push({ lastError: 'Файл не найден', lastErrorKind: 'fileNotFound', lastErrorTrackId: 7, lastErrorPath: 'E:\\music\\a\\gone.flac' });
    expect(toasts()).toEqual(['Файл не найден: gone.flac']);
    expect(useUi.getState().toasts[0].action?.label).toBe('Потерянные файлы');
    expect(usePlayFail.getState().ids[7]).toBe('Файл не найден');
    push({ volume: 0.3 }); // another state event carrying the same error
    expect(toasts()).toHaveLength(1);
    expect(useDeviceError.getState().error).toBeNull();
  });

  it('a damaged file keeps «Показать в Проводнике»', () => {
    push({ lastError: 'Файл повреждён', lastErrorKind: 'decode', lastErrorTrackId: 8, lastErrorPath: 'E:\\music\\a\\bad.flac' });
    expect(useUi.getState().toasts[0].action?.label).toBe('Показать в Проводнике');
  });

  it('several tracks failing in a row are coalesced into one summary', () => {
    for (const id of [1, 2, 3, 4]) push({ lastError: 'Файл не найден', lastErrorKind: 'fileNotFound', lastErrorTrackId: id, lastErrorPath: `E:\\m\\${id}.flac` });
    expect(toasts()).toHaveLength(1);
    vi.advanceTimersByTime(1600);
    expect(toasts()).toHaveLength(2);
    expect(toasts()[1]).toContain('3 трека пропущено');
    expect(Object.keys(usePlayFail.getState().ids)).toHaveLength(4);
  });

  it('a busy output device: a persistent bar (no toast), cleared when sound is back', () => {
    push({ status: 'paused', lastError: 'Вывод звука недоступен', lastErrorKind: 'deviceBusy' });
    expect(useDeviceError.getState().error?.kind).toBe('deviceBusy');
    push({ status: 'playing', lastError: null, lastErrorKind: null, output: { deviceId: 'd', deviceName: 'DAC', mode: 'shared', sampleRate: 48000, bitDepth: 32, bitPerfect: false } });
    expect(useDeviceError.getState().error).toBeNull();
  });

  it('a lost device waits for the engine to retry before showing the bar', () => {
    push({ status: 'paused', lastError: 'Ошибка устройства вывода', lastErrorKind: 'deviceLost' });
    expect(useDeviceError.getState().error).toBeNull();
    vi.advanceTimersByTime(4300);
    expect(useDeviceError.getState().error?.kind).toBe('deviceLost');
  });

  it('a track that plays again loses its mark', () => {
    push({ lastError: 'Файл повреждён', lastErrorKind: 'decode', lastErrorTrackId: 9, lastErrorPath: null });
    expect(usePlayFail.getState().ids[9]).toBe('Файл повреждён');
    push({ status: 'playing', trackId: 9, lastError: null, lastErrorKind: null, lastErrorTrackId: null });
    expect(usePlayFail.getState().ids[9]).toBeUndefined();
  });
});
