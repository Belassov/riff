/**
 * Player store mirrors backend PlayerState. Position is NOT streamed: read it with
 * `getPosition()` inside rAF loops (canvas/DOM refs) — never put a ticking position in React state.
 */
import { create } from 'zustand';
import { api } from '@/api';
import type { PlayerState, VizFrame } from '@/api/types';

const initial: PlayerState = {
  status: 'stopped', trackId: null, position: 0, positionAt: Date.now(), duration: 0, volume: 0.8, muted: false,
  shuffle: false, repeat: 'off', stopAfterCurrent: false, queue: [], context: null, output: null, lastError: null,
  lastErrorKind: null, lastErrorTrackId: null, lastErrorPath: null, loading: false, upNext: [],
};

export const usePlayer = create<PlayerState>(() => initial);

/** Interpolated playback position in seconds. Cheap; call every frame. */
export function getPosition(): number {
  const s = usePlayer.getState();
  // `loading`: the track is still being opened — nothing is audible, the position stands still.
  const p = s.status === 'playing' && !s.loading ? s.position + (Date.now() - s.positionAt) / 1000 : s.position;
  return Math.max(0, Math.min(s.duration || 0, p));
}

/** Latest received frame and its local arrival time, used to detect a stale stream. */
export const vizRef: { frame: VizFrame | null; at: number } = { frame: null, at: 0 };
let previousFrame: VizFrame | null = null, displayAt = 0;

/** Read once per canvas tick. Siblings in a batch arrive together: show the first until the
 * second is due on the display clock. A singleton after a gap is available immediately. */
export function vizFrameAt(now: number): VizFrame | null {
  return now < displayAt ? previousFrame : vizRef.frame;
}

api.on('player:state', (s) => usePlayer.setState(s, true));
api.on('player:viz', (f) => {
  previousFrame = vizRef.frame;
  const arrived = performance.now();
  const spacing = previousFrame ? Math.min(1000 / 60, Math.max(0, f.heardAtMs - previousFrame.heardAtMs)) : 0;
  displayAt = vizRef.at + spacing;
  vizRef.frame = f;
  vizRef.at = arrived;
});
let restored: PlayerState['trackId'] = null;
/** The track the session came back with at boot (null = none); the playlist table shows it once, see TrackTable. */
export const restoredTrackId = () => restored;
export async function loadPlayer() { const s = await api.getPlayerState(); restored = s.trackId; usePlayer.setState(s, true); }
