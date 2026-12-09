import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './core';
import '@/features/transport/commands';
import { getCommand } from './registry';
import { usePlayer } from '@/store/player';
import { useUi } from '@/store/ui';

describe('core & transport hotkeys respect open layers (noLayer guard)', () => {
  beforeEach(() => {
    useUi.setState({ overlay: null, modal: null, menu: null });
    usePlayer.setState({ trackId: 42 });
  });
  afterEach(() => {
    useUi.setState({ overlay: null, modal: null, menu: null });
    vi.restoreAllMocks();
  });

  const guarded = ['player.mute', 'player.shuffle', 'player.repeat', 'player.seekFwd', 'player.seekBack', 'player.seekFwdBig', 'player.seekBackBig', 'player.love', 'library.rescan'];

  it('are enabled when no menu, modal, or overlay is open', () => {
    for (const id of guarded) {
      const cmd = getCommand(id);
      expect(cmd, id).toBeDefined();
      expect(cmd!.enabled?.() ?? true, id).toBe(true);
    }
  });

  it('are disabled while an overlay, modal, or menu is open', () => {
    useUi.setState({ overlay: 'settings' });
    for (const id of guarded) expect(getCommand(id)!.enabled?.(), `overlay:${id}`).toBe(false);

    useUi.setState({ overlay: null, menu: { kind: 'custom', x: 0, y: 0, items: [] } });
    for (const id of guarded) expect(getCommand(id)!.enabled?.(), `menu:${id}`).toBe(false);

    useUi.setState({ menu: null, modal: { kind: 'confirm', title: 't', resolve: () => {} } });
    for (const id of guarded) expect(getCommand(id)!.enabled?.(), `modal:${id}`).toBe(false);
  });
});
