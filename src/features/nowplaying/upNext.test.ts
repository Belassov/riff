import { describe, expect, it } from 'vitest';
import { createMockBackend } from '@/api/mock';
import type { PlayerState, ShuffleMode } from '@/api/types';
import { upNextContext } from './upNext';

describe('upNextContext (the «Далее» part of PlayerState.upNext)', () => {
  it('drops the queue entries by count, keeps the rest in order with their upNext index', () => {
    expect(upNextContext({ queue: [7, 8], upNext: [7, 8, 1, 2, 3] })).toEqual([{ index: 2, trackId: 1 }, { index: 3, trackId: 2 }, { index: 4, trackId: 3 }]);
    // a queued id that also comes up in the context later: only the queue occurrence goes
    expect(upNextContext({ queue: [2], upNext: [2, 1, 2] }).map((e) => e.trackId)).toEqual([1, 2]);
    // a track the decoder already took in stands before the queue
    expect(upNextContext({ queue: [9], upNext: [4, 9, 5] })).toEqual([{ index: 0, trackId: 4 }, { index: 2, trackId: 5 }]);
    expect(upNextContext({ queue: [], upNext: [1, 2, 3, 4, 5, 6] }, 3).length).toBe(3);
  });
});

describe('mock backend keeps the promise like the engine', () => {
  const run = async (mode: ShuffleMode) => {
    const api = createMockBackend();
    let st: PlayerState | null = null;
    api.on('player:state', (s) => { st = s; });
    const lib = await api.getLibrary();
    const ids = lib.tracks.slice(0, 30).map((t) => t.id);
    await api.setAudioSettings({ ...(await api.getAudioSettings()), shuffleMode: mode });
    await api.setShuffle(true);
    await api.playContext({ sourceId: 'x', sourceName: 'X', trackIds: ids, index: 3 });
    const played = [st!.trackId!];
    for (let k = 0; k < ids.length - 1 && st!.upNext.length; k++) {
      const promise = st!.upNext;
      expect(promise.length).toBeLessThanOrEqual(5);
      await api.next();
      expect(st!.trackId).toBe(promise[0]);
      expect(st!.upNext.slice(0, promise.length - 1)).toEqual(promise.slice(1));
      played.push(st!.trackId!);
      if (k === 4) {
        await api.enqueue([ids[0]]);
        expect(st!.upNext[0]).toBe(ids[0]);
        const q = st!.upNext;
        await api.playUpNext(2, q[2]); // jump past one context track; the queue stays
        expect([st!.trackId, st!.queue]).toEqual([q[2], [ids[0]]]);
        played.push(st!.trackId!);
        await api.setQueue([]);
      }
    }
    expect(new Set(played).size).toBe(played.length); // never a repeat while the order lasts
    await api.stop();
  };
  it('random', () => run('random'));
  it('albums', () => run('albums'));
});
