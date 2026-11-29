/** Queue operations with UX (toasts, undo) — used by the queue tab, the right-panel header and commands. */
import { api } from '@/api';
import type { TrackId } from '@/api/types';
import { t } from '@/i18n';
import { tracksWord } from '@/lib/format';
import { usePlayer } from '@/store/player';
import { toast } from '@/store/ui';
import { canShuffleQueue, shuffledQueue } from './reorder';

/** Play queue item `i` right now (it leaves the queue; the rest keeps its order). */
export async function playQueueItem(i: number) {
  const q = usePlayer.getState().queue; const id = q[i]; if (id == null) return;
  await api.setQueue([id, ...q.filter((_, j) => j !== i)]);
  await api.next();
}

export const removeQueueItem = (i: number) => api.setQueue(usePlayer.getState().queue.filter((_, j) => j !== i));

export async function shuffleQueue() {
  const before = usePlayer.getState().queue;
  if (!canShuffleQueue(before)) return;
  const shuffled = shuffledQueue(before);
  await api.setQueue(shuffled);
  toast(t('player.queue.shuffled'), {
    label: t('common.action.undo'),
    run: async () => {
      const { queue } = await api.getPlayerState();
      // Preserve appends. If playback or another edit changed the shuffled entries, keep the newer queue.
      if (shuffled.every((id, i) => queue[i] === id)) {
        await api.setQueue([...before, ...queue.slice(shuffled.length)]);
      } else {
        toast(t('player.queue.changedSinceShuffle'));
      }
    },
  });
}

/** Insert tracks before queue position `at` (0..length). */
export async function insertIntoQueue(ids: TrackId[], at: number) {
  if (!ids.length) return;
  const q = usePlayer.getState().queue;
  const i = Math.max(0, Math.min(q.length, at));
  await api.setQueue([...q.slice(0, i), ...ids, ...q.slice(i)]);
  toast(ids.length === 1 ? t('player.queue.added') : t('player.queue.addedN', { n: ids.length }));
}

/** «Очистить» with undo: the toast's «Вернуть» puts the removed tracks back in front of whatever was queued since. */
export async function clearQueue() {
  const was = usePlayer.getState().queue;
  if (!was.length) { toast(t('player.queue.alreadyEmpty')); return; }
  await api.setQueue([]);
  toast(t('player.queue.cleared', { tracks: tracksWord(was.length) }), { label: t('common.action.undo'), run: () => void api.setQueue([...was, ...usePlayer.getState().queue]) });
}
