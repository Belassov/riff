/** Commands owned by the overlays feature (settings entry points). Palette/EQ/layout/hotkeys open via core.ts. */
import { registerCommands, type Command } from '@/commands/registry';
import { getTrack } from '@/store/library';
import { usePlayer } from '@/store/player';
import { MINI_VARIANTS, PANEL_COVERS, useSettings } from '@/store/settings';
import { openAlbumEq, openOverlay, toast, useUi } from '@/store/ui';
import { addLibraryFolder } from '@/actions';
import { openSettings } from './settingsNav';
import { lower, t } from '@/i18n';
import { setZoom, stepZoom, zoomAvailable, zoomLabel } from '@/lib/zoom';

/** Ctrl+= / Ctrl+− / Ctrl+0: «Масштаб интерфейса» (lib/zoom.ts). In a plain browser the keys stay with the browser's own zoom. */
function zoomBy(dir: 1 | -1 | 0) {
  const next = dir === 0 ? 1 : stepZoom(useSettings.getState().uiZoom, dir);
  setZoom(next);
  toast(t('overlays.toast.zoom', { v: zoomLabel(next) }));
}

const configureAppearance = () => ({ label: t('common.action.configure'), run: () => openOverlay('layout') });

registerCommands([
  ...PANEL_COVERS.map((cover): Command => {
    const title = () => t('overlays.cmd.panelCover', { size: lower(t(`overlays.layout.coverSize.${cover}`)) });
    return {
      id: `view.panelCover.${cover}`, title, group: 'view', noHotkeys: true, paletteSub: true, keywords: () => t('settings.elsewhere.panelCover.kw'),
      run: () => {
        const s = useSettings.getState();
        s.set({ panels: { ...s.panels, cover } });
        toast(title(), configureAppearance());
      },
    };
  }),
  ...MINI_VARIANTS.map((miniVariant): Command => {
    const title = () => t('overlays.cmd.miniVariant', { variant: lower(t(`overlays.layout.miniVariant.${miniVariant}`)) });
    return {
      id: `view.miniVariant.${miniVariant}`, title, group: 'view', noHotkeys: true, paletteSub: true, keywords: () => t('settings.elsewhere.miniVariant.kw'),
      run: () => {
        useSettings.getState().set({ miniVariant });
        if (!useUi.getState().mini) toast(title(), configureAppearance());
      },
    };
  }),
  { id: 'view.zoomIn', title: () => t('overlays.cmd.zoomIn'), group: 'view', keys: ['Ctrl+=', 'Ctrl+Shift+='], global: true, keywords: () => t('overlays.cmd.zoomInKw'), enabled: zoomAvailable, run: () => zoomBy(1) },
  { id: 'view.zoomOut', title: () => t('overlays.cmd.zoomOut'), group: 'view', keys: ['Ctrl+-'], global: true, keywords: () => t('overlays.cmd.zoomOutKw'), enabled: zoomAvailable, run: () => zoomBy(-1) },
  { id: 'view.zoomReset', title: () => t('overlays.cmd.zoomReset'), group: 'view', keys: ['Ctrl+0'], global: true, keywords: () => t('overlays.cmd.zoomResetKw'), enabled: zoomAvailable, run: () => zoomBy(0) },
  { id: 'library.addFolder', title: () => t('overlays.cmd.addFolder'), group: 'library', keywords: () => t('overlays.cmd.addFolderKw'), run: addLibraryFolder },
  { id: 'view.settingsLibrary', title: () => t('overlays.cmd.settingsLibrary'), group: 'library', keywords: () => t('overlays.cmd.settingsLibraryKw'), run: () => openSettings('library') },
  { id: 'view.settingsSound', title: () => t('overlays.cmd.settingsSound'), group: 'sound', keywords: () => t('overlays.cmd.settingsSoundKw'), run: () => openSettings('sound') },
  {
    id: 'eq.albumAutoEq', title: () => t('overlays.cmd.albumAutoEq'), group: 'sound', keywords: () => t('overlays.cmd.albumAutoEqKw'),
    run: () => { const id = usePlayer.getState().trackId; const tk = id != null ? getTrack(id) : undefined; if (tk && tk.albumId > 0) openAlbumEq(tk.albumId); else toast(t('overlays.toast.nothingPlaying')); },
  },
  {
    id: 'eq.autoEqAlbums', title: () => t('overlays.cmd.autoEqAlbums'), group: 'sound', keywords: () => t('overlays.cmd.autoEqAlbumsKw'),
    run: () => { const s = useSettings.getState(); const on = s.autoEqMode !== 'album'; s.set({ autoEqMode: on ? 'album' : 'off' }); toast(on ? t('overlays.toast.autoEqAlbums') : t('overlays.toast.autoEqOff')); },
  },
  { id: 'view.settingsHotkeys', title: () => t('overlays.cmd.settingsHotkeys'), group: 'app', keywords: () => t('overlays.cmd.settingsHotkeysKw'), run: () => openSettings('hotkeys') },
]);
