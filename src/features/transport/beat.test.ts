import { expect, it, vi } from 'vitest';
import type { VizFrame } from '@/api/types';
import { usePlayer, vizFrameAt, vizRef } from '@/store/player';
import { beatState } from './beat';
import { PulseDetector } from './wavePulse';

const { listeners } = vi.hoisted(() => ({ listeners: new Set<(frame: VizFrame) => void>() }));
vi.mock('@/api', () => ({ api: {
  on: (event: string, cb: (frame: VizFrame) => void) => {
    if (event === 'player:viz') listeners.add(cb);
    return () => listeners.delete(cb);
  },
} }));

it('feeds the beat detector on the engine clock and displays both frames of a pair', () => {
  using clock = vi.spyOn(performance, 'now').mockReturnValue(5000);
  using feed = vi.spyOn(PulseDetector.prototype, 'frame');
  using rewarm = vi.spyOn(PulseDetector.prototype, 'rewarm');
  usePlayer.setState({ status: 'playing' });
  const send = (heardAtMs: number, level: number) => {
    const f: VizFrame = { heardAtMs, bands: Array(36).fill(level), onset: level, peakL: level, peakR: level, rmsL: level, rmsR: level };
    for (const listener of listeners) listener(f);
    return f;
  };

  const peak = send(1200, 1), quiet = send(1216, 0);
  expect(vizRef.frame).toBe(quiet);
  expect(vizFrameAt(5000)).toBe(peak);
  expect(beatState(5000).level).toBeGreaterThan(0.8);
  clock.mockReturnValue(5017);
  expect(vizFrameAt(5017)).toBe(quiet);
  beatState(5017);

  // IPC stalls do not rewarm the detector or stretch the audio between consecutive samples.
  clock.mockReturnValue(5900);
  const third = send(1234, 0), fourth = send(1251, 0);
  expect(feed.mock.calls).toEqual([[peak, 1 / 60], [quiet, 0.016], [third, 0.018], [fourth, 0.017]]);
  expect(rewarm).not.toHaveBeenCalled();
  // A genuine break on the producer clock does rewarm, even if delivery is bunched.
  send(2400, 0);
  expect(rewarm).toHaveBeenCalledOnce();
});
