/**
 * Settings that live outside the settings modal (the «Оформление» drawer, the EQ modal, small menus) — listed so
 * the settings search still finds them: a result row says where the setting is and opens that place.
 * Keep in step with LayoutDrawer.tsx / EqModal.tsx when a control is added there (AGENTS.md «Where settings live»).
 */
import { runCommand } from '@/commands/registry';
import { t, type Key } from '@/i18n';
import { openOverlay } from '@/store/ui';

export interface ElsewhereSetting { id: string; label: string; kw: string; where: string; open: () => void }

const drawer = () => openOverlay('layout');
const eq = () => openOverlay('eq');

/** The list, built when asked (the texts follow the UI language). Ids stay English. */
export const elsewhere = (): ElsewhereSetting[] => {
  const item = (id: string, name: string, where: Key, open: () => void): ElsewhereSetting => ({
    id, label: t(`settings.elsewhere.${name}.label` as Key), kw: t(`settings.elsewhere.${name}.kw` as Key), where: t(where), open,
  });
  const A = 'settings.elsewhere.whereAppearance' as const, ADV = 'settings.elsewhere.whereAppearanceAdv' as const, EQ = 'settings.elsewhere.whereEq' as const;
  return [
    item('ui.style', 'style', A, drawer),
    item('ui.density', 'density', A, drawer),
    item('ui.columns', 'columns', A, drawer),
    item('ui.albumCards', 'albumCards', A, drawer),
    item('ui.followPlayback', 'followPlayback', A, drawer),
    item('ui.panels', 'panels', A, drawer),
    item('ui.panelCover', 'panelCover', A, drawer),
    item('ui.zoom', 'zoom', A, drawer),
    item('ui.animations', 'animations', ADV, drawer),
    item('ui.wavePulse', 'wavePulse', ADV, drawer),
    item('ui.miniVariant', 'miniVariant', ADV, drawer),
    item('ui.accentFromCover', 'accentFromCover', ADV, drawer),
    item('ui.customCovers', 'customCovers', ADV, drawer),
    item('ui.npFull', 'npFull', ADV, drawer),
    item('ui.timeRemaining', 'timeRemaining', ADV, drawer),
    item('eq.autoEq', 'autoEq', EQ, eq),
    item('eq.presets', 'presets', EQ, eq),
    item('app.whatsNew', 'whatsNew', 'settings.elsewhere.whereAbout', () => runCommand('app.whatsNew')),
  ];
};
