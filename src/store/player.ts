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

/** Latest viz frame, mutated in place — read from rAF, do not subscribe React to it. */
export const vizRef: { frame: VizFrame | null; at: number } = { frame: null, at: 0 };

api.on('player:state', (s) => usePlayer.setState(s, true));
api.on('player:viz', (f) => { vizRef.frame = f; vizRef.at = performance.now(); });
let restored: PlayerState['trackId'] = null;
/** The track the session came back with at boot (null = none); the playlist table shows it once, see TrackTable. */
export const restoredTrackId = () => restored;
export async function loadPlayer() { const s = await api.getPlayerState(); restored = s.trackId; usePlayer.setState(s, true); }
