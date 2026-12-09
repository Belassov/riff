/** «Система» commands: quit (Ctrl+Q), open the tab, one on/off command per Windows-integration feature, the language picker. */
import { api } from '@/api';
import type { SystemSettings } from '@/api/types';
import { registerCommands, type Command } from '@/commands/registry';
import { openSettings } from '@/features/overlays/settingsNav';
import { t, type Key } from '@/i18n';
import { flushSettings } from '@/store/settings';
import { systemSettings, useSystem } from '@/store/system';
import { toast } from '@/store/ui';

type Flag = { [K in keyof SystemSettings]: SystemSettings[K] extends boolean ? K : never }[keyof SystemSettings];
type FlagName = 'closeToTray' | 'minimizeToTray' | 'globalHotkeys' | 'taskbarProgress' | 'trackNotifications' | 'autostart' | 'discord';
const nameKey = (n: FlagName) => `settings.cmd.name.${n}` as Key;
const kwKey = (n: FlagName) => `settings.cmd.kw.${n}` as Key;

/** Flip one switch and say what happened (the setting itself lives in Settings → «Система»). */
async function toggle(key: Flag, name: FlagName) {
  const s = await systemSettings();
  if (!s) return;
  const on = !s[key];
  useSystem.getState().update({ [key]: on }, () => {
    toast(t('settings.cmd.flagState', { name: t(nameKey(name)), state: t(on ? 'settings.cmd.stateOn' : 'settings.cmd.stateOff') }), { label: t('common.action.configure'), run: () => openSettings('system') });
  });
}

const flag = (id: string, key: Flag, name: FlagName): Command => ({
  id, title: () => t('settings.cmd.flagToggle', { name: t(nameKey(name)) }), group: 'app', noHotkeys: true, keywords: () => t(kwKey(name)), run: () => toggle(key, name),
});

/** Settings → System → Language: open the tab and put the focus on the picker once the modal has mounted. */
function openLanguage() {
  openSettings('system');
  let tries = 0;
  const focus = () => {
    const el = document.querySelector<HTMLElement>('[data-lang-select]');
    if (el) { el.focus(); return; }
    if (++tries < 20) requestAnimationFrame(focus);
  };
  requestAnimationFrame(focus);
}

registerCommands([
  {
    // Quits for real, also when «Закрывать в трей» is on (the window's ✕ then only hides it).
    id: 'app.quit', title: () => t('settings.cmd.quit'), group: 'app', keys: ['Ctrl+Q'], keywords: () => t('settings.cmd.quitKw'),
    run: async () => { await flushSettings(); return api.quitApp(); },
  },
  { id: 'view.settingsSystem', title: () => t('settings.cmd.openSystem'), group: 'app', keywords: () => t('settings.cmd.openSystemKw'), run: () => openSettings('system') },
  {
    id: 'app.openDataFolder', title: () => t('settings.about.openData'), group: 'app', keywords: () => t('settings.about.dataKw'),
    run: () => void api.openDataFolder().catch((e) => toast(t('settings.about.openDataFailed', { err: String(e) }))),
  },
  { id: 'app.language', title: () => t('common.cmd.language'), group: 'app', keywords: () => t('common.cmd.languageKw'), run: openLanguage },
  flag('system.closeToTray', 'closeToTray', 'closeToTray'),
  flag('system.minimizeToTray', 'minimizeToTray', 'minimizeToTray'),
  flag('system.globalHotkeys', 'globalHotkeys', 'globalHotkeys'),
  flag('system.taskbarProgress', 'taskbarProgress', 'taskbarProgress'),
  flag('system.trackNotifications', 'trackNotifications', 'trackNotifications'),
  flag('system.autostart', 'autostart', 'autostart'),
  flag('system.discord', 'discord', 'discord'),
]);
