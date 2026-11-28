import { describe, expect, it } from 'vitest';
import { clampZoom, stepZoom, zoomLabel, ZOOM_STEPS } from './zoom';

describe('ui zoom', () => {
  it('steps through 80 … 150 % and stops at the ends', () => {
    expect(stepZoom(1, 1)).toBe(1.1);
    expect(stepZoom(1.1, 1)).toBe(1.25);
    expect(stepZoom(1.5, 1)).toBe(1.5);
    expect(stepZoom(1, -1)).toBe(0.9);
    expect(stepZoom(0.8, -1)).toBe(0.8);
    expect(stepZoom(1.2, 1)).toBe(1.25); // off-grid value (hand-edited ui.json) snaps to the next step
    expect(stepZoom(1.2, -1)).toBe(1.1);
  });
  it('clamps and labels', () => {
    expect(clampZoom(3)).toBe(ZOOM_STEPS[ZOOM_STEPS.length - 1]);
    expect(clampZoom(0.1)).toBe(0.8);
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(zoomLabel(1.25)).toBe('125 %');
  });
});
