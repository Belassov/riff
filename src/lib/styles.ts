/**
 * THE theme registry (no imports — safe to use from stores and tests).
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
  /** One-line mood (drawer tooltip, palette keywords). */
  readonly description: string;
}

export const STYLES = [
  { id: 'kinetic', name: 'Kinetic', swatch: ['#e3242b', '#ffd23f', '#0d0d0d'], description: 'Красно-чёрный рубленый плакат' },
  { id: 'riso', name: 'Riso', swatch: ['#93a24f', '#f0562f', '#f2c230'], description: 'Ризография: олива, оранжевый, тёплая бумага' },
  { id: 'acid', name: 'Acid', swatch: ['#f2e30c', '#29d0e3', '#090a0a'], description: 'Кислотный жёлтый и циан на чёрном' },
  { id: 'swiss', name: 'Swiss', swatch: ['#e8461e', '#2348c0', '#ece6d8'], description: 'Швейцарский зин: строгая сетка, чёрные линейки, один красный' },
  { id: 'phantom', name: 'Phantom', swatch: ['#e0101f', '#f6f1f1', '#0b0909'], description: 'Чёрный и багровый, косые заголовки, жёлтая лента' },
  { id: 'vinyl', name: 'Vinyl', swatch: ['#f0a030', '#e0552b', '#15100c'], description: 'Магазин пластинок: орех, янтарь, кремовый конверт' },
  { id: 'midnight', name: 'Midnight', swatch: ['#7c8cff', '#56c8f0', '#0c1020'], description: 'Спокойная ночь: тёмно-синий, мягкий фиолетовый, не слепит' },
  { id: 'mono', name: 'Mono', swatch: ['#6ad49a', '#9a978f', '#181818'], description: 'Почти монохром, как e-ink: ничего не отвлекает' },
] as const satisfies readonly StyleDef[];

export type StyleName = (typeof STYLES)[number]['id'];
export const isStyleName = (v: unknown): v is StyleName => STYLES.some((s) => s.id === v);
