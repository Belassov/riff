import { expect, test, vi } from 'vitest';
import { useSettings } from '@/store/settings';
import { startSpotify, withSpotify } from './activation';

const { report, load, init, reset } = vi.hoisted(() => ({
  report: vi.fn<(on: boolean) => Promise<void>>().mockResolvedValue(undefined),
  load: vi.fn(),
  init: vi.fn(),
  reset: vi.fn(),
}));

vi.mock('@/api', () => ({ api: {}, setSpotifyEnabled: report }));
vi.mock('./runtime', () => { load(); return { initSpotify: init, resetSpotifyStatus: reset }; });

test('Spotify loads on enable and queued commands belong to the current enable cycle', async () => {
  useSettings.setState({ spotifyEnabled: false });
  startSpotify();
  const offCommand = vi.fn();
  await withSpotify(offCommand);
  expect(report.mock.calls).toEqual([[false]]);
  expect(load).not.toHaveBeenCalled();
  expect(offCommand).not.toHaveBeenCalled();

  let finishEnable!: () => void;
  report.mockImplementationOnce(() => new Promise((resolve) => { finishEnable = resolve; }));
  useSettings.setState({ spotifyEnabled: true });
  const firstCommand = vi.fn();
  const first = withSpotify(firstCommand);
  await vi.dynamicImportSettled();
  expect(load).toHaveBeenCalledOnce();
  expect(init).not.toHaveBeenCalled();
  expect(firstCommand).not.toHaveBeenCalled();

  useSettings.setState({ spotifyEnabled: false });
  useSettings.setState({ spotifyEnabled: true });
  const currentCommand = vi.fn();
  const current = withSpotify(currentCommand);
  expect(report.mock.calls).toEqual([[false], [true]]);
  finishEnable();
  await Promise.all([first, current]);
  expect(report.mock.calls).toEqual([[false], [true], [false], [true]]);
  expect(init).toHaveBeenCalledOnce();
  expect(firstCommand).not.toHaveBeenCalled();
  expect(currentCommand).toHaveBeenCalledOnce();

  useSettings.setState({ spotifyEnabled: false });
  await withSpotify(offCommand);
  expect(report).toHaveBeenLastCalledWith(false);
  expect(reset).toHaveBeenCalledOnce();
  expect(offCommand).not.toHaveBeenCalled();
});
