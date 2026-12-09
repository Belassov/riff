/**
 * Command registry — the single source of truth for user actions.
 * Every action (button, menu item, hotkey, Ctrl+K entry) should be a command so that
 * hotkeys, the palette and the hotkeys help screen stay in sync automatically.
 *
 * Add a command: put it in the feature's `commands.ts` and `registerCommands([...])` there;
 * import that file from src/commands/index.ts.
 */
import { getLang, inEnglish, t } from '@/i18n';

export interface Command {
  /** Stable id, 'group.action' (e.g. 'player.togglePlay'). Used for hotkey overrides. */
  id: string;
  /**
   * Label shown in Ctrl+K and the hotkeys screen: `() => t('…')` so it follows the UI language (read through
   * `commandTitle`). A plain string only for names that are data (a playlist's name …).
   */
  title: Text;
  /** Palette group/section (label: `commandGroupLabel`). */
  group: CommandGroup;
  /** Default key combos, e.g. ['Space'], ['Ctrl+K'], ['Ctrl+ArrowRight']. Format: Ctrl+Shift+Alt+<KeyboardEvent.key | code-ish>. */
  keys?: string[];
  /** Fire even when focus is in a text input (e.g. Escape, Ctrl+K). */
  global?: boolean;
  /** Hide from palette (e.g. arrow navigation). */
  hidden?: boolean;
  /** Hide from Settings → Keyboard shortcuts ("All") unless the user customized a binding (flat enum / system switches / raw arrows). */
  noHotkeys?: boolean;
  /** Flat enum command represented by a 2-step picker in Ctrl+K (still searchable on direct leaf queries and callable via runCommand). */
  paletteSub?: boolean;
  /** Extra search words for the palette (current language; the English title + keywords are searched as well). */
  keywords?: Text;
  /** Return false to disable (greyed / not run). */
  enabled?: () => boolean;
  run: () => void | Promise<void>;
}

export type CommandGroup = 'playback' | 'navigation' | 'playlist' | 'view' | 'sound' | 'library' | 'app';
/** A string, or a function returning it in the current language. */
export type Text = string | (() => string);
const text = (v: Text | undefined) => (typeof v === 'function' ? v() : v ?? '');

/** The command's title in the current UI language. */
export const commandTitle = (c: Command) => text(c.title);
/** Palette search words: current language + English (title, keywords) so «settings» finds «Настройки» everywhere. */
export function commandSearchText(c: Command): { title: string; keywords: string; group: string; english: string } {
  const title = text(c.title), keywords = text(c.keywords), group = commandGroupLabel(c.group);
  const english = getLang() === 'en' ? '' : inEnglish(() => `${text(c.title)} ${text(c.keywords)}`);
  return { title, keywords, group, english };
}
export const commandGroupLabel = (g: CommandGroup) => t(`common.cmdGroup.${g}`);

const commands = new Map<string, Command>();
let overrides: Record<string, string[]> = {};

export function registerCommands(list: Command[]) { for (const c of list) commands.set(c.id, c); }
export function getCommand(id: string) { return commands.get(id); }
export function allCommands(): Command[] { return [...commands.values()]; }
export function runCommand(id: string) { const c = commands.get(id); if (c && (c.enabled?.() ?? true)) void c.run(); }
export function setHotkeyOverrides(o: Record<string, string[]>) { overrides = o; }
/** Effective combos of a command (user override or defaults), in canonical form (see `normalizeCombo`). */
export function keysFor(c: Command): readonly string[] {
  const src = overrides[c.id] ?? c.keys;
  if (!src) return NO_KEYS;
  // Normalized once per source array (the dispatcher asks for every command on every keydown).
  let norm = normCache.get(src);
  if (!norm) normCache.set(src, norm = src.map(normalizeCombo));
  return norm;
}
const NO_KEYS: readonly string[] = [];
const normCache = new WeakMap<string[], readonly string[]>();

