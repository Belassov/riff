import { describe, expect, it } from 'vitest';
import type { PlayerState } from './types';
import { inflateState } from './tauri';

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
