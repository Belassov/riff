/** Test-only: read palette blocks straight from src/styles/tokens.css (node fs — never import from app code). */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const tokensCss = readFileSync(resolve(__dirname, '../styles/tokens.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** Custom properties of the first rule with exactly this selector, without the `--` prefix; null when missing. */
export function tokenBlock(selector: string): Record<string, string> | null {
  const esc = selector.replace(/[[\]"().*]/g, (c) => `\\${c}`);
  const m = new RegExp(`${esc}\\s*\\{([^}]*)\\}`).exec(tokensCss);
  if (!m) return null;
  const out: Record<string, string> = {};
  for (const decl of m[1].split(';')) {
    const i = decl.indexOf(':');
    if (i < 0) continue;
    const k = decl.slice(0, i).trim(), v = decl.slice(i + 1).trim();
    if (k.startsWith('--')) out[k.slice(2)] = v;
  }
  return out;
}

export const paletteBlock = (style: string, mode: 'dark' | 'light') => tokenBlock(`:root[data-style="${style}"][data-mode="${mode}"]`);
