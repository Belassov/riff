/** Responsive breakpoints from DESIGN_BRIEF §2 (window width based). Main-area column hiding is done by the table itself. */
import { useSyncExternalStore } from 'react';
import { useSettings } from '@/store/settings';

const subscribe = (cb: () => void) => { window.addEventListener('resize', cb); return () => window.removeEventListener('resize', cb); };
const getW = () => window.innerWidth;

export function useWindowWidth() { return useSyncExternalStore(subscribe, getW); }

export function useLayout() {
  const w = useWindowWidth();
  const panels = useSettings((s) => s.panels);
  const showRight = panels.right && w >= 1100;
  return {
    width: w,
    showSidebar: panels.sidebar && w >= 760,
    showChips: w < 760,
    showRight,
    /** Transport shows a 46px cover when the right panel is hidden. */
    transportCover: !showRight,
    showBadge: w >= 900,
    showVolume: w >= 700,
    showShuffleRepeat: w >= 560,
  };
}
