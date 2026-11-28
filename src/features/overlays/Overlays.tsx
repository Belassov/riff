/**
 * Overlay layer, top to bottom: toasts (80) › modal dialogs (75) › context menu (70) › overlay (60):
 * palette | eq | layout | settings | hotkeys | details | albumEq. Only one overlay at a time (useUi().overlay).
 * Esc is handled globally by `app.escape` (menu → modal → overlay).
 * Motion: overlays fade/scale in (--dur-3) and stay mounted (inert) for a --dur-2 exit after closing;
 * opening another overlay interrupts the exit immediately.
 */
import { useEffect } from 'react';
import { useLibrary } from '@/store/library';
import { useUi } from '@/store/ui';
import { AlbumEqPanel } from './AlbumEqPanel';
import { ContextMenu } from './ContextMenu';
import { EqModal } from './EqModal';
import { HotkeysHelp } from './HotkeysHelp';
import { LayoutDrawer } from './LayoutDrawer';
import { Modal } from './Modal';
import { Palette } from './Palette';
import { warmSearch } from './searchData';
import { SettingsModal } from './SettingsModal';
import { LeavingContext, usePresence } from './shared';
import { Toasts } from './Toasts';
import { TrackDetails } from './TrackDetails';
import './overlays.css';

export function Overlays() {
  const { shown: overlay, leaving, gen } = usePresence(useUi((s) => s.overlay));
  const version = useLibrary((s) => s.version);
  useEffect(() => { if (version) warmSearch(); }, [version]);
  return (
    <>
      <LeavingContext.Provider value={leaving} key={gen}>
        {overlay === 'palette' && <Palette />}
        {overlay === 'eq' && <EqModal />}
        {overlay === 'layout' && <LayoutDrawer />}
        {overlay === 'settings' && <SettingsModal />}
        {overlay === 'hotkeys' && <HotkeysHelp />}
        {overlay === 'details' && <TrackDetails />}
        {overlay === 'albumEq' && <AlbumEqPanel />}
      </LeavingContext.Provider>
      <ContextMenu />
      <Modal />
      <Toasts />
    </>
  );
}
