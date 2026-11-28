/** Commands owned by the now-playing panel (queue tab, compact EQ). */
import { registerCommands, type Command } from '@/commands/registry';
import { EQ_PRESETS } from '@/lib/eq';
import { useEq } from '@/store/eq';
import { toast } from '@/store/ui';
import { useSettings } from '@/store/settings';
import { resetEq } from './eqActions';

/** Make sure the store mirrors the backend before mutating (first use may happen before any EQ UI mounted). */
async function withEq(fn: () => void) { const s = useEq.getState(); if (!s.loaded) await s.load(); fn(); }

registerCommands([
  {
    id: 'eq.toggle', title: 'Эквалайзер вкл/выкл', group: 'Звук', keywords: 'eq equalizer',
    run: () => withEq(() => { useEq.getState().toggle(); toast(useEq.getState().eq.enabled ? 'Эквалайзер включён' : 'Эквалайзер выключен'); }),
  },
  { id: 'eq.reset', title: 'Сбросить эквалайзер (Flat)', group: 'Звук', keywords: 'eq equalizer flat сброс', run: () => withEq(resetEq) },
  ...Object.keys(EQ_PRESETS).map((name): Command => ({
    id: `eq.preset.${name}`, title: `Пресет EQ: ${name}`, group: 'Звук', keywords: 'eq equalizer пресет',
    run: () => withEq(() => { useEq.getState().applyPreset(name); toast(`EQ: ${name}`); }),
  })),
  { id: 'view.rightQueue', title: 'Правая панель: очередь', group: 'Вид', keywords: 'queue', run: () => useSettings.getState().set({ rightTab: 'queue' }) },
  { id: 'view.rightEq', title: 'Правая панель: эквалайзер', group: 'Вид', keywords: 'eq', run: () => useSettings.getState().set({ rightTab: 'eq' }) },
]);
