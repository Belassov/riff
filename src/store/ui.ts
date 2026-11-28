/** Ephemeral UI state (not persisted): overlays, menus, toasts, library navigation, selection. */
import { create } from 'zustand';
import type { AlbumId, PlaylistId, TrackId } from '@/api/types';

export type Overlay = 'palette' | 'eq' | 'layout' | 'hotkeys' | 'settings' | 'details' | 'albumEq' | null;

export interface MenuRequest {
  kind: 'tracks' | 'playlist' | 'album';
  x: number; y: number;
  trackIds?: TrackId[];
  playlistId?: PlaylistId;
  albumId?: AlbumId;
  /** Playlist the tracks were picked from (enables "Убрать из «X»"). */
  fromPlaylistId?: PlaylistId;
  /** Indices within the source playlist (for removal of duplicates correctly). */
  fromIndices?: number[];
}

export interface Toast { id: number; text: string; action?: { label: string; run: () => void }; }

export interface ModalRequest {
  kind: 'input' | 'confirm';
  title: string;
  text?: string;
  value?: string;
  okLabel?: string;
  danger?: boolean;
  resolve: (value: string | null) => void;
}

interface UiStore {
  activePlaylistId: PlaylistId;
  library: { artist: string | null; albumId: AlbumId | null };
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

let toastId = 0;
export function toast(text: string, action?: Toast['action']) {
  const t: Toast = { id: ++toastId, text, action };
  useUi.setState((s) => ({ toasts: [...s.toasts.slice(-2), t] }));
  setTimeout(() => useUi.setState((s) => ({ toasts: s.toasts.filter((x) => x.id !== t.id) })), 2800);
}

export const openOverlay = (overlay: Overlay) => useUi.setState({ overlay, menu: null });
export const closeOverlay = () => useUi.setState({ overlay: null });
/** «Авто-EQ альбома…» panel. */
export const openAlbumEq = (albumId: AlbumId) => useUi.setState({ overlay: 'albumEq', albumEqId: albumId, menu: null });

export function askInput(title: string, value = '', okLabel = 'Сохранить'): Promise<string | null> {
  return new Promise((resolve) => useUi.setState({ modal: { kind: 'input', title, value, okLabel, resolve } }));
}
export function askConfirm(title: string, text: string, okLabel = 'Удалить', danger = true): Promise<boolean> {
  return new Promise((resolve) => useUi.setState({ modal: { kind: 'confirm', title, text, okLabel, danger, resolve: (v) => resolve(v !== null) } }));
}
