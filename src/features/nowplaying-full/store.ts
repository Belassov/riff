/**
 * Fullscreen «Сейчас играет» state (ephemeral): open / close / toggle.
 * While open, <App> renders only this view (+ overlays), like the mini player — the main UI's canvases and
 * lists are unmounted, so nothing ticks behind it. In Tauri the window also goes real fullscreen and returns
 * to its previous state on exit (needs the `core:window:allow-set-fullscreen` capability; without it the view
 * simply fills the window).
 * The view closes by itself when the user navigates somewhere (palette jump, go-to-playing, Ctrl+1/2, mini).
 */
import { create } from 'zustand';
import { isTauri } from '@/api';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';

export const useNpFull = create<{ open: boolean }>(() => ({ open: false }));

let winMod: Promise<typeof import('@tauri-apps/api/window')> | null = null;
/** Was the native window already fullscreen before we opened (then we leave it alone on exit)? */
let wasFullscreen = false;

async function nativeFullscreen(on: boolean) {
  if (!isTauri) return;
  try {
    winMod ??= import('@tauri-apps/api/window');
    const win = (await winMod).getCurrentWindow();
    if (on) { wasFullscreen = await win.isFullscreen(); if (!wasFullscreen) await win.setFullscreen(true); }
    else if (!wasFullscreen) await win.setFullscreen(false);
  } catch { /* no permission / not a Tauri window → the view still fills the window */ }
}

export function openNpFull() {
  if (useNpFull.getState().open || useUi.getState().mini) return;
  useNpFull.setState({ open: true });
  void nativeFullscreen(true);
}
export function closeNpFull() {
  if (!useNpFull.getState().open) return;
  useNpFull.setState({ open: false });
  void nativeFullscreen(false);
}
export const toggleNpFull = () => (useNpFull.getState().open ? closeNpFull() : openNpFull());

// Navigation elsewhere ends the immersive view (the user asked to see something in the main UI).
useUi.subscribe((n, p) => {
  if (!useNpFull.getState().open) return;
  if (n.mini !== p.mini || n.reveal !== p.reveal || n.activePlaylistId !== p.activePlaylistId || n.library !== p.library) closeNpFull();
});
useSettings.subscribe((n, p) => { if (useNpFull.getState().open && n.view !== p.view) closeNpFull(); });
