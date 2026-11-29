import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { Playlist } from '@/api/types';
import { t } from '@/i18n';
import { usePlaylists } from '@/store/playlists';
import { dismissToast, useUi } from '@/store/ui';
import { emptyRule, serializeSmartRule } from './evaluate';
import { openSmartBuilder } from './open';
import { SmartBuilder } from './SmartBuilder';

const calls = vi.hoisted(() => ({ getPlaylists: vi.fn(), renamePlaylist: vi.fn(), setPlaylistRule: vi.fn() }));
vi.mock('@/api', () => ({ api: { ...calls, on: () => () => {} } }));
vi.mock('@/actions', () => ({ openPlaylist: vi.fn() }));

it('reports the saved rules and refreshes the playlist when only renaming fails', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  let playlist: Playlist = { id: 'smart', name: 'Original Name', kind: 'auto', trackIds: [],
    rule: serializeSmartRule({ ...emptyRule(), conditions: [{ field: 'artist', op: 'contains', value: 'Before' }] }) };
  calls.setPlaylistRule.mockImplementation(async (_id, rule) => { playlist = { ...playlist, rule }; });
  calls.getPlaylists.mockImplementation(async () => [playlist]);
  calls.renamePlaylist.mockRejectedValueOnce(new Error('rename IPC failed'));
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
    expect(calls.setPlaylistRule).toHaveBeenCalledOnce();
    expect(calls.renamePlaylist).toHaveBeenCalledExactlyOnceWith('smart', 'New Name');
    expect(usePlaylists.getState().byId('smart')).toEqual(playlist);
    expect(playlist.rule).toContain('After');
    expect(playlist.name).toBe('Original Name');
    expect(useUi.getState().toasts.at(-1)?.text).toBe(t('smart.toast.ruleSavedRenameFailed'));
    expect(useUi.getState().overlay).toBe('smart');
    expect(input.value).toBe('New Name');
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
