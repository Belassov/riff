import { afterEach, describe, expect, it } from 'vitest';
import { api } from '@/api';
import { t } from '@/i18n';
import { dismissToast, useUi } from '@/store/ui';
import { shuffleQueue } from './queueActions';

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

describe('undo from the shuffle toast', () => {
  afterEach(async () => {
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
});
