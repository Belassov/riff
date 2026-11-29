/** Queue actions shared by the panel, track lists and commands. */
import { api } from '@/api';
import type { QueueEdit, QueueGap, QueueKey, TrackId } from '@/api/types';
import { t } from '@/i18n';
import { tracksWord } from '@/lib/format';
import { toast } from '@/store/ui';

export async function editQueue(edit: QueueEdit) {
  try { return await api.editQueue(edit); }
  catch { toast(t('player.queue.editFailed')); return null; }
}

export const playQueueItem = (key: QueueKey) => editQueue({ kind: 'play', key });
export const removeQueueItem = (key: QueueKey) => editQueue({ kind: 'remove', key });
export const moveQueueItem = (key: QueueKey, at: QueueGap) => editQueue({ kind: 'move', key, at });

function toastWithUndo(message: string, edit: QueueEdit) {
  let used = false;
  const undo = async () => {
    if (used) return;
    used = true;
    try {
      const result = await api.editQueue(edit);
      if (result.kind === 'unchanged' && edit.kind === 'undoShuffle') toast(t('player.queue.changedSinceShuffle'));
    } catch {
      used = false;
      toast(t('player.queue.undoFailed'), { label: t('common.action.retry'), run: undo });
    }
  };
  toast(message, { label: t('common.action.undo'), run: undo });
}

export async function shuffleQueue() {
  const result = await editQueue({ kind: 'shuffle' });
  if (result?.kind === 'shuffled') {
    toastWithUndo(t('player.queue.shuffled'), { kind: 'undoShuffle', before: result.before, after: result.after });
  }
}

export async function insertIntoQueue(ids: TrackId[], at: QueueGap) {
  if ((await editQueue({ kind: 'insert', at, ids }))?.kind === 'applied') {
    toast(ids.length === 1 ? t('player.queue.added') : t('player.queue.addedN', { n: ids.length }));
  }
}

export async function clearQueue() {
  const result = await editQueue({ kind: 'clear' });
  if (result?.kind !== 'cleared') return;
  const { ids } = result;
  if (!ids.length) { toast(t('player.queue.alreadyEmpty')); return; }
  toastWithUndo(t('player.queue.cleared', { tracks: tracksWord(ids.length) }), { kind: 'insert', at: 'front', ids });
}
