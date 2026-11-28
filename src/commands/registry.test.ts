import { afterEach, describe, expect, it, vi } from 'vitest';
import { comboFromEvent, installHotkeys, isBrowserKey, keysFor, normalizeCombo, prettyCombo, registerCommands, setHotkeyOverrides, type Command } from './registry';

const ev = (init: KeyboardEventInit) => new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });

describe('comboFromEvent', () => {
  it('uses physical key for letters (works on Russian layout)', () => {
    expect(comboFromEvent(ev({ key: 'л', code: 'KeyK', ctrlKey: true }))).toBe('Ctrl+K');
  });
  it('space', () => { expect(comboFromEvent(ev({ key: ' ', code: 'Space' }))).toBe('Space'); });
  it('uses the physical key for punctuation (Russian layout types letters there)', () => {
    expect(comboFromEvent(ev({ key: 'б', code: 'Comma', ctrlKey: true }))).toBe('Ctrl+,');
    expect(comboFromEvent(ev({ key: 'ю', code: 'Period', ctrlKey: true }))).toBe('Ctrl+.');
    expect(comboFromEvent(ev({ key: 'х', code: 'BracketLeft' }))).toBe('[');
    expect(comboFromEvent(ev({ key: 'ё', code: 'Backquote', ctrlKey: true }))).toBe('Ctrl+`');
    expect(comboFromEvent(ev({ key: '\\', code: 'Backslash', ctrlKey: true }))).toBe('Ctrl+\\');
  });
  it('Shift+? is Shift + the slash key on any layout', () => {
    expect(comboFromEvent(ev({ key: '?', code: 'Slash', shiftKey: true }))).toBe('Shift+/');
    expect(comboFromEvent(ev({ key: ',', code: 'Slash', shiftKey: true }))).toBe('Shift+/'); // RU layout
    expect(comboFromEvent(ev({ key: '?', shiftKey: true }))).toBe('Shift+/'); // no code (synthetic / exotic)
  });
  it('zoom keys: main row and numpad land on the same combos', () => {
    expect(comboFromEvent(ev({ key: '=', code: 'Equal', ctrlKey: true }))).toBe('Ctrl+=');
    expect(comboFromEvent(ev({ key: '+', code: 'Equal', ctrlKey: true, shiftKey: true }))).toBe('Ctrl+Shift+=');
    expect(comboFromEvent(ev({ key: '+', code: 'NumpadAdd', ctrlKey: true }))).toBe('Ctrl+=');
    expect(comboFromEvent(ev({ key: '-', code: 'NumpadSubtract', ctrlKey: true }))).toBe('Ctrl+-');
    expect(comboFromEvent(ev({ key: '0', code: 'Numpad0', ctrlKey: true }))).toBe('Ctrl+0');
  });
});

describe('normalizeCombo (stored overrides stay compatible)', () => {
  it('leaves canonical combos alone', () => {
    for (const c of ['Ctrl+,', 'Ctrl+K', 'Space', 'F1', 'Ctrl+Shift+ArrowLeft', 'Ctrl+=', 'Ctrl+-']) expect(normalizeCombo(c)).toBe(c);
  });
  it('maps shifted punctuation, «+» and RU-layout captures onto the physical key', () => {
    expect(normalizeCombo('Shift+?')).toBe('Shift+/');
    expect(normalizeCombo('Ctrl++')).toBe('Ctrl+=');
    expect(normalizeCombo('+')).toBe('=');
    expect(normalizeCombo('Ctrl+Б')).toBe('Ctrl+,');
    expect(normalizeCombo('Ctrl+Shift+Ю')).toBe('Ctrl+Shift+.');
  });
  it('keysFor returns canonical combos for defaults and overrides', () => {
    const c: Command = { id: 't.norm', title: 't', group: 'view', keys: ['F1', 'Shift+?'], run: () => {} };
    expect(keysFor(c)).toEqual(['F1', 'Shift+/']);
    setHotkeyOverrides({ 't.norm': ['Ctrl+Б'] });
    expect(keysFor(c)).toEqual(['Ctrl+,']);
    setHotkeyOverrides({});
  });
});

