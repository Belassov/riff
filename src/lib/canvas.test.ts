import { afterEach, describe, expect, it, vi } from 'vitest';

/** Drive the shared ticker with a fake display: `hz` frames a second for `ms`. Returns call times per callback. */
async function run(hz: number, ms: number, setup: (add: typeof import('./canvas').addTick) => void) {
  vi.resetModules();
  let queued: FrameRequestCallback | null = null;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { queued = cb; return 1; });
  const { addTick } = await import('./canvas');
  setup(addTick);
  for (let t = 1000; t < 1000 + ms; t += 1000 / hz) {
    const cb = queued as FrameRequestCallback | null; queued = null;
    if (!cb) break;
    cb(t);
  }
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('shared ticker', () => {
  it.each([60, 120, 144, 165, 199, 240])('runs ≈ 60 times a second on a %i Hz display', async (hz) => {
    const at: number[] = [];
    await run(hz, 2000, (add) => { add((now) => at.push(now)); });
    expect(at.length / 2).toBeGreaterThan(hz < 60 ? hz - 2 : 57);
    expect(at.length / 2).toBeLessThanOrEqual(61);
    // no gap longer than two 60 Hz frames (no stutter from the cap itself)
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1]).toBeLessThan(2 * (1000 / 60) + 1);
  });

  it('a full-rate callback runs on every display frame while it asks to', async () => {
    const capped: number[] = [], full: number[] = [];
    let busy = true;
    await run(200, 1000, (add) => {
      add((now) => capped.push(now));
      add((now) => { full.push(now); if (now > 1500) busy = false; }, { fullRate: () => busy });
    });
    expect(full.filter((t) => t <= 1500).length).toBeGreaterThan(95); // 200 Hz for the first half second
    expect(full.filter((t) => t > 1505).length).toBeLessThan(33); // then back to ≈ 60 Hz
    expect(capped.length).toBeLessThanOrEqual(61);
  });

  it('stops requesting frames when nothing is registered', async () => {
    let frames = 0;
    vi.resetModules();
    let queued: FrameRequestCallback | null = null;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames++; queued = cb; return 1; });
    const { addTick } = await import('./canvas');
    const remove = addTick(() => remove());
    (queued as unknown as FrameRequestCallback)(0);
    expect(frames).toBe(1);
  });
});
