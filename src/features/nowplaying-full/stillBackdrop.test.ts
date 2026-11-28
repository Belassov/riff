import { describe, expect, it } from 'vitest';
import { stillCoverRaster } from './stillBackdrop';

describe('still cover raster', () => {
  it('crops a square cover to the center of a wide layer', () => {
    expect(stillCoverRaster(2560, 1440, 128, 128)).toEqual({
      width: 128, height: 72, blur: 3.2, sx: 0, sy: 28, sw: 128, sh: 72,
    });
  });

  it('crops a landscape cover to the center of a portrait layer', () => {
    expect(stillCoverRaster(500, 1000, 128, 64)).toEqual({
      width: 64, height: 128, blur: 8.192, sx: 48, sy: 0, sw: 32, sh: 64,
    });
  });

  it('keeps a tiny layer at its original resolution and blur radius', () => {
    expect(stillCoverRaster(80, 60, 80, 60)).toEqual({
      width: 80, height: 60, blur: 64, sx: 0, sy: 0, sw: 80, sh: 60,
    });
  });
});
