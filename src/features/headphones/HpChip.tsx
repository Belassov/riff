/**
 * «HP B» chip for the transport: shown only while the headphone correction is bypassed by A/B (a temporary state
 * worth a reminder; click = back to the correction). A correction that is simply on has no chip — the format badge
 * tooltip lists it. Also the display-name helper. Apart from HeadphonesTab.tsx so the always-mounted transport does
 * not import the settings tab (graph, search, PEQ math), which loads lazily with the settings modal.
 */
import { memo, useEffect } from 'react';
import { t, useT } from '@/i18n';
import { ensureHeadphonesLoaded, useHeadphones } from '@/store/headphones';
import './headphones.css';

/** Display name that follows the UI language: "250 Ohm" → "250 Ом" in Russian. */
export const hpName = (n: string) => n.replace(/(\d)\s*Ohm\b/gi, (_m, d: string) => `${d} ${t('headphones.ohm')}`);
/** Old name of `hpName` (kept for importers outside this folder). */
export const ruName = hpName;

export const HpChip = memo(function HpChip() {
  const t = useT();
  const bypassed = useHeadphones((x) => !!x.s?.enabled && !!x.s.profile && x.bypass);
  useEffect(ensureHeadphonesLoaded, []);
  if (!bypassed) return null;
  return (
    <button className="hp-chip mono is-b" onClick={() => useHeadphones.getState().setBypass(false)}
      title={t('headphones.chip.title')}>
      HP B
    </button>
  );
});
