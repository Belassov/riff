import { describe, expect, it, vi } from 'vitest';
import { api } from '@/api';
import { defaults, loadSettings, migratePanelCover, PANEL_COVERS, useSettings } from './settings';

describe('saved panel cover size', () => {
  it('preserves the visibility chosen before cover sizes were introduced', () => {
    expect(migratePanelCover(true)).toBe('big');
    expect(migratePanelCover(false)).toBe('off');
  });

  it.each(PANEL_COVERS)('keeps the saved %s size', (size) => {
    expect(migratePanelCover(size)).toBe(size);
  });

  it('uses the large cover and card by default', () => {
    expect(migratePanelCover(undefined)).toBe('big');
    expect(migratePanelCover('unknown')).toBe('big');
    expect(defaults.miniVariant).toBe('card');
  });

  it('loads a partial legacy panels object together with the saved mini layout', async () => {
    vi.spyOn(api, 'loadUiState').mockResolvedValueOnce({ panels: { cover: false, viz: false }, miniVariant: 'strip' });
    try {
      await loadSettings();
      expect(useSettings.getState().panels).toEqual({ ...defaults.panels, cover: 'off', viz: false });
      expect(useSettings.getState().miniVariant).toBe('strip');
    } finally {
      vi.restoreAllMocks();
      useSettings.setState(useSettings.getInitialState(), true);
    }
  });
});
