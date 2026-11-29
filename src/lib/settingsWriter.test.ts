import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dismissToast, useUi } from '@/store/ui';
import { settingsWriter } from './settingsWriter';
import { deferred } from './testDeferred';

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => {
  for (const { id } of useUi.getState().toasts) dismissToast(id);
  vi.restoreAllMocks();
});

it('flush waits for the active save and writes only the latest pending snapshot', async () => {
  const first = deferred<void>();
  const last = deferred<void>();
  const save = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
  const writer = settingsWriter<string>({ topic: 'settings.failureTopics.appearance', save });
  void writer.schedule('first');
  void writer.schedule('intermediate', 400);
  const flushed = vi.fn();
  const flush = writer.flush().then(flushed);
  void writer.schedule('last', 400);
  expect(save.mock.calls.map(([s]) => s)).toEqual(['first']);
  first.resolve(undefined);
  await vi.waitFor(() => expect(save.mock.calls.map(([s]) => s)).toEqual(['first', 'last']));
  expect(flushed).not.toHaveBeenCalled();
  last.resolve(undefined);
  await flush;
  expect(flushed).toHaveBeenCalledOnce();
});

it('does not publish a reconciliation read that finishes after another edit', async () => {
  const stale = deferred<string>();
  const save = vi.fn().mockRejectedValueOnce('failed').mockResolvedValueOnce(undefined);
  const read = vi.fn(() => stale.promise);
  const publish = vi.fn();
  const writer = settingsWriter<string>({ topic: 'settings.failureTopics.audio', save, read, publish });
  void writer.schedule('failed edit');
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  const next = writer.schedule('newer edit');
  stale.resolve('old backend value');
  await next;
  expect(publish).not.toHaveBeenCalled();
  expect(save.mock.calls.map(([s]) => s)).toEqual(['failed edit', 'newer edit']);
});

it('reads back the actual value and restores the desired value when retrying', async () => {
  const save = vi.fn().mockRejectedValueOnce('failed').mockResolvedValueOnce(undefined);
  const read = vi.fn().mockResolvedValue('backend');
  const publish = vi.fn();
  const writer = settingsWriter<string>({ topic: 'settings.failureTopics.audio', save, read, publish });
  await writer.schedule('desired');
  expect(publish).toHaveBeenLastCalledWith('backend');
  useUi.getState().toasts.at(-1)?.action?.run();
  await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(save.mock.calls.map(([s]) => s)).toEqual(['desired', 'desired']);
  expect(publish).toHaveBeenLastCalledWith('desired');
});
