/**
 * Mock of the backend sleep timer (src-tauri/src/sleep.rs): same rules — 20 s square-curve fade before the end,
 * moving the volume during the fade cancels («I'm awake»), at the end pause and put the volume back.
 */
import type { Backend, BackendEvents, PlayerState, SleepTimer } from './types';

type Emit = <K extends keyof BackendEvents>(k: K, p: BackendEvents[K]) => void;
type SleepApi = Pick<Backend, 'getSleepTimer' | 'sleepStart' | 'sleepExtend' | 'sleepAfterAlbum' | 'sleepCancel'>;
interface Player { state: () => Pick<PlayerState, 'status' | 'volume'>; pause: () => Promise<void>; setVolume: (v: number) => Promise<void> }

const FADE_MS = 20_000;

export function createMockSleep(emit: Emit, player: Player): SleepApi {
  let endsAt: number | null = null, minutes: number | null = null, afterAlbum = false;
  let fade: { from: number; last: number } | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  const view = (ended: SleepTimer['ended'] = null): SleepTimer => ({ endsAt, minutes, ended, afterAlbum });
  const off = () => { endsAt = null; minutes = null; afterAlbum = false; fade = null; clearInterval(timer); timer = undefined; };
  const undoFade = () => { if (fade) void player.setVolume(fade.from); fade = null; };
  const tick = () => {
    if (endsAt == null) return;
    const left = endsAt - Date.now(), s = player.state();
    if (left <= 0) {
      const from = fade?.from ?? s.volume;
      off();
      void player.pause().then(() => player.setVolume(from));
      emit('sleep:state', view('stopped'));
      return;
    }
    if (left > FADE_MS || s.status !== 'playing') return;
    if (!fade) fade = { from: s.volume, last: s.volume };
    else if (Math.abs(s.volume - fade.last) > 0.02) { off(); emit('sleep:state', view('cancelled')); return; }
    const k = left / FADE_MS, v = Math.round(fade.from * k * k * 1000) / 1000;
    fade.last = v;
    void player.setVolume(v);
  };
  const changed = () => { const t = view(); emit('sleep:state', t); return t; };
  const run = () => { if (!timer) timer = setInterval(tick, 250); };
  return {
    getSleepTimer: async () => view(),
    sleepStart: async (m) => { undoFade(); afterAlbum = false; endsAt = Date.now() + m * 60_000; minutes = m; run(); return changed(); },
    sleepExtend: async (m) => {
      undoFade();
      afterAlbum = false;
      if (endsAt == null) { endsAt = Date.now() + m * 60_000; minutes = m; run(); } else { endsAt += m * 60_000; minutes = null; }
      return changed();
    },
    sleepAfterAlbum: async () => { undoFade(); off(); afterAlbum = true; return changed(); },
    sleepCancel: async () => { undoFade(); off(); return changed(); },
  };
}
