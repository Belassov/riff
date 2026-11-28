/**
 * Opening the settings modal on a given tab — kept apart from SettingsModal.tsx on purpose: the modal (with the
 * headphones / system tabs it pulls in) is a lazy chunk, and everything that merely *opens* it (commands, chips,
 * buttons) must not import the component. Import `openSettings` from here, never from './SettingsModal'.
 */
import { openOverlay } from '@/store/ui';
import type { SettingsTab } from './SettingsModal';

let initialTab: SettingsTab = 'sound';
/** The mounted modal's tab switch (null while it is closed). */
let showTab: ((tab: SettingsTab) => void) | null = null;
/**
 * Open the settings modal on a given tab. Already open (a palette command «Настройки: библиотека», a toast's
 * «Настроить» over the modal) → it switches to that tab.
 */
export function openSettings(tab: SettingsTab = 'sound') { initialTab = tab; showTab?.(tab); openOverlay('settings'); }
/** The tab the modal should start on (read once when it mounts). */
export const pendingSettingsTab = () => initialTab;
/** Back to the default tab (the modal calls this when it unmounts). */
export function resetSettingsTab() { initialTab = 'sound'; }
/** The modal registers its tab switch while mounted; returns the unregister function. */
export function onSettingsTab(fn: (tab: SettingsTab) => void) {
  showTab = fn;
  return () => { if (showTab === fn) showTab = null; };
}
