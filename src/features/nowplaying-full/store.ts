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

/** The last native fullscreen switch (enter or leave), so callers can wait until the window has settled. */
let nativeBusy: Promise<void> = Promise.resolve();

async function nativeFullscreen(on: boolean) {
  if (!isTauri) return;
  try {
    winMod ??= import('@tauri-apps/api/window');
    const win = (await winMod).getCurrentWindow();
    // test mode: never go native fullscreen — it shows and focuses the hidden test window on the user's desktop
    if ((window as unknown as { __RIFF_TEST_MODE__?: boolean }).__RIFF_TEST_MODE__) return;
    if (on) { wasFullscreen = await win.isFullscreen(); if (!wasFullscreen) await win.setFullscreen(true); }
    else if (!wasFullscreen) await win.setFullscreen(false);
  } catch { /* no permission / not a Tauri window → the view still fills the window */ }
}

export function openNpFull() {
  if (useNpFull.getState().open || useUi.getState().mini) return;
  useNpFull.setState({ open: true });
  nativeBusy = nativeBusy.then(() => nativeFullscreen(true));
}
export function closeNpFull() {
  if (!useNpFull.getState().open) return;
  useNpFull.setState({ open: false });
  nativeBusy = nativeBusy.then(() => nativeFullscreen(false));
}
/**
 * Close the view and wait until the native window is back out of fullscreen. For anything that is about to
 * change the window itself: the mini player remembers the window's size before shrinking it — switching to it
 * straight from fullscreen remembered the SCREEN size (and left a 1440 px wide «mini» window behind).
 */
export async function leaveNpFull(): Promise<void> {
  closeNpFull();
  await nativeBusy;
}
export const toggleNpFull = () => (useNpFull.getState().open ? closeNpFull() : openNpFull());

// Navigation elsewhere ends the immersive view (the user asked to see something in the main UI).
useUi.subscribe((n, p) => {
  if (!useNpFull.getState().open) return;
  if (n.mini !== p.mini || n.reveal !== p.reveal || n.activePlaylistId !== p.activePlaylistId || n.library !== p.library) closeNpFull();
});
useSettings.subscribe((n, p) => { if (useNpFull.getState().open && n.view !== p.view) closeNpFull(); });
