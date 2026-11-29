/** Headphone correction commands: A/B compare (Ctrl+B), on/off, open the «Наушники» settings tab. */
import { registerCommands } from '@/commands/registry';
import { openSettings } from '@/features/overlays/settingsNav';
import { useHeadphones } from '@/store/headphones';
import { toast } from '@/store/ui';
import { t } from '@/i18n';
import { hpName } from './HpChip';

async function ready() {
  const st = useHeadphones.getState();
  if (!st.s) await st.load();
  return useHeadphones.getState();
}

/** Toggle the A/B bypass (only meaningful while the correction is on). */
export async function toggleHeadphonesAb() {
  const st = await ready();
  if (!st.s) return;
  if (!st.s.enabled || !st.s.profile) { toast(t('headphones.toast.off'), { label: t('common.action.configure'), run: () => openSettings('headphones') }); return; }
  const next = !st.bypass;
  const name = st.s.profile.name;
  st.setBypass(next, () => toast(next ? t('headphones.toast.abOff') : t('headphones.toast.abOn', { name: hpName(name) })));
}

export async function toggleHeadphones() {
  const st = await ready();
  if (!st.s?.profile) { openSettings('headphones'); return; }
  const on = !st.s.enabled;
  const name = st.s.profile.name;
  st.setEnabled(on, () => toast(on ? t('headphones.toast.on', { name: hpName(name) }) : t('headphones.toast.off')));
}

registerCommands([
  { id: 'headphones.ab', title: () => t('headphones.cmd.ab'), group: 'sound', keys: ['Ctrl+B'], keywords: () => t('headphones.cmd.abKw'), run: toggleHeadphonesAb },
  { id: 'headphones.toggle', title: () => t('headphones.cmd.toggle'), group: 'sound', keywords: () => t('headphones.cmd.toggleKw'), run: toggleHeadphones },
  { id: 'view.settingsHeadphones', title: () => t('headphones.cmd.settings'), group: 'sound', keywords: () => t('headphones.cmd.settingsKw'), run: () => openSettings('headphones') },
]);
