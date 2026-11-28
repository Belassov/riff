/**
 * Persistent UI settings (theme, layout, columns …). Saved to data/ui.json via api.saveUiState (debounced).
 * Add a setting: extend `UiSettings` + `defaults`. Old files are merged over defaults, so it's backward compatible.
 */
import { create } from 'zustand';
import { api } from '@/api';

export type StyleName = 'kinetic' | 'riso' | 'acid';
export type Mode = 'dark' | 'light';

export interface UiSettings {
  style: StyleName;
  mode: Mode;
  density: 'medium' | 'compact';
  panels: { sidebar: boolean; right: boolean; cover: boolean; viz: boolean };
  columns: { no: boolean; album: boolean; year: boolean };
  /** Prefer stylized custom covers (album_covers/, artist_covers/) over embedded art. */
  customCovers: boolean;
  sidebarWidth: number;
  rightWidth: number;
  /** Remembered scroll offsets (px) — session restore. Keys: playlist id, or 'lib:<artist>' for the album grid. */
  scroll: Record<string, number>;
  /** Remembered cursor (focused) track per playlist: track id + row index (disambiguates duplicates). */
  cursor: Record<string, { id: number; i: number }>;
  /** Remembered column sort per playlist (absent = playlist order). */
  sorts: Record<string, { key: 'pos' | 'artist' | 'title' | 'album' | 'year' | 'dur'; dir: 1 | -1 }>;
  /** Library navigation restored on start (artist filter + open album). */
  libraryNav: { artist: string | null; albumId: number | null };
  lastPlaylistId: string | null;
  view: 'playlist' | 'library' | 'spotify';
  /** Spotify view: open list ('saved' | 'albums' | 'search' | 'playlist:<id>' | 'album:<id>' | 'artist:<id>'). */
  spotifyList: string;
  /** Spotify mode is hidden until the user enables it (playback is blocked for his account — see AGENTS.md roadmap). */
  spotifyEnabled: boolean;
  rightTab: 'queue' | 'eq';
  /** User hotkey overrides: command id → key combos. */
  hotkeys: Record<string, string[]>;
  /** Auto-EQ: switch preset by playlist eqPreset. */
  autoEq: boolean;
  /** UI animations (motion system, src/styles/motion.css). false → <html data-motion="off">. */
  animations: boolean;
}

export const defaults: UiSettings = {
  style: 'kinetic', mode: 'dark', density: 'medium',
  panels: { sidebar: true, right: true, cover: true, viz: true },
  columns: { no: true, album: true, year: true },
  customCovers: true, sidebarWidth: 236, rightWidth: 320, scroll: {}, cursor: {}, sorts: {}, libraryNav: { artist: null, albumId: null }, lastPlaylistId: null,
  view: 'playlist', spotifyList: 'saved', spotifyEnabled: false, rightTab: 'queue', hotkeys: {}, autoEq: true, animations: true,
};

interface SettingsStore extends UiSettings {
  loaded: boolean;
  set(patch: Partial<UiSettings>): void;
  reset(): void;
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { const { loaded: _l, set: _s, reset: _r, ...data } = useSettings.getState(); void api.saveUiState(data); }, 400);
}

export const useSettings = create<SettingsStore>((set) => ({
  ...defaults,
  loaded: false,
  set(patch) { set(patch); persist(); },
  /** Reset look & layout to defaults; position memory (scroll, cursor, sorts, navigation) is kept. */
  reset() { set((s) => ({ ...defaults, scroll: s.scroll, cursor: s.cursor, sorts: s.sorts, libraryNav: s.libraryNav, lastPlaylistId: s.lastPlaylistId, view: s.view })); persist(); },
}));

export async function loadSettings() {
  const saved = (await api.loadUiState()) as Partial<UiSettings> | null;
  const merged = { ...defaults, ...(saved ?? {}) };
  merged.panels = { ...defaults.panels, ...(saved?.panels ?? {}) };
  merged.columns = { ...defaults.columns, ...(saved?.columns ?? {}) };
  useSettings.setState({ ...merged, loaded: true });
}

/** Flush pending save immediately (call on window close). */
export function flushSettings() { if (saveTimer) { clearTimeout(saveTimer); const { loaded: _l, set: _s, reset: _r, ...data } = useSettings.getState(); void api.saveUiState(data); } }
