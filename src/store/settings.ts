/**
 * Persistent UI settings (theme, layout, columns …). Saved to data/ui.json via api.saveUiState (debounced).
 * Add a setting: extend `UiSettings` + `defaults`. Old files are merged over defaults, so it's backward compatible.
 */
import { create } from 'zustand';
import { api } from '@/api';
import type { AutoEqMode } from '@/api/types';
import { isStyleName, type StyleName } from '@/lib/styles';

/** Theme ids come from the registry (src/lib/styles.ts). */
export type { StyleName };
export type Mode = 'dark' | 'light';
export const PANEL_COVERS = ['big', 'small', 'off'] as const;
export const MINI_VARIANTS = ['card', 'strip'] as const;

export interface UiSettings {
  style: StyleName;
  mode: Mode;
  density: 'medium' | 'compact';
  panels: { sidebar: boolean; right: boolean; cover: (typeof PANEL_COVERS)[number]; viz: boolean };
  miniVariant: (typeof MINI_VARIANTS)[number];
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
  /** Album grid card size («Оформление» → «Обложки альбомов»): ≈130 / 180 / 250 px (features/library/albumSort.ts). */
  albumCardSize: 's' | 'm' | 'l';
  /** Album grid order (all albums and artist pages; position memory, not look): see `ALBUM_SORTS` in features/library/albumSort.ts. */
  albumSort: 'artist' | 'year' | 'added' | 'plays' | 'title';
  lastPlaylistId: string | null;
  /** 'stats' = listening statistics page (src/features/stats) — no header tab, opened from the palette / sidebar footer. */
  view: 'playlist' | 'library' | 'spotify' | 'stats';
  /** «Вести историю прослушиваний» (rows for the stats page; synced to the backend). */
  historyEnabled: boolean;
  /** Spotify view: open list ('saved' | 'albums' | 'search' | 'playlist:<id>' | 'album:<id>' | 'artist:<id>'). */
  spotifyList: string;
  /** Spotify mode is hidden until the user enables it (playback is blocked for his account — see AGENTS.md roadmap). */
  spotifyEnabled: boolean;
  rightTab: 'queue' | 'eq';
  /** User hotkey overrides: command id → key combos. */
  hotkeys: Record<string, string[]>;
  /** Auto-EQ: 'playlist' = switch preset by playlist eqPreset (UI side); 'album' = per-album tonal
   *  balance correction (backend, on top of the user EQ). Synced to the backend (setAutoEqSettings).
   *  Replaces the old boolean `autoEq` (true → 'playlist', see migrateAutoEq). */
  autoEqMode: AutoEqMode;
  /** 0..1 — strength of the album correction (default 0.6). */
  autoEqStrength: number;
  /** Accent colour follows the playing track's cover (lib/coverAccent.ts). */
  accentFromCover: boolean;
  /** Fullscreen «Сейчас играет» (features/nowplaying-full): blurred cover as the background / show a clock. */
  npCoverBg: boolean;
  npClock: boolean;
  /** With npCoverBg: the live animated gradient in the cover's colours (nowplaying-full/LiveBackdrop.tsx) instead of the still blur. */
  npBgLive: boolean;
  /** How strongly the live background follows the music (bass / mids / highs / beats). */
  npBgReact: 'off' | 'soft' | 'strong';
  /** Playlist table column widths in px, set by dragging header separators (absent = the default fr layout). */
  colWidths: Record<string, number>;
  /** Playlist filter: highlight the matches (F3 / Shift+F3 walks them) instead of hiding the other rows. */
  filterHighlight: boolean;
  /** App version whose «Что нового» sheet was seen (null = never; features/whatsnew). */
  lastSeenVersion: string | null;
  /** UI animations (motion system, src/styles/motion.css). false → <html data-motion="off">. */
  animations: boolean;
  /** Beat-synced glow / swell of the waveform seekbar (features/transport/Waveform.tsx). */
  wavePulse: 'off' | 'soft' | 'strong';
  /** «Масштаб интерфейса»: 0.8–1.5 (lib/zoom.ts; Ctrl+= / Ctrl+− / Ctrl+0). */
  uiZoom: number;
  /** The one-time «headphone correction» suggestion after the first library scan was shown (features/header/scanFeedback.ts). */
  hpHintSeen: boolean;
  /** Duration readouts show the remaining time («−1:23») instead of the track length (features/transport/timeMode.ts). */
  timeRemaining: boolean;
  /** UI language code (src/i18n/langs.ts) or null = follow the system language (src/i18n/boot.ts). */
  language: string | null;
  /** «Курсор следует за воспроизведением»: on a track change the open playing playlist brings the row into view and moves the cursor there. */
  followPlayback: boolean;
  /** Latest «Добавить в плейлист» targets, newest first (the track menu lists them first; features/playlist/trackActions.ts). */
  recentPlaylists: string[];
}

