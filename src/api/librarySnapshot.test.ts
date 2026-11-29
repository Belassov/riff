import { afterEach, expect, it } from 'vitest';
import { emit } from '@tauri-apps/api/event';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { createTauriBackend } from './tauri';
import type { LibrarySnapshot } from './types';
import fixture from './__fixtures__/librarySnapshot.json';

afterEach(clearMocks);

it('returns the full Rust snapshot at boot and after invalidation', async () => {
  mockIPC((command) => {
    expect(command).toBe('get_library');
    return structuredClone(fixture.wire);
  }, { shouldMockEvents: true });
  const backend = createTauriBackend();
  expect(await backend.getLibrary()).toStrictEqual(fixture.plain);

  let off: (() => void) | undefined;
  const changed = new Promise<LibrarySnapshot>((resolve) => { off = backend.on('library:changed', resolve); });
  try {
    await emit('library:invalidated');
    expect(await changed).toStrictEqual(fixture.plain);
  } finally {
    off?.();
  }
});

it('delivers full track patch events directly', async () => {
  mockIPC(() => { throw new Error('A patch should not fetch a snapshot'); }, { shouldMockEvents: true });
  const patch = { tracks: [fixture.plain.tracks[0]] };
  const received: unknown[] = [];
  const off = createTauriBackend().on('library:patch', (payload) => received.push(payload));
  await emit('library:patch', patch);
  off();
  expect(received).toStrictEqual([patch]);
});
