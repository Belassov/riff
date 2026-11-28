import { afterEach, describe, expect, it } from 'vitest';
import { emit } from '@tauri-apps/api/event';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import type { PlayerState, VizBatch, VizFrame } from './types';
import { createTauriBackend, inflateState } from './tauri';

const base = { status: 'playing', trackId: 2, volume: 0.5 } as unknown as PlayerState;
const wire = (ids: number[], index: number, rev: number, same = false) =>
  ({ ...base, context: { sourceId: 'all', sourceName: 'All', trackIds: same ? [] : ids, index }, contextRev: rev, contextSame: same || undefined });

describe('player:state wire format (id list once per revision)', () => {
  it('puts the unchanged list back — the same array — and strips the wire fields', () => {
    const a = inflateState(wire([1, 2, 3], 0, 1))!;
    expect(a.context!.trackIds).toEqual([1, 2, 3]);
    expect('contextRev' in a || 'contextSame' in a).toBe(false);
    const b = inflateState(wire([], 2, 1, true))!;
    expect(b.context!.trackIds).toBe(a.context!.trackIds);
    expect(b.context!.index).toBe(2);
  });

  it('a new revision replaces the list; an older one never does', () => {
    inflateState(wire([1, 2], 0, 5));
    expect(inflateState(wire([], 1, 5, true))!.context!.trackIds).toEqual([1, 2]);
    inflateState(wire([9], 0, 4)); // a late get_player_state answer with an older list
    expect(inflateState(wire([], 1, 5, true))!.context!.trackIds).toEqual([1, 2]);
  });

  it('an unchanged list we never got → null (the caller fetches the whole state)', () => {
    inflateState(wire([1], 0, 7));
    expect(inflateState(wire([], 0, 8, true))).toBeNull();
  });

  it('no context → as is', () => {
    const s = inflateState({ ...base, context: null });
    expect(s!.context).toBeNull();
  });
});

describe('player:viz wire format', () => {
  afterEach(clearMocks);

  it('delivers every frame with its own clock, bands, meters and onsets, including a partial final batch', async () => {
    mockIPC(() => {}, { shouldMockEvents: true });
    const received: VizFrame[] = [];
    const off = createTauriBackend().on('player:viz', (frame) => received.push(frame));
    const frames: VizFrame[] = [9120, 9137, 9153, 9170].map((heardAtMs, i) => ({
      heardAtMs, bands: [0.241 + i / 10], rmsL: 0.212, rmsR: 0.373,
      peakL: 0.524, peakR: 0.861, onset: i === 1 ? 4.2 : 0, onsetLow: i / 3,
    }));
    await emit<VizBatch>('player:viz', frames.slice(0, 3));
    await emit<VizBatch>('player:viz', frames.slice(3));
    expect(received).toEqual(frames);
    off();
    await emit<VizBatch>('player:viz', frames);
    expect(received).toHaveLength(4);
  });
});
