import type { Track, TrackId } from '@/api/types';
import { fmtNum, t } from '@/i18n';
import { formatTotal } from '@/lib/format';

/** Count every queued occurrence. Tracks without metadata still count, with no known duration. */
export function queueSummary(queue: readonly TrackId[], tracks: ReadonlyMap<TrackId, Pick<Track, 'duration'>>): string {
  if (!queue.length) return '';
  const seconds = queue.reduce((sum, id) => sum + (tracks.get(id)?.duration ?? 0), 0);
  return t('player.np.queueStats', { n: fmtNum(queue.length), duration: formatTotal(seconds) });
}
