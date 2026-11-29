import { describe, expect, it, vi } from 'vitest';

const pl = (...ids: string[]) => ids.map((id) => ({ id, name: id, kind: 'normal', trackIds: [] }));
let snapshot: (v: unknown) => void = () => {};
vi.mock('@/api', () => ({
  api: {
    on: () => () => {},
    getPlaylists: () => new Promise((r) => { snapshot = r; }),
    setPlaylistOrder: () => Promise.resolve(),
  },
  isTauri: false,
}));

const { usePlaylists, savePlaylistOrder } = await import('./playlists');

describe('load() after a local reorder', () => {
  it('a snapshot requested before Alt+↑ keeps its content but not its older order', async () => {
    usePlaylists.setState({ list: pl('all', 'a', 'new') as never });
    const loading = usePlaylists.getState().load();      // createPlaylist: reload after the «create» echo
    const moved = pl('all', 'new', 'a') as never;          // Alt+↑ before the snapshot arrives
    usePlaylists.setState({ list: moved });
    void savePlaylistOrder(['all', 'new', 'a']);
    snapshot(pl('all', 'a', 'new', 'other'));             // taken before the move; «other» is new content
    await loading;
    expect(usePlaylists.getState().list.map((p) => p.id)).toEqual(['all', 'new', 'a', 'other']);
  });
});