/** Physical punctuation keys → their US character, so Ctrl+«,» works on the Russian layout (where the key types «б»). */
const PUNCT_CODE: Record<string, string> = {
  Comma: ',', Period: '.', Slash: '/', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']',
  Backslash: '\\', Minus: '-', Equal: '=', Backquote: '`',
};
/**
 * Characters that name the same physical key in older bindings: shifted US punctuation («Shift+?» = Shift + «/»),
 * and the Cyrillic letters those keys type on the Russian layout (a combo captured before punctuation became
 * layout-independent was stored as «Ctrl+Б»).
 */
const KEY_ALIAS: Record<string, string> = {
  '?': '/', '<': ',', '>': '.', ':': ';', '"': "'", '{': '[', '}': ']', '|': '\\', '_': '-', '+': '=', '~': '`',
  'Б': ',', 'Ю': '.', 'Ж': ';', 'Э': "'", 'Х': '[', 'Ъ': ']', 'Ё': '`', // i18n-ok: keyboard-layout alias table
};

/** Canonical form of a stored / default combo: «Shift+?» → «Shift+/», «Ctrl++» → «Ctrl+=», «Ctrl+Б» → «Ctrl+,». */
export function normalizeCombo(combo: string): string {
  // The key itself may be «+» («Ctrl++»): everything after the last separator, or «+» when the combo ends with one.
  const plusKey = combo === '+' || combo.endsWith('++');
  const cut = plusKey ? combo.length - 1 : combo.lastIndexOf('+') + 1;
  const key = combo.slice(cut);
  const alias = KEY_ALIAS[key];
  return alias === undefined ? combo : combo.slice(0, cut) + alias;
}

/** Normalize a KeyboardEvent into 'Ctrl+Shift+K' form. Letters, digits and punctuation come from the physical key. */
export function comboFromEvent(e: KeyboardEvent): string {
  let k = e.key;
  if (k === ' ') k = 'Space';
  else if (k.length === 1) k = k.toUpperCase();
  // Layout-independent letters/digits/punctuation (Russian keyboard!): use physical code.
  if (/^Key[A-Z]$/.test(e.code)) k = e.code.slice(3);
  else if (/^Digit\d$/.test(e.code)) k = e.code.slice(5);
  else if (PUNCT_CODE[e.code]) k = PUNCT_CODE[e.code];
  else if (k.length === 1) k = KEY_ALIAS[k] ?? k; // numpad «+» = «=» (zoom), no code for exotic layouts
  const mods = [e.ctrlKey || e.metaKey ? 'Ctrl' : '', e.shiftKey ? 'Shift' : '', e.altKey ? 'Alt' : ''].filter(Boolean);
  return [...mods, k].join('+');
}

/** Pretty label for UI: 'Ctrl+ArrowRight' → 'Ctrl →' */
export function prettyCombo(c: string): string {
  // «Shift+/» reads better as the character it types; a trailing «+=» key keeps its sign.
  const m = /^(.*\+)?(.+)$/.exec(c.replace(/Shift\+\/$/, 'Shift+?'));
  const key = (m?.[2] ?? c).replace('ArrowRight', '→').replace('ArrowLeft', '←').replace('ArrowUp', '↑').replace('ArrowDown', '↓').replace('Space', t('common.key.space')).replace('Escape', 'Esc');
  return (m?.[1] ?? '').replace(/\+/g, ' ') + key;
}

const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

/** Controls that Space activates by themselves (buttons, tabs, switches …). */
const ACTIVATABLE = 'button,a[href],summary,[role="button"],[role="tab"],[role="switch"],[role="slider"],[role="radio"],[role="checkbox"],[role="menuitem"],[role="option"]';
/**
 * Items of an arrow-key list keep Space global: walking the playlists with ↑ ↓ already opens each one, so «activating»
 * the focused item would do nothing — play/pause is what Space is expected to do there. Opt in with `data-space-global`.
 */
