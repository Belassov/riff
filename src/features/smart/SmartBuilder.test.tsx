import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { Playlist } from '@/api/types';
import { usePlaylists } from '@/store/playlists';
import { dismissToast, useUi } from '@/store/ui';
import { emptyRule, serializeSmartRule } from './evaluate';
import { openSmartBuilder } from './open';
import { SmartBuilder } from './SmartBuilder';

const calls = vi.hoisted(() => ({ getPlaylists: vi.fn(), renamePlaylist: vi.fn(), setPlaylistRule: vi.fn(), updateSmartPlaylist: vi.fn() }));
vi.mock('@/api', () => ({ api: { ...calls, on: () => () => {} } }));
vi.mock('@/actions', () => ({ openPlaylist: vi.fn() }));

it('atomically updates name and rule together and reports errors cleanly', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  let playlist: Playlist = { id: 'smart', name: 'Original Name', kind: 'auto', trackIds: [],
    rule: serializeSmartRule({ ...emptyRule(), conditions: [{ field: 'artist', op: 'contains', value: 'Before' }] }) };
  calls.getPlaylists.mockImplementation(async () => [playlist]);
  calls.updateSmartPlaylist.mockRejectedValueOnce(new Error('atomic IPC failed'));
  try {
    usePlaylists.setState({ list: [playlist] });
    openSmartBuilder(playlist.id);
    act(() => root.render(<SmartBuilder />));
    const input = host.querySelector<HTMLInputElement>('#sm-name')!;
    const condition = host.querySelector<HTMLInputElement>('.sm-value input')!;
    act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(input, 'New Name');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      set.call(condition, 'After');
      condition.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[type="submit"]')!.click());
    expect(calls.updateSmartPlaylist).toHaveBeenCalledOnce();
    expect(calls.setPlaylistRule).not.toHaveBeenCalled();
    expect(calls.renamePlaylist).not.toHaveBeenCalled();
    expect(useUi.getState().overlay).toBe('smart');
    expect(useUi.getState().toasts.at(-1)?.text).toContain('atomic IPC failed');
    // Retry succeeds atomically
    calls.updateSmartPlaylist.mockImplementationOnce(async (_id, name, rule) => { playlist = { ...playlist, name, rule }; });
    await act(async () => host.querySelector<HTMLButtonElement>('[type="submit"]')!.click());
    expect(playlist.name).toBe('New Name');
    expect(playlist.rule).toContain('After');
    expect(useUi.getState().overlay).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    useUi.setState({ overlay: null });
    for (const { id } of useUi.getState().toasts) dismissToast(id);
    usePlaylists.setState(usePlaylists.getInitialState(), true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
