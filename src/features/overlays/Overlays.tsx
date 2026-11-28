/**
 * Overlay layer, top to bottom: toasts (80) › modal dialogs (75) › context menu (70) › overlay (60):
 * palette | eq | layout | settings | hotkeys | details | albumEq. Only one overlay at a time (useUi().overlay).
 * Esc is handled globally by `app.escape` (menu → modal → overlay).
 * Motion: overlays fade/scale in (--dur-3) and stay mounted (inert) for a --dur-2 exit after closing;
 * opening another overlay interrupts the exit immediately.
 *
 * Code splitting: only the palette, menus, dialogs and toasts are in the main bundle. Every other overlay is a
 * lazy chunk (`LAZY` below) — first paint ships less; the chunks are fetched in the background right after boot
 * (idle time), so the first open is still instant. Anything that only *opens* an overlay must import the opener
 * (store/ui `openOverlay`, ./settingsNav, features/smart/open), never the overlay component's module.
 */
import { lazy, Suspense, useEffect } from 'react';
import { runCommand } from '@/commands/registry';
import { useLibrary } from '@/store/library';
import { useUi } from '@/store/ui';
import { ContextMenu } from './ContextMenu';
import { DropOverlay } from './DropOverlay';
import { Modal } from './Modal';
import { Palette } from './Palette';
import { warmSearch } from './searchData';
import { LeavingContext, usePresence } from './shared';
import { Toasts } from './Toasts';
import { EngineBar } from '@/features/startup/EngineBar';
import './overlays.css';

/** Lazy overlay chunks: one loader per overlay (also used to warm them up after boot). */
const LAZY = {
  eq: () => import('./EqModal').then((m) => ({ default: m.EqModal })),
  layout: () => import('./LayoutDrawer').then((m) => ({ default: m.LayoutDrawer })),
  settings: () => import('./SettingsModal').then((m) => ({ default: m.SettingsModal })),
  hotkeys: () => import('./HotkeysHelp').then((m) => ({ default: m.HotkeysHelp })),
  details: () => import('./TrackDetails').then((m) => ({ default: m.TrackDetails })),
  albumEq: () => import('./AlbumEqPanel').then((m) => ({ default: m.AlbumEqPanel })),
  smart: () => import('@/features/smart/SmartBuilder').then((m) => ({ default: m.SmartBuilder })),
  duplicates: () => import('@/features/duplicates/DuplicatesModal').then((m) => ({ default: m.DuplicatesModal })),
  missing: () => import('@/features/duplicates/MissingFilesModal').then((m) => ({ default: m.MissingFilesModal })),
};
const EqModal = lazy(LAZY.eq), LayoutDrawer = lazy(LAZY.layout), SettingsModal = lazy(LAZY.settings), HotkeysHelp = lazy(LAZY.hotkeys),
  TrackDetails = lazy(LAZY.details), AlbumEqPanel = lazy(LAZY.albumEq), SmartBuilder = lazy(LAZY.smart),
  DuplicatesModal = lazy(LAZY.duplicates), MissingFilesModal = lazy(LAZY.missing);

/** Fetch the overlay chunks while the app is idle (one after another), so opening one never waits for the network/disk. */
function warmOverlays() {
  const idle: (cb: () => void) => void = 'requestIdleCallback' in window ? (cb) => window.requestIdleCallback(cb, { timeout: 4000 }) : (cb) => setTimeout(cb, 1200);
  const queue = Object.values(LAZY);
  const next = () => { const load = queue.shift(); if (load) void load().catch(() => {}).then(() => idle(next)); };
  idle(next);
}

export function Overlays() {
  const { shown: overlay, leaving, gen } = usePresence(useUi((s) => s.overlay));
  const version = useLibrary((s) => s.version);
  useEffect(() => { if (version) warmSearch(); }, [version]);
  useEffect(warmOverlays, []);
  // The 400×330 mini window cannot hold a 900 px modal: anything but the palette returns to the full window first.
  const mini = useUi((s) => s.mini);
  useEffect(() => { if (mini && overlay && overlay !== 'palette') runCommand('view.mini'); }, [mini, overlay]);
  return (
    <>
      <LeavingContext.Provider value={leaving} key={gen}>
        {overlay === 'palette' && <Palette />}
        <Suspense fallback={null}>
        {overlay === 'eq' && <EqModal />}
        {overlay === 'layout' && <LayoutDrawer />}
        {overlay === 'settings' && <SettingsModal />}
        {overlay === 'hotkeys' && <HotkeysHelp />}
        {overlay === 'details' && <TrackDetails />}
        {overlay === 'albumEq' && <AlbumEqPanel />}
        {overlay === 'smart' && <SmartBuilder />}
        {overlay === 'duplicates' && <DuplicatesModal />}
        {overlay === 'missing' && <MissingFilesModal />}
        </Suspense>
      </LeavingContext.Provider>
      <ContextMenu />
      <Modal />
      <DropOverlay />
      <EngineBar />
      <Toasts />
    </>
  );
}
