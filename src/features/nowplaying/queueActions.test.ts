import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/api';
import { t } from '@/i18n';
import { dismissToast, useUi } from '@/store/ui';
import { clearQueue, shuffleQueue } from './queueActions';
import { queueMark } from './queueMarks';

async function shuffleWithUndo() {
  const [a, b] = (await api.getLibrary()).tracks;
  const original = [a.id, b.id, a.id];
  await api.setQueue(original);
  await shuffleQueue();
  const { queue: shuffled } = await api.getPlayerState();
  expect(shuffled).not.toEqual(original);
  const toast = useUi.getState().toasts.at(-1)!;
  expect(toast.text).toBe(t('player.queue.shuffled'));
  expect(toast.action?.label).toBe(t('common.action.undo'));
  return { original, shuffled, undo: toast.action!.run };
}

describe('undo from queue toasts', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await api.stop();
    await api.setQueue([]);
    for (const toast of useUi.getState().toasts) dismissToast(toast.id);
  });

  it('restores the original order and preserves tracks appended after shuffle', async () => {
    const { original, undo } = await shuffleWithUndo();
    const appended = [original[0], original[1]];
    await api.enqueue(appended);
    await undo();
    expect((await api.getPlayerState()).queue).toEqual([...original, ...appended]);
  });

  it('keeps the newer queue and explains why once playback consumes an entry', async () => {
    const { shuffled, undo } = await shuffleWithUndo();
    await api.next();
    expect((await api.getPlayerState()).queue).toEqual(shuffled.slice(1));
    await undo();
    expect((await api.getPlayerState()).queue).toEqual(shuffled.slice(1));
    expect(useUi.getState().toasts.at(-1)?.text).toBe(t('player.queue.changedSinceShuffle'));
  });

  it('reports a failed clear undo and retries once in front of later additions', async () => {
    await api.setQueue([1, 2, 1]);
    await clearQueue();
    const undo = useUi.getState().toasts.at(-1)!.action!.run;
    await api.enqueue([3]);
    vi.spyOn(api, 'editQueue').mockRejectedValueOnce(new Error('unavailable'));
    await undo();
    const retry = useUi.getState().toasts.at(-1)!;
    expect(retry.text).toBe(t('player.queue.undoFailed'));
    expect(retry.action?.label).toBe(t('common.action.retry'));
    expect((await api.getPlayerState()).queue).toEqual([3]);
    await api.enqueue([4]);
    await Promise.all([retry.action!.run(), retry.action!.run()]);
    expect((await api.getPlayerState()).queue).toEqual([1, 2, 1, 3, 4]);
  });
});

it('the table removes only the copies behind its displayed queue badge', async () => {
  const [a, b] = (await api.getLibrary()).tracks;
  try {
    await api.setQueue([a.id, b.id, a.id]);
    const seen = queueMark(await api.getPlayerState(), a.id)!.newest;
    await api.next();
    await api.playNext([a.id]);
    await api.editQueue({ kind: 'setQueued', track: a.id, seen });
    expect((await api.getPlayerState()).queue).toEqual([a.id, b.id]);
    expect((await api.editQueue({ kind: 'setQueued', track: a.id, seen })).kind).toBe('unchanged');
  } finally {
    await api.stop();
    await api.setQueue([]);
  }
});
