import { describe, expect, it } from 'vitest';
import { thumbSize } from './thumb';

describe('thumbSize', () => {
  it('rounds up to a backend bucket', () => {
    expect(thumbSize(17, 1)).toBe(64);
    expect(thumbSize(34, 2)).toBe(64); // 68 px from a 64 px file: within the slack
    expect(thumbSize(46, 2)).toBe(128);
    expect(thumbSize(168, 1)).toBe(256);
    expect(thumbSize(200, 1.5)).toBe(512);
  });
  it('grid covers a few px over a bucket stay in it (4× less decoded memory)', () => {
    expect(thumbSize(251, 1)).toBe(256);
    expect(thumbSize(280, 1)).toBe(256);
    expect(thumbSize(290, 1)).toBe(512);
    expect(thumbSize(70, 1)).toBe(64);
    expect(thumbSize(140, 2)).toBe(256);
  });
  it('hero covers are never upscaled', () => {
    expect(thumbSize(380, 1)).toBe(512);
    expect(thumbSize(520, 1)).toBe(1024);
    expect(thumbSize(560, 2)).toBe(1024);
    expect(thumbSize(4000, 2)).toBe(1024);
  });
});
