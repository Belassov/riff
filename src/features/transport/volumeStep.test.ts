import { beforeEach, describe, expect, it, vi } from 'vitest';

const setVolume = vi.fn(async (_v: number) => {});
vi.mock('@/api', () => ({ api: { kind: 'mock', on: () => () => {}, setVolume: (v: number) => setVolume(v) }, isTauri: false }));

import { usePlayer } from '@/store/player';
import { HOLD_MS, setVolumeTo, targetVolume, wheelAcc, wheelSteps } from './volumeStep';

const engine = (volume: number) => usePlayer.setState({ ...usePlayer.getState(), volume }, true);

describe('volume steps', () => {
  beforeEach(() => { setVolume.mockClear(); engine(0.5); targetVolume(1e12); /* drop any pending value */ });

  it('steps add up before the engine answers (4 × +5 % from 50 % → 70 %)', () => {
    let now = 1000;
    for (let i = 0; i < 4; i++) setVolumeTo(targetVolume(now) + 0.05, (now += 15));
    expect(setVolume.mock.calls.map((c) => c[0])).toEqual([0.55, 0.6, 0.65, 0.7]);
    // a throttled, older state arrives: the next step still starts from what was asked for
    engine(0.6);
    expect(targetVolume(now + 20)).toBe(0.7);
    // the engine catches up → the store is the truth again
    engine(0.7);
    expect(targetVolume(now + 30)).toBe(0.7);
    engine(0.3); // e.g. the sleep-timer fade
    expect(targetVolume(now + 40)).toBe(0.3);
  });

  it('a value the engine never confirms expires', () => {
    setVolumeTo(0.9, 1000);
    expect(targetVolume(1000 + HOLD_MS - 1)).toBe(0.9);
    expect(targetVolume(1000 + HOLD_MS + 1)).toBe(0.5);
  });

  it('clamps and rounds to 1 %', () => {
    expect(setVolumeTo(1.04, 0)).toBe(1);
    expect(setVolumeTo(-0.2, 0)).toBe(0);
    expect(setVolumeTo(0.333, 0)).toBe(0.33);
  });
});

describe('wheel steps', () => {
  it('a mouse notch is one step, up = louder', () => {
    const w = wheelAcc();
    expect(wheelSteps(w, { deltaY: -100, deltaMode: 0 }, 0)).toBe(1);
    expect(wheelSteps(w, { deltaY: 100, deltaMode: 0 }, 10)).toBe(-1);
    expect(wheelSteps(w, { deltaY: 66, deltaMode: 0 }, 20)).toBe(-1); // zoomed page
    expect(wheelSteps(w, { deltaY: -3, deltaMode: 1 }, 30)).toBe(1); // line mode
  });
  it('touchpad slices add up to one step per 100 units', () => {
    const w = wheelAcc();
    let steps = 0;
    for (let i = 0; i < 25; i++) steps += wheelSteps(w, { deltaY: -12, deltaMode: 0 }, i * 8); // 300 units
    expect(steps).toBe(3);
  });
  it('a direction change or a pause drops the remainder', () => {
    const w = wheelAcc();
    expect(wheelSteps(w, { deltaY: -40, deltaMode: 0 }, 0)).toBe(0);
    expect(wheelSteps(w, { deltaY: 40, deltaMode: 0 }, 10)).toBe(0);
    expect(wheelSteps(w, { deltaY: 40, deltaMode: 0 }, 20)).toBe(0); // 80 down, not 40 - 40 + 40
    expect(wheelSteps(w, { deltaY: 40, deltaMode: 0 }, 30)).toBe(-1);
    expect(wheelSteps(w, { deltaY: -45, deltaMode: 0 }, 40)).toBe(0);
    expect(wheelSteps(w, { deltaY: -45, deltaMode: 0 }, 2000)).toBe(0); // stale: starts again from 45
    expect(wheelSteps(w, { deltaY: -45, deltaMode: 0 }, 2010)).toBe(0);
    expect(wheelSteps(w, { deltaY: -45, deltaMode: 0 }, 2020)).toBe(1);
  });
});
