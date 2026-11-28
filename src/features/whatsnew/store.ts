/**
 * «Что нового» sheet state. Shown automatically once per release (settings.lastSeenVersion vs WHATS_NEW_VERSION),
 * never on a first run / empty library (that just records the version) and never in E2E test instances.
 */
import { create } from 'zustand';
import { useLibrary } from '@/store/library';
import { useSettings } from '@/store/settings';
import { closeOverlay } from '@/store/ui';
import { WHATS_NEW_VERSION } from '@/whatsnew';
import { closeNpFull } from '@/features/nowplaying-full/store';

export const useWhatsNew = create<{ open: boolean }>(() => ({ open: false }));

const markSeen = () => { const s = useSettings.getState(); if (s.lastSeenVersion !== WHATS_NEW_VERSION) s.set({ lastSeenVersion: WHATS_NEW_VERSION }); };

/** Open on demand (Настройки → О программе, palette). */
export function showWhatsNew() { closeOverlay(); closeNpFull(); useWhatsNew.setState({ open: true }); }
/** Close and remember this release as seen. */
export function dismissWhatsNew() { useWhatsNew.setState({ open: false }); markSeen(); }

let checked = false;
/** One check per app start (call after settings + library are loaded). Returns true when the sheet was opened. */
export function maybeShowWhatsNew(): boolean {
  if (checked) return false;
  const s = useSettings.getState();
  if (!s.loaded) return false; // not booted yet — try again on the next mount
  checked = true;
  if (s.lastSeenVersion === WHATS_NEW_VERSION) return false;
  if ((window as { __RIFF_TEST_MODE__?: boolean }).__RIFF_TEST_MODE__ === true) return false;
  // First run / nothing scanned yet: there is no "before" to compare with — don't greet a newcomer with a changelog.
  if (useLibrary.getState().tracks.size === 0) { markSeen(); return false; }
  useWhatsNew.setState({ open: true });
  return true;
}
