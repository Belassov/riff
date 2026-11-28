/**
 * Browser fake of the Windows integration (src-tauri/src/system.rs): settings live in localStorage,
 * nothing is really registered. To make the «Система» tab testable in a plain browser:
 *   - a global combo that Windows itself owns (Ctrl+Alt+Delete, Alt+Tab, Alt+F4) "fails to register";
 *   - Discord: no Application ID → 'noAppId', otherwise 'waiting' (Discord is never running here);
 *   - dragging real files over the page emits `files:drag` like the Tauri window does.
 */
import type { Backend, BackendEvents, GlobalAction, SystemSettings, SystemStatus } from './types';

export const DEFAULT_SYSTEM: SystemSettings = {
  globalHotkeys: false,
  globalKeys: { playPause: 'Ctrl+Alt+P', next: 'Ctrl+Alt+ArrowRight', prev: 'Ctrl+Alt+ArrowLeft', volUp: 'Ctrl+Alt+ArrowUp', volDown: 'Ctrl+Alt+ArrowDown', toggleWindow: 'Ctrl+Alt+R', love: '' },
  taskbarProgress: true, closeToTray: false, minimizeToTray: false, trackNotifications: false,
  discord: false, discordAppId: '', autostart: false, trayHintShown: false,
};

const TAKEN = new Set(['Ctrl+Alt+Delete', 'Alt+Tab', 'Alt+F4']);

type Emit = <K extends keyof BackendEvents>(k: K, p: BackendEvents[K]) => void;
type SystemApi = Pick<Backend, 'getSystemSettings' | 'setSystemSettings' | 'getSystemStatus' | 'uiReady' | 'quitApp' | 'getSystemLocale' | 'setUiLanguage'>;

export function createMockSystem(emit: Emit): SystemApi {
  let s: SystemSettings = structuredClone(DEFAULT_SYSTEM);
  try {
    const saved = JSON.parse(localStorage.getItem('riff-system') ?? 'null') as Partial<SystemSettings> | null;
    if (saved) s = { ...s, ...saved, globalKeys: { ...s.globalKeys, ...(saved.globalKeys ?? {}) } };
  } catch { /* ignore */ }

  const status = (): SystemStatus => {
    const hotkeyErrors: SystemStatus['hotkeyErrors'] = {};
    if (s.globalHotkeys) {
      const seen = new Map<string, GlobalAction>();
      for (const [a, combo] of Object.entries(s.globalKeys) as Array<[GlobalAction, string]>) {
        if (!combo) continue;
        if (TAKEN.has(combo)) hotkeyErrors[a] = 'Сочетание занято системой или другой программой';
        else if (seen.has(combo)) hotkeyErrors[a] = 'То же сочетание назначено другому действию';
        seen.set(combo, a);
      }
    }
    return {
      active: true, hotkeyErrors,
      discord: !s.discord ? 'off' : s.discordAppId.trim() ? 'waiting' : 'noAppId',
      discordUser: null, discordError: null, autostartError: null, notificationError: null,
    };
  };

  // Explorer drag over the page → the same event the Tauri window emits (DropOverlay).
  let depth = 0;
  const files = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  window.addEventListener('dragenter', (e) => { if (!files(e)) return; if (++depth === 1) emit('files:drag', { active: true, count: e.dataTransfer?.items.length || 1 }); });
  window.addEventListener('dragover', (e) => { if (files(e)) e.preventDefault(); });
  window.addEventListener('dragleave', (e) => { if (!files(e)) return; if (--depth <= 0) { depth = 0; emit('files:drag', { active: false, count: 0 }); } });
  window.addEventListener('drop', (e) => { if (!files(e)) return; e.preventDefault(); depth = 0; emit('files:drag', { active: false, count: 0 }); });

  return {
    getSystemSettings: async () => structuredClone(s),
    setSystemSettings: async (next) => {
      s = structuredClone(next);
      try { localStorage.setItem('riff-system', JSON.stringify(s)); } catch { /* ignore */ }
      const st = status();
      emit('system:status', st);
      return st;
    },
    getSystemStatus: async () => status(),
    uiReady: async () => {},
    quitApp: async () => { console.info('[mock] quitApp'); },
    // `?lang=de` pretends the OS is German (detection test in a plain browser); otherwise the browser's languages.
    getSystemLocale: async () => {
      const forced = new URLSearchParams(location.search).get('lang');
      return forced ? [forced] : [...navigator.languages];
    },
    setUiLanguage: async () => {},
  };
}
