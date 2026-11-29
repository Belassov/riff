import type { PlayerState, QueueKey, TrackId } from '@/api/types';

/** The table shows the first position and its remove button addresses all copies present in
 * that render. Index the shared snapshot once, including queues with thousands of duplicates. */
type Mark = { position: number; newest: QueueKey };
const marksByKeys = new WeakMap<QueueKey[], Map<TrackId, Mark>>();

export function queueMark(state: PlayerState, track: TrackId) {
  const keys = state.queueKeys;
  if (!keys?.length) return undefined;
  let marks = marksByKeys.get(keys);
  if (!marks) {
    marks = new Map<TrackId, Mark>();
    for (let i = 0; i < keys.length; i++) {
      const id = state.queue[i], mark = marks.get(id);
      if (mark) mark.newest = Math.max(mark.newest, keys[i]);
      else marks.set(id, { position: i, newest: keys[i] });
    }
    marksByKeys.set(keys, marks);
  }
  return marks.get(track);
}
