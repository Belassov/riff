import { beforeEach, describe, expect, it } from 'vitest';
import { GLOBAL_ACTIONS } from '@/store/system';
import { createMockSystem, DEFAULT_SYSTEM } from './mockSystem';
import type { BackendEvents, SystemStatus } from './types';

describe('system settings (mock backend + defaults)', () => {
  beforeEach(() => localStorage.clear());

  it('ships quiet defaults that match the action table', () => {
    const { globalHotkeys, closeToTray, minimizeToTray, trackNotifications, discord, autostart, taskbarProgress } = DEFAULT_SYSTEM;
    expect([globalHotkeys, closeToTray, minimizeToTray, trackNotifications, discord, autostart]).toEqual([false, false, false, false, false, false]);
    expect(taskbarProgress).toBe(true);
    // store/system.ts (UI table) and the defaults must agree action by action
    expect(Object.keys(DEFAULT_SYSTEM.globalKeys).sort()).toEqual(GLOBAL_ACTIONS.map((a) => a.id).sort());
    for (const a of GLOBAL_ACTIONS) expect(DEFAULT_SYSTEM.globalKeys[a.id]).toBe(a.def);
  });

  it('persists, reports hotkey problems only while the master switch is on, and emits status', async () => {
    const seen: SystemStatus[] = [];
    const emit = <K extends keyof BackendEvents>(k: K, p: BackendEvents[K]) => { if (k === 'system:status') seen.push(p as SystemStatus); };
    const sys = createMockSystem(emit);
    const s = await sys.getSystemSettings();
    const keys = { ...s.globalKeys, next: 'Ctrl+Alt+Delete', prev: 'Ctrl+Alt+P' };
    expect((await sys.setSystemSettings({ ...s, globalKeys: keys })).hotkeyErrors).toEqual({});
    const st = await sys.setSystemSettings({ ...s, globalHotkeys: true, globalKeys: keys, discord: true });
    expect(Object.keys(st.hotkeyErrors).sort()).toEqual(['next', 'prev']);
    expect(st.discord).toBe('noAppId');
    expect((await sys.setSystemSettings({ ...s, discord: true, discordAppId: '1234567890123456789' })).discord).toBe('waiting');
    expect(seen.length).toBe(3);
    // a new session reads what was saved
    expect((await createMockSystem(() => {}).getSystemSettings()).discordAppId).toBe('1234567890123456789');
  });

  it('turns a file drag over the page into files:drag events', () => {
    const drags: Array<BackendEvents['files:drag']> = [];
    createMockSystem((k, p) => { if (k === 'files:drag') drags.push(p as BackendEvents['files:drag']); });
    const fire = (type: string, types: string[]) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'dataTransfer', { value: { types, items: { length: 2 } } });
      window.dispatchEvent(e);
    };
    fire('dragenter', ['text/plain']); // not files → ignored
    fire('dragenter', ['Files']);
    fire('dragenter', ['Files']); // entering a child element
    fire('dragleave', ['Files']);
    expect(drags).toEqual([{ active: true, count: 2 }]);
    fire('dragleave', ['Files']);
    expect(drags).toEqual([{ active: true, count: 2 }, { active: false, count: 0 }]);
  });
});
