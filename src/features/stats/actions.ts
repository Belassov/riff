/** Stats / history operations with UX (toasts, confirms). The page itself is StatsView.tsx. */
import { create } from 'zustand';
import { api } from '@/api';
import { t } from '@/i18n';
import { settingsWriter } from '@/lib/settingsWriter';
import { useSettings } from '@/store/settings';
import { askConfirm, closeOverlay, toast } from '@/store/ui';

/** Open the «Статистика» page in the main area (settings.view = 'stats'). */
export function openStats() {
  closeOverlay();
  useSettings.getState().set({ view: 'stats' });
}

export function setHistoryEnabled(on: boolean) {
  useSettings.getState().set({ historyEnabled: on }); // synced to the backend by the subscription below
}

/** «Очистить историю»: removes the history rows only — play counts and «последнее прослушивание» stay. */
export async function clearHistory() {
  if (!(await askConfirm(t('stats.clear.title'), t('stats.clear.text'), t('stats.clear.ok')))) return;
  try { await api.clearHistory(); toast(t('stats.toast.cleared')); } catch (e) { toast(t('stats.toast.clearFailed', { error: String(e) })); }
}

// The setting lives in the UI settings (ui.json); the backend needs it to decide whether to write rows.
// Sync at boot and on edits. The backend exposes no getter for this setting.
let synced: boolean | null = null;
let publishing = false;
let retryValue: boolean | null = null;
export const useHistorySync = create(() => ({ failed: false }));

export function retryHistorySync() {
  if (retryValue === null) return;
  if (useSettings.getState().historyEnabled !== retryValue) setHistoryEnabled(retryValue);
  else void writer.schedule(retryValue);
}

const writer = settingsWriter<boolean>({
  topic: 'stats.historyTopic',
  async save(on, current) {
    try {
      if (on !== synced) await api.setHistoryEnabled(on);
      synced = on;
      if (current()) { retryValue = null; useHistorySync.setState({ failed: false }); }
    } catch (e) {
      if (current()) { retryValue = on; useHistorySync.setState({ failed: true }); }
      throw e;
    }
  },
  publish(on) {
    if (useSettings.getState().historyEnabled === on) return;
    publishing = true;
    useSettings.getState().set({ historyEnabled: on });
    publishing = false;
  },
});
useSettings.subscribe((s, prev) => {
  if (publishing || !s.loaded || (prev.loaded && s.historyEnabled === prev.historyEnabled)) return;
  if (retryValue !== null) { retryValue = null; useHistorySync.setState({ failed: false }); }
  const on = s.historyEnabled;
  void writer.schedule(on, 0, prev.loaded ? () => toast(t(on ? 'stats.toast.on' : 'stats.toast.off')) : undefined);
});
