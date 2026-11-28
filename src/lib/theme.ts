/** Applies style/mode/density to <html data-*> and syncs the native Windows title bar. */
import { api } from '@/api';
import type { Mode, StyleName } from '@/store/settings';

export const STYLES: Array<{ id: StyleName; name: string; swatch: [string, string, string] }> = [
  { id: 'kinetic', name: 'Kinetic', swatch: ['#e3242b', '#ffd23f', '#0d0d0d'] },
  { id: 'riso', name: 'Riso', swatch: ['#93a24f', '#f0562f', '#f2c230'] },
  { id: 'acid', name: 'Acid', swatch: ['#f2e30c', '#29d0e3', '#090a0a'] },
];

export function applyTheme(style: StyleName, mode: Mode, density: 'medium' | 'compact') {
  const el = document.documentElement;
  el.dataset.style = style; el.dataset.mode = mode; el.dataset.density = density;
  const cs = getComputedStyle(el);
  const v = (k: string) => cs.getPropertyValue(k).trim();
  void api.setWindowChrome({ caption: v('--s1'), text: v('--tx'), border: v('--line2'), dark: mode === 'dark' });
}
