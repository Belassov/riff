/** «Система» commands: quit (Ctrl+Q), open the tab, one on/off command per Windows-integration feature. */
import { api } from '@/api';
import type { SystemSettings } from '@/api/types';
import { registerCommands, type Command } from '@/commands/registry';
import { openSettings } from '@/features/overlays/settingsNav';
import { flushSettings } from '@/store/settings';
import { systemSettings, useSystem } from '@/store/system';
import { toast } from '@/store/ui';

type Flag = { [K in keyof SystemSettings]: SystemSettings[K] extends boolean ? K : never }[keyof SystemSettings];

/** Flip one switch and say what happened (the setting itself lives in Settings → «Система»). */
async function toggle(key: Flag, name: string) {
  const s = await systemSettings();
  if (!s) return;
  const on = !s[key];
  useSystem.getState().update({ [key]: on });
  toast(`${name}: ${on ? 'вкл' : 'выкл'}`, { label: 'Настроить', run: () => openSettings('system') });
}

const KW = 'система windows интеграция';
const flag = (id: string, key: Flag, name: string, keywords: string): Command => ({
  id, title: `${name} вкл/выкл`, group: 'Приложение', keywords: `${KW} ${keywords}`, run: () => toggle(key, name),
});

registerCommands([
  {
    // Quits for real, also when «Закрывать в трей» is on (the window's ✕ then only hides it).
    id: 'app.quit', title: 'Выйти из Riff', group: 'Приложение', keys: ['Ctrl+Q'], keywords: 'выход закрыть quit exit',
    run: () => { flushSettings(); return api.quitApp(); },
  },
  { id: 'view.settingsSystem', title: 'Настройки: система (трей, глобальные клавиши, автозапуск)', group: 'Приложение', keywords: `${KW} tray hotkeys discord уведомления`, run: () => openSettings('system') },
  flag('system.closeToTray', 'closeToTray', 'Закрывать в трей', 'tray крестик свернуть'),
  flag('system.minimizeToTray', 'minimizeToTray', 'Сворачивать в трей', 'tray свернуть'),
  flag('system.globalHotkeys', 'globalHotkeys', 'Глобальные клавиши', 'hotkeys сочетания фон'),
  flag('system.taskbarProgress', 'taskbarProgress', 'Прогресс трека на панели задач', 'taskbar прогресс'),
  flag('system.trackNotifications', 'trackNotifications', 'Уведомление о смене трека', 'toast notification тост'),
  flag('system.autostart', 'autostart', 'Запускать вместе с Windows', 'автозапуск автозагрузка startup'),
  flag('system.discord', 'discord', 'Discord Rich Presence', 'дискорд статус'),
]);
