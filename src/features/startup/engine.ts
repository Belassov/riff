/**
 * Audio engine health (src-tauri/src/recover.rs). When an engine thread dies the backend emits `engine:status`
 * `{ alive: false }`: every transport command is a no-op until the engine is rebuilt, so the UI says so
 * (EngineBar) instead of showing dead buttons. `restartEngine()` builds a new engine with the same settings; the
 * session comes back paused at the position where it stopped.
 */
import { create } from 'zustand';
import { api } from '@/api';
import { t } from '@/i18n';
import { toast } from '@/store/ui';

export const useEngine = create<{ alive: boolean; restarting: boolean }>(() => ({ alive: true, restarting: false }));

api.on('engine:status', (s) => useEngine.setState({ alive: s.alive }));
// the event may have fired before this module loaded (lazy boot, reload while the engine is down)
void api.getEngineStatus().then((s) => useEngine.setState({ alive: s.alive })).catch(() => { /* older backend / no backend */ });

export async function restartEngine() {
  if (useEngine.getState().restarting) return;
  useEngine.setState({ restarting: true });
  try {
    const s = await api.restartEngine();
    useEngine.setState({ alive: s.alive });
    toast(s.alive ? t('startup.engine.restarted') : t('startup.engine.restartFailed'));
  } catch (e) {
    toast(t('startup.engine.restartFailedWith', { error: String(e) }));
  } finally {
    useEngine.setState({ restarting: false });
  }
}
