/**
 * «HP B» chip for the transport: shown only while the headphone correction is bypassed by A/B (a temporary state
 * worth a reminder; click = back to the correction). A correction that is simply on has no chip — the format badge
 * tooltip lists it. Also the display-name helper. Apart from HeadphonesTab.tsx so the always-mounted transport does
 * not import the settings tab (graph, search, PEQ math), which loads lazily with the settings modal.
 */
import { memo, useEffect } from 'react';
import { ensureHeadphonesLoaded, useHeadphones } from '@/store/headphones';
import './headphones.css';

/** Russian display name: "250 Ohm" → "250 Ом". */
export const ruName = (n: string) => n.replace(/(\d)\s*Ohm\b/gi, '$1 Ом');

export const HpChip = memo(function HpChip() {
  const bypassed = useHeadphones((x) => !!x.s?.enabled && !!x.s.profile && x.bypass);
  useEffect(ensureHeadphonesLoaded, []);
  if (!bypassed) return null;
  return (
    <button className="hp-chip mono is-b" onClick={() => useHeadphones.getState().setBypass(false)}
      title="A/B: коррекция наушников временно выключена — нажмите или Ctrl B, чтобы вернуть">
      HP B
    </button>
  );
});