const SPACE_STAYS_GLOBAL = '[data-space-global],.sb-item';
/**
 * Space belongs to the focused control when the user got there with the keyboard (`:focus-visible`): Tab to
 * «Перемешивание» → Space toggles it. A button that merely kept focus after a mouse click does not count —
 * there Space stays play/pause, as everyone expects from a player.
 */
function spaceBelongsToControl(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement) || !t.matches(ACTIVATABLE) || t.matches(SPACE_STAYS_GLOBAL)) return false;
  try { return t.matches(':focus-visible'); } catch { return true; }
}

/**
 * Browser / WebView2 accelerators that have no place in an app window: reload, find-on-page, caret browsing,
 * save / view source / print / open / history / downloads, history navigation. A key bound to an enabled Riff
 * command never gets here (F5 = rescan, Ctrl+P = palette, Ctrl+F = filter).
 * Page zoom (Ctrl + / − / 0) is deliberately not listed: in the app window WebView2's own zoom keys are off
 * (Tauri `zoomHotkeysEnabled` defaults to false) and the keys run «Масштаб интерфейса» (lib/zoom.ts); in a plain
 * browser tab they stay with the browser's zoom, which is the same feature there.
 */
const BROWSER_KEYS = new Set([
  'Ctrl+R', 'Ctrl+Shift+R', 'F5', 'Ctrl+F5', 'Shift+F5',
  'Ctrl+F', 'Ctrl+G', 'Ctrl+Shift+G', 'F3', 'Shift+F3', 'F7',
  'Ctrl+S', 'Ctrl+Shift+S', 'Ctrl+U', 'Ctrl+P', 'Ctrl+Shift+P', 'Ctrl+O', 'Ctrl+H', 'Ctrl+J', 'Ctrl+D', 'Ctrl+E',
  'Alt+ArrowLeft', 'Alt+ArrowRight', 'Alt+Home', 'BrowserBack', 'BrowserForward', 'BrowserRefresh', 'BrowserSearch', 'BrowserHome',
]);
/** Reload stays available to developers in a plain browser tab (`npm run dev`); never in the app window. */
const DEV_RELOAD = new Set(['Ctrl+R', 'Ctrl+Shift+R', 'Ctrl+F5', 'Shift+F5']);
const devBrowser = () => import.meta.env.DEV && typeof window !== 'undefined' && !('__TAURI_INTERNALS__' in window);

/** True when the browser's default action for `combo` must be suppressed. Exported for tests. */
export function isBrowserKey(combo: string, dev = devBrowser()): boolean {
  return BROWSER_KEYS.has(combo) && !(dev && DEV_RELOAD.has(combo));
}

/**
 * Install the global keydown dispatcher + the guards against browser defaults (accelerator keys, the native
 * context menu outside text fields). Returns uninstall.
 */
export function installHotkeys(): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing) return;
    const combo = comboFromEvent(e);
    const typing = isTyping(e.target);
    if (combo === 'Space' && spaceBelongsToControl(e.target)) return;
    for (const c of commands.values()) {
      if (!keysFor(c).includes(combo)) continue;
      if (typing && !c.global) continue;
      if (c.enabled && !c.enabled()) continue;
      e.preventDefault();
      void c.run();
      return;
    }
    if (isBrowserKey(combo)) e.preventDefault();
  };
  // Our own menus call preventDefault themselves; everywhere else the WebView menu (Back / Refresh / Save as / Print)
  // is suppressed. Text fields keep the native edit menu (Cut / Copy / Paste).
  // … and so does a right-click on selected text (track details, paths): the native menu is the only «Copy» for the mouse.
  const onSelection = (t: EventTarget | null) => {
    const sel = window.getSelection?.();
    return !!sel && !sel.isCollapsed && t instanceof Node && sel.containsNode(t, true) && sel.toString().trim() !== '';
  };
  const onMenu = (e: MouseEvent) => { if (!e.defaultPrevented && !isTyping(e.target) && !onSelection(e.target)) e.preventDefault(); };
  window.addEventListener('keydown', onKey);
  window.addEventListener('contextmenu', onMenu);
  return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('contextmenu', onMenu); };
}
