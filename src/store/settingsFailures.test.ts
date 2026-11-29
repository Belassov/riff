import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HeadphoneSettings, SystemSettings, SystemStatus } from '@/api/types';
import { retryHistorySync, setHistoryEnabled, useHistorySync } from '@/features/stats/actions';
import { deferred } from '@/lib/testDeferred';
import { useAudio } from './audio';
import { useHeadphones } from './headphones';
import { flushSettings, useSettings } from './settings';
import { GLOBAL_ACTIONS, useSystem } from './system';
import { dismissToast, useUi } from './ui';

const calls = vi.hoisted(() => ({
  on: vi.fn(() => () => {}), getHeadphoneSettings: vi.fn(), setHeadphoneSettings: vi.fn(), setHeadphoneBypass: vi.fn(),
  getSystemSettings: vi.fn(), getSystemStatus: vi.fn(), listOutputDevices: vi.fn(), setHistoryEnabled: vi.fn(), saveUiState: vi.fn(), setAutoEqSettings: vi.fn(),
}));
vi.mock('@/api', () => ({ api: calls }));

beforeEach(() => { vi.clearAllMocks(); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(async () => {
  await flushSettings();
  for (const { id } of useUi.getState().toasts) dismissToast(id);
  vi.restoreAllMocks();
});

it('retries the system snapshot without duplicating its status subscription', async () => {
  const settings: SystemSettings = {
    globalHotkeys: false, globalKeys: Object.fromEntries(GLOBAL_ACTIONS.map(({ id, def }) => [id, def])) as SystemSettings['globalKeys'],
    taskbarProgress: true, closeToTray: false, minimizeToTray: false, trackNotifications: false,
    discord: false, discordAppId: '', autostart: false, trayHintShown: false,
  };
  const status: SystemStatus = { active: true, hotkeyErrors: {}, discord: 'off', discordUser: null, discordError: null, autostartError: null, notificationError: null };
  calls.getSystemSettings.mockRejectedValueOnce('missing').mockRejectedValueOnce('still missing').mockResolvedValueOnce(settings);
  calls.getSystemStatus.mockResolvedValue(status);
  const { load } = useSystem.getState();
  await load();
  expect(useSystem.getState().loadFailed).toBe(true);
  await load();
  expect(useSystem.getState().s).toBeNull();
  await load();
  expect(useSystem.getState()).toMatchObject({ s: settings, status, loadFailed: false });
  expect(calls.on).toHaveBeenCalledExactlyOnceWith('system:status', expect.any(Function));
});

it('retries headphone loading and restores independently failed settings and A/B edits', async () => {
  const settings: HeadphoneSettings = { enabled: true, profile: null, strength: 1, bassStrength: 1, crossfeed: 'off' };
  calls.getHeadphoneSettings.mockRejectedValueOnce('load fault').mockResolvedValue(settings);
  calls.setHeadphoneBypass.mockResolvedValueOnce(undefined).mockRejectedValueOnce('bypass fault');
  calls.setHeadphoneSettings.mockRejectedValueOnce('settings fault');
  const st = useHeadphones.getState();
  await st.load();
  expect(useHeadphones.getState().loadFailed).toBe(true);
  await st.load();
  expect(useHeadphones.getState().s).toEqual(settings);
  st.update({ strength: 0.4 });
  st.setBypass(true);
  expect(useHeadphones.getState()).toMatchObject({ s: { strength: 0.4 }, bypass: true });
  await vi.waitFor(() => expect(useHeadphones.getState()).toMatchObject({ s: settings, bypass: false, bypassUnknown: false }));
  expect(calls.getHeadphoneSettings).toHaveBeenCalledTimes(3);
});

it('distinguishes unavailable, pending, and empty output device lists', async () => {
  calls.listOutputDevices.mockRejectedValueOnce('enumeration fault').mockResolvedValueOnce([]);
  const { loadDevices } = useAudio.getState();
  const first = loadDevices();
  expect(useAudio.getState().deviceList).toBe('loading');
  await first;
  expect(useAudio.getState()).toMatchObject({ deviceList: 'error', devices: null });
  await loadDevices();
  expect(useAudio.getState()).toMatchObject({ deviceList: 'ready', devices: [] });
});

it('shows an unconfirmed history sync and retries the failed value after rollback', async () => {
  calls.setHistoryEnabled.mockRejectedValueOnce('initial fault').mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce('toggle fault').mockResolvedValueOnce(undefined);
  calls.setAutoEqSettings.mockResolvedValue(undefined);
  calls.saveUiState.mockResolvedValue(undefined);
  useSettings.setState({ loaded: true, historyEnabled: true });
  await vi.waitFor(() => expect(useHistorySync.getState().failed).toBe(true));
  retryHistorySync();
  await vi.waitFor(() => expect(useHistorySync.getState().failed).toBe(false));
  setHistoryEnabled(false);
  await vi.waitFor(() => {
    expect(useHistorySync.getState().failed).toBe(true);
    expect(useSettings.getState().historyEnabled).toBe(true);
  });
  retryHistorySync();
  await vi.waitFor(() => expect(useHistorySync.getState().failed).toBe(false));
  expect(useSettings.getState().historyEnabled).toBe(false);
  expect(calls.setHistoryEnabled.mock.calls).toEqual([[true], [true], [false], [false]]);
});

it('coalesces strength changes during a failed initial Auto-EQ sync and retries the latest configuration', async () => {
  const boot = deferred<void>();
  calls.setAutoEqSettings.mockReturnValueOnce(boot.promise).mockRejectedValueOnce('strength sync fault').mockResolvedValueOnce(undefined);
  calls.setHistoryEnabled.mockResolvedValue(undefined);
  calls.saveUiState.mockResolvedValue(undefined);
  useSettings.setState({ loaded: false });
  useSettings.setState({ loaded: true, autoEqMode: 'album', autoEqStrength: 0.6 });
  useSettings.getState().set({ autoEqStrength: 0.7 });
  useSettings.getState().set({ autoEqStrength: 0.8 });
  boot.reject('initial sync fault');
  await vi.waitFor(() => expect(useUi.getState().toasts.at(-1)?.text).toBe('Не удалось сохранить: Авто-EQ'));
  expect(calls.setAutoEqSettings.mock.calls).toEqual([[{ mode: 'album', strength: 0.6 }], [{ mode: 'album', strength: 0.8 }]]);
  useUi.getState().toasts.at(-1)?.action?.run();
  await vi.waitFor(() => expect(calls.setAutoEqSettings).toHaveBeenCalledTimes(3));
  expect(calls.setAutoEqSettings).toHaveBeenLastCalledWith({ mode: 'album', strength: 0.8 });
});
