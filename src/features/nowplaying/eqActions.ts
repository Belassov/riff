/** EQ operations with UX (undo toast) — shared by the EQ modal, the compact EQ and commands. */
import { t } from '@/i18n';
import { useEq } from '@/store/eq';
import { toast } from '@/store/ui';

/** «Сбросить»: flat bands + 0 dB preamp. A non-flat curve can be brought back from the toast («Вернуть»). */
export function resetEq() {
  const s = useEq.getState(); const was = s.eq;
  const flat = was.preamp === 0 && was.bands.every((b) => b === 0);
  s.reset();
  if (flat) return;
  toast(t('eq.toast.reset'), { label: t('eq.toast.restore'), run: () => useEq.getState().set({ bands: [...was.bands], preamp: was.preamp, preset: was.preset }) });
}
