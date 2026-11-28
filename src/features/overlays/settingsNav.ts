/**
 * Opening the settings modal on a given tab — kept apart from SettingsModal.tsx on purpose: the modal (with the
 * headphones / system tabs it pulls in) is a lazy chunk, and everything that merely *opens* it (commands, chips,
 * buttons) must not import the component. Import `openSettings` from here, never from './SettingsModal'.
 */
import { openOverlay } from '@/store/ui';
import type { SettingsTab } from './SettingsModal';

let initialTab: SettingsTab = 'sound';
/** Open the settings modal on a given tab. */
export function openSettings(tab: SettingsTab = 'sound') { initialTab = tab; openOverlay('settings'); }
/** The tab the modal should start on (read once when it mounts). */
export const pendingSettingsTab = () => initialTab;
/** Back to the default tab (the modal calls this when it unmounts). */
export function resetSettingsTab() { initialTab = 'sound'; }