export const defaults: UiSettings = {
  style: 'kinetic', mode: 'dark', density: 'medium',
  panels: { sidebar: true, right: true, cover: 'big', viz: true },
  miniVariant: 'card',
  columns: { no: true, album: true, year: true },
  accentFromCover: false, npCoverBg: true, npClock: false, npBgLive: true, npBgReact: 'strong', colWidths: {}, filterHighlight: false, lastSeenVersion: null,
  customCovers: true, sidebarWidth: 236, rightWidth: 320, scroll: {}, cursor: {}, sorts: {}, libraryNav: { artist: null, albumId: null }, albumCardSize: 'm', albumSort: 'artist', lastPlaylistId: null,
  view: 'playlist', historyEnabled: true, spotifyList: 'saved', spotifyEnabled: false, rightTab: 'queue', hotkeys: {}, autoEqMode: 'playlist', autoEqStrength: 0.6, animations: true, wavePulse: 'strong',
  uiZoom: 1, timeRemaining: false, hpHintSeen: false, language: null, followPlayback: false, recentPlaylists: [],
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
  reset() { set((s) => ({ ...defaults, scroll: s.scroll, cursor: s.cursor, sorts: s.sorts, libraryNav: s.libraryNav, albumSort: s.albumSort, lastPlaylistId: s.lastPlaylistId, view: s.view, historyEnabled: s.historyEnabled, language: s.language, recentPlaylists: s.recentPlaylists })); persist(); },
}));

/** Old ui.json had `autoEq: boolean` (playlist presets): true → 'playlist', false → 'off'. Also sanitizes mode/strength. */
export function migrateAutoEq(merged: UiSettings & { autoEq?: unknown }, saved: { autoEq?: unknown; autoEqMode?: unknown } | null) {
  if (saved?.autoEqMode === undefined && typeof saved?.autoEq === 'boolean') merged.autoEqMode = saved.autoEq ? 'playlist' : 'off';
  delete merged.autoEq;
  if (!['off', 'playlist', 'album'].includes(merged.autoEqMode)) merged.autoEqMode = defaults.autoEqMode;
  const st = Number(merged.autoEqStrength);
  merged.autoEqStrength = Number.isFinite(st) ? Math.max(0, Math.min(1, st)) : defaults.autoEqStrength;
}

function syncAutoEq() {
  const { autoEqMode: mode, autoEqStrength: strength } = useSettings.getState();
  void api.setAutoEqSettings({ mode, strength }).catch(() => {});
}

/** Older ui.json files stored cover visibility at the same key as a boolean. */
export function migratePanelCover(cover: unknown): UiSettings['panels']['cover'] {
  if (typeof cover === 'boolean') return cover ? 'big' : 'off';
  return PANEL_COVERS.find((mode) => mode === cover) ?? defaults.panels.cover;
}

export async function loadSettings() {
  const saved = (await api.loadUiState()) as Partial<UiSettings> | null;
  const merged = { ...defaults, ...(saved ?? {}) };
  merged.panels = { ...defaults.panels, ...saved?.panels, cover: migratePanelCover(saved?.panels?.cover) };
  merged.miniVariant = MINI_VARIANTS.find((v) => v === saved?.miniVariant) ?? defaults.miniVariant;
  merged.columns = { ...defaults.columns, ...(saved?.columns ?? {}) };
  if (!isStyleName(merged.style)) merged.style = defaults.style; // theme removed/renamed since the file was saved
  migrateAutoEq(merged, saved as { autoEq?: unknown } | null);
  useSettings.setState({ ...merged, loaded: true });
  syncAutoEq();
  // Mode/strength live in the UI settings; the backend needs them for album curves (debounced: slider drags).
  let t: ReturnType<typeof setTimeout> | undefined;
  useSettings.subscribe((st, prev) => {
    if (st.autoEqMode === prev.autoEqMode && st.autoEqStrength === prev.autoEqStrength) return;
    clearTimeout(t); t = setTimeout(syncAutoEq, 60);
  });
}

/** Flush pending save immediately (call on window close). */
export function flushSettings() { if (saveTimer) { clearTimeout(saveTimer); const { loaded: _l, set: _s, reset: _r, ...data } = useSettings.getState(); void api.saveUiState(data); } }
