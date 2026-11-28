/**
 * Overlay layer, top to bottom: toasts (80) › modal dialogs (75) › context menu (70) › overlay (60):
 * palette | eq | layout | settings | hotkeys | details. Only one overlay at a time (useUi().overlay).
 * Esc is handled globally by `app.escape` (menu → modal → overlay).
 */
import { useEffect } from 'react';
import { useLibrary } from '@/store/library';
import { useUi } from '@/store/ui';
import { ContextMenu } from './ContextMenu';
import { EqModal } from './EqModal';
import { HotkeysHelp } from './HotkeysHelp';
import { LayoutDrawer } from './LayoutDrawer';
import { Modal } from './Modal';
import { Palette } from './Palette';
import { warmSearch } from './searchData';
import { SettingsModal } from './SettingsModal';
import { Toasts } from './Toasts';
import { TrackDetails } from './TrackDetails';
import './overlays.css';

export function Overlays() {
  const overlay = useUi((s) => s.overlay);
  const version = useLibrary((s) => s.version);
  useEffect(() => { if (version) warmSearch(); }, [version]);
  return (
    <>
      {overlay === 'palette' && <Palette />}
      {overlay === 'eq' && <EqModal />}
      {overlay === 'layout' && <LayoutDrawer />}
      {overlay === 'settings' && <SettingsModal />}
      {overlay === 'hotkeys' && <HotkeysHelp />}
      {overlay === 'details' && <TrackDetails />}
      <ContextMenu />
      <Modal />
      <Toasts />
    </>
  );
}
