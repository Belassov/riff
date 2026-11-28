import { t } from '@/i18n';

/**
 * THE theme registry (only imports the i18n layer — safe to use from stores and tests; `description` is localized).
 * Add a theme = one entry here + its CSS blocks in styles/tokens.css (shape block + dark + light colour blocks)
 * + font imports in main.tsx (+ optional placeholder texture in components/cover.css).
 * Drawer cards, «Стиль: …» commands, the StyleName type and the contrast test all derive from this list.
 */
export interface StyleDef {
  /** `<html data-style>` value. */
  readonly id: string;
  /** Display name (drawer card, «Стиль: <name>» command). */
  readonly name: string;
  /** Drawer card stripe: [main accent, second colour, ground]. */
  readonly swatch: readonly [string, string, string];
  /** One-line mood in the current language (drawer tooltip, palette keywords) — read it when you render. */
  readonly description: string;
}

export const STYLES = [
  { id: 'kinetic', name: 'Kinetic', swatch: ['#e3242b', '#ffd23f', '#0d0d0d'], get description() { return t('app.style.kinetic'); } },
  { id: 'riso', name: 'Riso', swatch: ['#93a24f', '#f0562f', '#f2c230'], get description() { return t('app.style.riso'); } },
  { id: 'acid', name: 'Acid', swatch: ['#f2e30c', '#29d0e3', '#090a0a'], get description() { return t('app.style.acid'); } },
  { id: 'swiss', name: 'Swiss', swatch: ['#e8461e', '#2348c0', '#ece6d8'], get description() { return t('app.style.swiss'); } },
  { id: 'phantom', name: 'Phantom', swatch: ['#e0101f', '#f6f1f1', '#0b0909'], get description() { return t('app.style.phantom'); } },
  { id: 'vinyl', name: 'Vinyl', swatch: ['#f0a030', '#e0552b', '#15100c'], get description() { return t('app.style.vinyl'); } },
  { id: 'midnight', name: 'Midnight', swatch: ['#7c8cff', '#56c8f0', '#0c1020'], get description() { return t('app.style.midnight'); } },
  { id: 'mono', name: 'Mono', swatch: ['#6ad49a', '#9a978f', '#181818'], get description() { return t('app.style.mono'); } },
] as const satisfies readonly StyleDef[];

export type StyleName = (typeof STYLES)[number]['id'];
export const isStyleName = (v: unknown): v is StyleName => STYLES.some((s) => s.id === v);
