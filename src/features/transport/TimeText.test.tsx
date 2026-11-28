import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addTick } from '@/lib/canvas';
import { formatTime } from '@/lib/format';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { TimeText } from './TimeText';
import { setScrub } from './waveData';

vi.mock('@/lib/canvas', () => ({ addTick: vi.fn(() => () => {}) }));
vi.mock('@/lib/format', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/format')>();
  return { ...actual, formatTime: vi.fn(actual.formatTime) };
});

describe('TimeText', () => {
  let host: HTMLDivElement;
  let root: Root;
  const start = 1_000_000;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    vi.clearAllMocks();
    host = document.createElement('div');
    root = createRoot(host);
    usePlayer.setState({ trackId: 1, duration: 10.25, position: 2, positionAt: start, status: 'playing' });
  });

  afterEach(() => {
    act(() => root.unmount());
    setScrub(false);
    usePlayer.setState(usePlayer.getInitialState(), true);
    useSettings.setState({ timeRemaining: false });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const frame = (elapsedMs: number) => {
    vi.setSystemTime(start + elapsedMs);
    vi.mocked(addTick).mock.lastCall?.[0](elapsedMs);
  };

  it('formats position once per displayed second and updates during a scrub', () => {
    act(() => root.render(<TimeText />));
    expect(host.textContent).toBe('0:02');
    expect(addTick).toHaveBeenCalledOnce();
    frame(20);
    frame(999);
    expect(formatTime).toHaveBeenCalledOnce();

    frame(1000);
    expect(host.textContent).toBe('0:03');
    setScrub(true, 7.9);
    expect(host.textContent).toBe('0:07');
    setScrub(true, 7.1);
    expect(formatTime).toHaveBeenCalledTimes(3);
  });

  it('tracks remaining seconds and mode even within the same position second', () => {
    useSettings.setState({ timeRemaining: true });
    act(() => root.render(<TimeText kind="duration" />));
    expect(host.textContent).toBe('−0:08');
    frame(250);
    expect(formatTime).toHaveBeenCalledOnce();

    frame(251);
    expect(host.textContent).toBe('−0:07');
    setScrub(true, 0);
    expect(host.textContent).toBe('−0:10');
    useSettings.setState({ timeRemaining: false });
    expect(host.textContent).toBe('0:10');

    setScrub(true, 10.25);
    useSettings.setState({ timeRemaining: true });
    expect(host.textContent).toBe('−0:00');
    usePlayer.setState({ trackId: null });
    expect(host.textContent).toBe('0:00');
  });
});
