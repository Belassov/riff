/**
 * Command registry — the single source of truth for user actions.
 * Every action (button, menu item, hotkey, Ctrl+K entry) should be a command so that
 * hotkeys, the palette and the hotkeys help screen stay in sync automatically.
 *
 * Add a command: put it in the feature's `commands.ts` and `registerCommands([...])` there;
 * import that file from src/commands/index.ts.
 */
export interface Command {
  /** Stable id, 'group.action' (e.g. 'player.togglePlay'). Used for hotkey overrides. */
  id: string;
  /** Russian label shown in Ctrl+K and the hotkeys screen. */
  title: string;
  /** Palette group/section. */
  group: 'Воспроизведение' | 'Навигация' | 'Плейлист' | 'Вид' | 'Звук' | 'Библиотека' | 'Приложение';
  /** Default key combos, e.g. ['Space'], ['Ctrl+K'], ['Ctrl+ArrowRight']. Format: Ctrl+Shift+Alt+<KeyboardEvent.key | code-ish>. */
  keys?: string[];
  /** Fire even when focus is in a text input (e.g. Escape, Ctrl+K). */
  global?: boolean;
  /** Hide from palette (e.g. arrow navigation). */
  hidden?: boolean;
  /** Extra search words for the palette. */
  keywords?: string;
  /** Return false to disable (greyed / not run). */
  enabled?: () => boolean;
  run: () => void | Promise<void>;
}

const commands = new Map<string, Command>();
let overrides: Record<string, string[]> = {};

export function registerCommands(list: Command[]) { for (const c of list) commands.set(c.id, c); }
export function getCommand(id: string) { return commands.get(id); }
export function allCommands(): Command[] { return [...commands.values()]; }
export function runCommand(id: string) { const c = commands.get(id); if (c && (c.enabled?.() ?? true)) void c.run(); }
export function setHotkeyOverrides(o: Record<string, string[]>) { overrides = o; }
export function keysFor(c: Command): string[] { return overrides[c.id] ?? c.keys ?? []; }

/** Normalize a KeyboardEvent into 'Ctrl+Shift+K' form. */
export function comboFromEvent(e: KeyboardEvent): string {
  let k = e.key;
  if (k === ' ') k = 'Space';
  else if (k.length === 1) k = k.toUpperCase();
  // Layout-independent letters/digits (Russian keyboard!): use physical code.
  if (/^Key[A-Z]$/.test(e.code)) k = e.code.slice(3);
  else if (/^Digit\d$/.test(e.code)) k = e.code.slice(5);
  const mods = [e.ctrlKey || e.metaKey ? 'Ctrl' : '', e.shiftKey ? 'Shift' : '', e.altKey ? 'Alt' : ''].filter(Boolean);
  return [...mods, k].join('+');
}

/** Pretty label for UI: 'Ctrl+ArrowRight' → 'Ctrl →' */
export function prettyCombo(c: string): string {
  return c.replace('ArrowRight', '→').replace('ArrowLeft', '←').replace('ArrowUp', '↑').replace('ArrowDown', '↓').replace('Space', 'Пробел').replace('Escape', 'Esc').replace(/\+/g, ' ');
}

const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

/** Install the global keydown dispatcher. Returns uninstall. */
export function installHotkeys(): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing) return;
    const combo = comboFromEvent(e);
    const typing = isTyping(e.target);
    for (const c of commands.values()) {
      if (!keysFor(c).includes(combo)) continue;
      if (typing && !c.global) continue;
      if (c.enabled && !c.enabled()) continue;
      e.preventDefault();
      void c.run();
      return;
    }
  };
  window.addEventListener('keydown', onKey);
  return () => window.removeEventListener('keydown', onKey);
}
