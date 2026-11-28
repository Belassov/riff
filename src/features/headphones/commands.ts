/** Headphone correction commands: A/B compare (Ctrl+B), on/off, open the «Наушники» settings tab. */
import { registerCommands } from '@/commands/registry';
import { openSettings } from '@/features/overlays/settingsNav';
import { useHeadphones } from '@/store/headphones';
import { toast } from '@/store/ui';
import { ruName } from './HpChip';

async function ready() {
  const st = useHeadphones.getState();
  if (!st.s) await st.load();
  return useHeadphones.getState();
}

/** Toggle the A/B bypass (only meaningful while the correction is on). */
export async function toggleHeadphonesAb() {
  const st = await ready();
  if (!st.s?.enabled || !st.s.profile) { toast('Коррекция наушников выключена', { label: 'Настроить', run: () => openSettings('headphones') }); return; }
  const next = !st.bypass;
  st.setBypass(next);
  toast(next ? 'A/B: без коррекции' : `A/B: коррекция ${ruName(st.s.profile.name)}`);
}

export async function toggleHeadphones() {
  const st = await ready();
  if (!st.s?.profile) { openSettings('headphones'); return; }
  const on = !st.s.enabled;
  st.setEnabled(on);
  toast(on ? `Коррекция наушников: ${ruName(st.s.profile.name)}` : 'Коррекция наушников выключена');
}

registerCommands([
  { id: 'headphones.ab', title: 'Коррекция наушников: сравнить A/B', group: 'Звук', keys: ['Ctrl+B'], keywords: 'наушники headphones autoeq коррекция сравнить bypass dt 770', run: toggleHeadphonesAb },
  { id: 'headphones.toggle', title: 'Коррекция наушников вкл/выкл', group: 'Звук', keywords: 'наушники headphones autoeq коррекция dt 770 профиль', run: toggleHeadphones },
  { id: 'view.settingsHeadphones', title: 'Настройки: наушники (коррекция, crossfeed)', group: 'Звук', keywords: 'наушники headphones autoeq профиль oratory1990 dt 770 parametric кроссфид', run: () => openSettings('headphones') },
]);
