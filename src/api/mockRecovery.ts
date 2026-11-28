/**
 * Mock of the recovery commands (src-tauri/src/lifecycle.rs, recover.rs) so both screens can be seen in a browser:
 *   ?dberror=1     → the startup error screen (corrupt library, with a backup to restore); «Повторить» keeps failing,
 *                    «Восстановить из резервной копии» and «Начать с новой базой» start the app
 *   ?enginedown=1  → the «Аудиодвижок остановился» bar 3 s after boot; «Перезапустить» clears it
 */
import type { Backend, BackendEvents, EngineStatus, StartupError } from './types';

type Emit = <K extends keyof BackendEvents>(k: K, p: BackendEvents[K]) => void;
type RecoveryApi = Pick<Backend, 'pickSavePath' | 'getStartupError' | 'startupRetry' | 'startupResetDatabase' | 'startupRestoreBackup' | 'openDataFolder' | 'getEngineStatus' | 'restartEngine'>;

export function createMockRecovery(emit: Emit): RecoveryApi {
  const q = new URLSearchParams(location.search);
  let startup: StartupError | null = q.has('dberror')
    ? { kind: 'database', reason: 'corrupt', message: 'Файл библиотеки повреждён.', detail: 'the library database is corrupt: file is not a database', dbPath: 'C:\\Riff\\data\\library.sqlite', dataDir: 'C:\\Riff\\data', canReset: true, backup: 'library.sqlite.pre-v5-20261128-183000.bak' }
    : null;
  let engine: EngineStatus = { alive: true, reason: null };
  if (q.has('enginedown')) setTimeout(() => { engine = { alive: false, reason: 'the engine thread ended (mock)' }; emit('engine:status', engine); }, 3000);
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const start = async () => { await wait(400); startup = null; return null; };
  return {
    pickSavePath: async (name) => `C:\\Users\\me\\Documents\\${name}`,
    getStartupError: async () => startup,
    startupRetry: async () => { await wait(400); return startup; },
    startupResetDatabase: start,
    startupRestoreBackup: start,
    openDataFolder: async () => { console.info('[mock] openDataFolder'); },
    getEngineStatus: async () => engine,
    restartEngine: async () => { await wait(300); engine = { alive: true, reason: null }; emit('engine:status', engine); return engine; },
  };
}