describe('prettyCombo', () => {
  it('formats', () => {
    expect(prettyCombo('Ctrl+ArrowRight')).toBe('Ctrl →');
    expect(prettyCombo('Shift+/')).toBe('Shift ?');
    expect(prettyCombo('Ctrl+=')).toBe('Ctrl =');
    expect(prettyCombo('Ctrl+,')).toBe('Ctrl ,');
    expect(prettyCombo('Space')).toBe('Пробел');
  });
});

describe('browser accelerators', () => {
  it('blocks reload / find / caret browsing / save / print', () => {
    for (const c of ['Ctrl+R', 'Ctrl+Shift+R', 'F5', 'Ctrl+G', 'F3', 'F7', 'Ctrl+S', 'Ctrl+U', 'Ctrl+P', 'Ctrl+F', 'Alt+ArrowLeft']) expect(isBrowserKey(c, false)).toBe(true);
  });
  it('leaves editing, plain keys and zoom (ours in the app, the browser\'s in a tab) alone', () => {
    for (const c of ['Ctrl+C', 'Ctrl+V', 'Ctrl+A', 'Ctrl+Z', 'Tab', 'Enter', 'F12', 'A', 'Ctrl+=', 'Ctrl+-', 'Ctrl+0']) expect(isBrowserKey(c, false)).toBe(false);
  });
  it('a developer can still reload a plain browser tab', () => {
    expect(isBrowserKey('Ctrl+R', true)).toBe(false);
    expect(isBrowserKey('F5', true)).toBe(true); // F5 is ours (rescan) everywhere
  });
});

describe('installHotkeys', () => {
  let uninstall: (() => void) | undefined;
  afterEach(() => { uninstall?.(); uninstall = undefined; document.body.innerHTML = ''; });

  it('runs commands by physical key and prevents the default', () => {
    const run = vi.fn();
    registerCommands([{ id: 't.settings', title: 't', group: 'view', keys: ['Ctrl+,'], run }]);
    uninstall = installHotkeys();
    const e = ev({ key: 'б', code: 'Comma', ctrlKey: true });
    document.body.dispatchEvent(e);
    expect(run).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
  });

  it('Space: play/pause from the page, but a keyboard-focused button keeps it', () => {
    const run = vi.fn();
    registerCommands([{ id: 't.space', title: 't', group: 'view', keys: ['Space'], run }]);
    uninstall = installHotkeys();
    document.body.dispatchEvent(ev({ key: ' ', code: 'Space' }));
    expect(run).toHaveBeenCalledTimes(1);

    const btn = document.createElement('button');
    document.body.append(btn);
    const real = btn.matches.bind(btn);
    // jsdom has no :focus-visible heuristics — emulate «focused with the keyboard» / «focused by a click».
    let viaKeyboard = true;
    btn.matches = ((sel: string) => (sel === ':focus-visible' ? viaKeyboard : real(sel))) as typeof btn.matches;
    const onBtn = ev({ key: ' ', code: 'Space' });
    btn.dispatchEvent(onBtn);
    expect(run).toHaveBeenCalledTimes(1); // not hijacked
    expect(onBtn.defaultPrevented).toBe(false); // the button's own click still happens

    viaKeyboard = false;
    btn.dispatchEvent(ev({ key: ' ', code: 'Space' }));
    expect(run).toHaveBeenCalledTimes(2); // focus left behind by a mouse click → still play/pause
  });

  it('swallows browser accelerators nobody bound, and the native menu outside text fields', () => {
    uninstall = installHotkeys();
    const find = ev({ key: 'g', code: 'KeyG', ctrlKey: true });
    document.body.dispatchEvent(find);
    expect(find.defaultPrevented).toBe(true);
    const copy = ev({ key: 'c', code: 'KeyC', ctrlKey: true });
    document.body.dispatchEvent(copy);
    expect(copy.defaultPrevented).toBe(false);

    const div = document.createElement('div'), input = document.createElement('input');
    document.body.append(div, input);
    const m1 = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    div.dispatchEvent(m1);
    expect(m1.defaultPrevented).toBe(true);
    const m2 = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    input.dispatchEvent(m2);
    expect(m2.defaultPrevented).toBe(false);
  });
});
