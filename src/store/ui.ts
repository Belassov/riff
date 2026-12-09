/** Ephemeral UI state (not persisted): overlays, menus, toasts, library navigation, selection. */
import { create } from 'zustand';
import { t as tr } from '@/i18n';
import type { AlbumId, PlaylistId, TrackId } from '@/api/types';

export type Overlay = 'palette' | 'eq' | 'layout' | 'hotkeys' | 'settings' | 'details' | 'albumEq' | 'smart' | 'duplicates' | 'missing' | null;

/** Entry of a 'custom' menu. Plain `{ label, run }` is an item; `t: 'sep' | 'label'` adds structure, `sub` a submenu. */
export interface MenuItem {
  t?: 'item' | 'sep' | 'label';
  label?: string; hint?: string;
  /** ✓ or another right-side mark. */
  mark?: string;
  tone?: 'accent' | 'muted';
  disabled?: boolean;
  run?: () => void;
  sub?: MenuItem[];
  /** Expands to the filterable recent-first «Add to playlist» submenu for these tracks. */
  addToPlaylist?: TrackId[];
  /** Part of a scrolling block (long lists, max 240 px): consecutive `scroll` items share one scroller. */
  scroll?: boolean;
}

export interface MenuRequest {
  /** 'custom' = a small static menu given by `items` (e.g. the sidebar «+»). */
  kind: 'tracks' | 'playlist' | 'album' | 'artist' | 'addToPlaylist' | 'custom';
  x: number; y: number;
  /** kind 'custom': menu title + entries. */
  title?: string;
  items?: MenuItem[];
  trackIds?: TrackId[];
  playlistId?: PlaylistId;
  albumId?: AlbumId;
  /** kind 'artist': the library artist (album artist) name; '' = the tracks without an artist tag. */
  artist?: string;
  /** Playlist the tracks were picked from (enables "Убрать из «X»"). */
  fromPlaylistId?: PlaylistId;
  /** Indices within the source playlist (for removal of duplicates correctly). */
  fromIndices?: number[];
}

export interface Toast { id: number; text: string; action?: { label: string; run: () => void }; /** Critical failure (still shown in mini player). */ urgent?: boolean; /** Playing the exit animation. */ leaving?: boolean; }

export interface ModalRequest {
  kind: 'input' | 'confirm';
  title: string;
  text?: string;
  value?: string;
  okLabel?: string;
  danger?: boolean;
  focusCancel?: boolean;
  resolve: (value: string | null) => void;
}

export type LibraryMode = 'albums' | 'genres' | 'folders';

export interface LibraryNav {
  mode?: LibraryMode;
  artist: string | null;
  albumId: AlbumId | null;
  genre?: string | null;
  folder?: string | null;
}

interface UiStore {
  activePlaylistId: PlaylistId;
  library: LibraryNav;
  overlay: Overlay;
  detailsTrackId: TrackId | null;
  /** Album shown by the 'albumEq' overlay (Авто-EQ альбома). */
  albumEqId: AlbumId | null;
  menu: MenuRequest | null;
  modal: ModalRequest | null;
  toasts: Toast[];
  mini: boolean;
  /** Per-playlist filter text. */
  filter: Record<string, string>;
  /** Track to scroll to + flash (search jump / "go to playing"). */
  reveal: { trackId: TrackId; at: number } | null;
}

export const useUi = create<UiStore>(() => ({
  activePlaylistId: 'all',
  library: { artist: null, albumId: null },
  overlay: null, detailsTrackId: null, albumEqId: null, menu: null, modal: null, toasts: [], mini: false, filter: {}, reveal: null,
}));

/** Toast lifetimes: plain 2.8 s; with an action («Отменить», «Вернуть», «Открыть») 5 s — time to read and reach it. */
export const TOAST_MS = 2800, TOAST_ACTION_MS = 5000;
/** Exit animation (`.toast.out`, overlays.css) and the minimum time left after the pointer leaves a held toast. */
const TOAST_EXIT_MS = 160, TOAST_RELEASE_MS = 1200;
let toastId = 0;
/** Per-toast clock: `timer` runs until `ends`; while held (hover / focus) there is no timer and `left` ms remain. */
interface ToastClock { timer?: ReturnType<typeof setTimeout>; ends: number; held: boolean; left: number }
const toastClocks = new Map<number, ToastClock>();
const setLeaving = (id: number, leaving: boolean) => useUi.setState((s) => (
  s.toasts.some((x) => x.id === id && !!x.leaving !== leaving) ? { toasts: s.toasts.map((x) => (x.id === id ? { ...x, leaving } : x)) } : s
));

