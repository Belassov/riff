/**
 * Settings that live outside the settings modal (the «Оформление» drawer, the EQ modal, small menus) — listed so
 * the settings search still finds them: a result row says where the setting is and opens that place.
 * Keep in step with LayoutDrawer.tsx / EqModal.tsx when a control is added there (AGENTS.md «Where settings live»).
 */
import { runCommand } from '@/commands/registry';
import { t, type Key } from '@/i18n';
import { openLayout } from '@/features/overlays/settingsNav';
import { closeOverlay, openOverlay } from '@/store/ui';

export interface ElsewhereSetting { id: string; label: string; kw: string; where: string; open: () => void }

const drawer = (target: string, adv = false) => () => openLayout(target, adv);
const eq = () => openOverlay('eq');

/** The list, built when asked (the texts follow the UI language). Ids stay English. */
export const elsewhere = (): ElsewhereSetting[] => {
  const item = (id: string, name: string, where: Key, open: () => void): ElsewhereSetting => ({
    id, label: t(`settings.elsewhere.${name}.label` as Key), kw: t(`settings.elsewhere.${name}.kw` as Key), where: t(where), open,
  });
  const A = 'settings.elsewhere.whereAppearance' as const, ADV = 'settings.elsewhere.whereAppearanceAdv' as const, EQ = 'settings.elsewhere.whereEq' as const;
  return [
    item('ui.style', 'style', A, drawer('style')),
    item('ui.density', 'density', A, drawer('density')),
    item('ui.columns', 'columns', A, drawer('columns')),
    item('ui.resetColWidths', 'resetColWidths', A, drawer('columns')),
    item('ui.albumCards', 'albumCards', A, drawer('albumCards')),
    item('ui.panels', 'panels', A, drawer('panels')),
    item('ui.panelCover', 'panelCover', A, drawer('panelCover')),
    item('ui.miniVariant', 'miniVariant', A, drawer('miniVariant')),
    item('ui.zoom', 'zoom', A, drawer('zoom')),
    item('ui.animations', 'animations', ADV, drawer('animations', true)),
    item('ui.wavePulse', 'wavePulse', ADV, drawer('wavePulse', true)),
    item('ui.accentFromCover', 'accentFromCover', ADV, drawer('accentFromCover', true)),
    item('ui.customCovers', 'customCovers', ADV, drawer('customCovers', true)),
    item('ui.timeRemaining', 'timeRemaining', ADV, drawer('timeRemaining', true)),
    item('ui.npFull', 'npFull', 'settings.elsewhere.whereFullscreen', () => { closeOverlay(); runCommand('view.nowPlaying'); }),
    item('eq.autoEq', 'autoEq', EQ, eq),
    item('eq.presets', 'presets', EQ, eq),
  ];
};
