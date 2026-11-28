/** Stats / history operations with UX (toasts, confirms). The page itself is StatsView.tsx. */
import { api } from '@/api';
import { useSettings } from '@/store/settings';
import { askConfirm, closeOverlay, toast } from '@/store/ui';

/** Open the «Статистика» page in the main area (settings.view = 'stats'). */
export function openStats() {
  closeOverlay();
  useSettings.getState().set({ view: 'stats' });
}

export function setHistoryEnabled(on: boolean) {
  useSettings.getState().set({ historyEnabled: on }); // synced to the backend by the subscription below
  toast(on ? 'История прослушиваний ведётся' : 'История прослушиваний выключена');
}

/** «Очистить историю»: removes the history rows only — play counts and «последнее прослушивание» stay. */
export async function clearHistory() {
  if (!(await askConfirm('Очистить историю прослушиваний?', 'Статистика начнётся с нуля. Счётчики прослушиваний треков, ♥ и плейлисты не изменятся.', 'Очистить'))) return;
  try { await api.clearHistory(); toast('История прослушиваний очищена'); } catch (e) { toast(`Не удалось очистить историю: ${String(e)}`); }
}

// The setting lives in the UI settings (ui.json); the backend needs it to decide whether to write rows.
// Fires once when the settings are loaded and then on every change.
let synced: boolean | null = null;
useSettings.subscribe((s) => {
  if (!s.loaded || s.historyEnabled === synced) return;
  synced = s.historyEnabled;
  void api.setHistoryEnabled(s.historyEnabled).catch(() => {});
});
