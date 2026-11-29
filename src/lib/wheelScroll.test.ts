import { describe, expect, it } from 'vitest';
import { wheelPixels, WHEEL_SCALE } from './wheelScroll';

describe('wheel scrolling', () => {
  it('scrolls half of what the browser would', () => { expect(WHEEL_SCALE).toBe(0.5); });
  it('converts line and page deltas to pixels', () => {
    expect(wheelPixels({ deltaY: 100, deltaMode: 0 }, 500)).toBe(100);
    expect(wheelPixels({ deltaY: 3, deltaMode: 1 }, 500)).toBe(48);
    expect(wheelPixels({ deltaY: 1, deltaMode: 2 }, 500)).toBe(500);
  });
});
