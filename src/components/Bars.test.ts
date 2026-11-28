import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => { vi.unstubAllGlobals(); document.documentElement.dataset.motion = ''; });

function bars() {
  const el = document.createElement('span');
  for (let i = 0; i < 3; i++) el.appendChild(document.createElement('i'));
  return el;
}
const scales = (el: HTMLElement) => [...el.children].map((c) => (c as HTMLElement).style.transform);

describe('now playing bars', () => {
  it('bounce between .3 and 1, a third of a period apart', async () => {
    const { barScale } = await import('./Bars');
    for (let t = 0; t < 900; t += 37) for (let i = 0; i < 3; i++) {
      const v = barScale(t, i);
      expect(v).toBeGreaterThanOrEqual(0.3 - 1e-9);
      expect(v).toBeLessThanOrEqual(1 + 1e-9);
    }
    expect(barScale(0, 0)).toBeCloseTo(0.3);
    expect(barScale(450, 0)).toBeCloseTo(1);
    expect(barScale(0, 1)).toBeCloseTo(barScale(300, 0));
  });

  it('animate at ≈ 12 fps from the shared ticker while playing; paused = drawn once, not animated', async () => {
    vi.resetModules();
    let queued: FrameRequestCallback | null = null;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { queued = cb; return 1; });
    const { trackBars, liveBars } = await import('./Bars');
    const playing = bars(), paused = bars();
    const stop = trackBars(playing, false);
    trackBars(paused, true);
    expect(liveBars()).toBe(1);
    const frozen = scales(paused);
    expect(frozen.every((s) => /^scaleY\(/.test(s))).toBe(true);
    let changes = 0, prev = scales(playing).join();
    for (let t = 0; t < 1000; t += 5) { // 200 Hz display, 1 s
      const cb = queued as FrameRequestCallback | null; queued = null; cb?.(t);
      const cur = scales(playing).join(); if (cur !== prev) { changes++; prev = cur; }
    }
    expect(changes).toBeGreaterThanOrEqual(10);
    expect(changes).toBeLessThanOrEqual(13);
    expect(scales(paused)).toEqual(frozen);
    stop();
    expect(liveBars()).toBe(0);
  });

  it('motion off → a static mark', async () => {
    vi.resetModules();
    vi.stubGlobal('requestAnimationFrame', () => 1);
    document.documentElement.dataset.motion = 'off';
    const { trackBars } = await import('./Bars');
    const el = bars();
    trackBars(el, false)();
    expect(scales(el)).toEqual(['scaleY(0.55)', 'scaleY(1)', 'scaleY(0.75)']);
  });
});