function armToast(id: number, ms: number) {
  const c = toastClocks.get(id) ?? { ends: 0, held: false, left: 0 };
  clearTimeout(c.timer);
  c.held = false; c.ends = Date.now() + ms;
  c.timer = setTimeout(() => {
    setLeaving(id, true);
    c.ends = 0;
    c.timer = setTimeout(() => dismissToast(id), TOAST_EXIT_MS);
  }, ms);
  toastClocks.set(id, c);
}

/** «Topic: value» readouts share a topic (the text before the first «: »). Toasts whose action does something
 *  («Отменить», «Вернуть», «В плейлист») have none — only a plain one or a «Настроить…» link may be replaced. */
const toastTopic = (t: Pick<Toast, 'text' | 'action'>) => {
  if (t.action && !t.action.label.startsWith(tr('common.action.configure').replace('…', ''))) return null;
  const i = t.text.indexOf(': ');
  return i > 0 && i <= 28 ? t.text.slice(0, i) : null;
};

/** `ms` overrides the lifetime (a hint that should stay readable a little longer). `urgent` keeps errors visible in mini mode. */
export function toast(text: string, action?: Toast['action'], ms?: number, urgent?: boolean) {
  const t: Toast = { id: ++toastId, text, action, ...(urgent ? { urgent: true } : {}) };
  useUi.setState((s) => {
    // A state readout about the same thing («A/B: …», «Таймер сна: …», «Crossfeed: …») replaces the one on screen
    // instead of stacking under it — flipping a switch back and forth used to leave two contradicting toasts.
    const topic = toastTopic(t);
    const kept = topic ? s.toasts.filter((x) => toastTopic(x) !== topic) : s.toasts;
    for (const old of s.toasts) if (!kept.slice(-2).includes(old)) { clearTimeout(toastClocks.get(old.id)?.timer); toastClocks.delete(old.id); }
    return { toasts: [...kept.slice(-2), t] };
  });
  armToast(t.id, ms ?? (action ? TOAST_ACTION_MS : TOAST_MS));
}
/** Remove a toast now (its action was used). */
export function dismissToast(id: number) {
  clearTimeout(toastClocks.get(id)?.timer); toastClocks.delete(id);
  useUi.setState((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) }));
}
/** Pointer over / keyboard focus inside a toast: stop its clock (and bring it back if it was already fading). */
export function holdToast(id: number) {
  const c = toastClocks.get(id); if (!c || c.held) return;
  clearTimeout(c.timer); c.timer = undefined;
  c.held = true; c.left = Math.max(0, c.ends - Date.now());
  setLeaving(id, false);
}
/** Pointer / focus left: the clock continues with what was left, but never less than a moment to come back. */
export function releaseToast(id: number) {
  const c = toastClocks.get(id); if (!c || !c.held) return;
  armToast(id, Math.max(TOAST_RELEASE_MS, c.left));
}

export const openOverlay = (overlay: Overlay) => useUi.setState({ overlay, menu: null });
export const closeOverlay = () => useUi.setState({ overlay: null });
/** «Авто-EQ альбома…» panel. */
export const openAlbumEq = (albumId: AlbumId) => useUi.setState({ overlay: 'albumEq', albumEqId: albumId, menu: null });

export function askInput(title: string, value = '', okLabel = tr('common.action.save')): Promise<string | null> {
  return new Promise((resolve) => useUi.setState({ modal: { kind: 'input', title, value, okLabel, resolve } }));
}
export function askConfirm(title: string, text: string, okLabel = tr('common.action.delete'), danger = true, options?: { focusCancel: boolean }): Promise<boolean> {
  return new Promise((resolve) => useUi.setState({ modal: { kind: 'confirm', title, text, okLabel, danger, ...options, resolve: (v) => resolve(v !== null) } }));
}
