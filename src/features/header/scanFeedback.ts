/**
 * Feedback when a library scan ends (it used to finish silently).
 *   - the track count changed            → «Библиотека обновлена: +12 треков» (any scan, also the startup one)
 *   - nothing changed, the user asked    → «Библиотека в порядке — изменений нет» (F5 / «Обновить библиотеку»)
 *   - nothing changed, automatic scan    → silence (no toast on every app start)
 * After the very first scan (library was empty → has tracks) one more toast, once ever, offers headphone correction
 * when it is not set up — the single onboarding nudge; it never blocks anything.
 * The module watches `useLibrary.scan.phase` itself; commands that start a scan call `expectScanFeedback` first.
 */
import { api } from '@/api';
import { t, type Key } from '@/i18n';
import { reportFailure } from '@/lib/fail';
import { useLibrary } from '@/store/library';
import { openSettings } from '@/features/overlays/settingsNav';
import { useHeadphones } from '@/store/headphones';
import { useSettings } from '@/store/settings';
import { toast } from '@/store/ui';

type Asked = false | 'rescan' | 'folder';
let asked: Asked = false;
let before: number | null = null;
let requestId = 0;
const ACTIVE = new Set(['walking', 'reading', 'covers']);

/**
 * A user-initiated scan: its end is always announced. Call it BEFORE the request goes to the backend — the track
 * count is captured here, because a scan of a small folder can be over before the first progress event is drawn.
 * `'folder'` = a folder was just added (an unchanged library then means «no music in it», not «all is well»).
 */
export function expectScanFeedback(kind: Exclude<Asked, false> = 'rescan') {
  asked = kind;
  if (before == null) before = useLibrary.getState().tracks.size;
  return ++requestId;
}

/** The request failed before a scan could start: forget the expectation. */
export function cancelScanFeedback(id: number) {
  if (id !== requestId) return;
  asked = false;
  if (!ACTIVE.has(useLibrary.getState().scan.phase)) before = null;
}
/** A requested scan has not reported its end yet. */
export const scanFeedbackPending = (id: number) => id === requestId && asked !== false;

export async function rescanLibrary(full: boolean, acceptedToast?: Key) {
  const id = expectScanFeedback();
  try {
    await api.rescan(full);
    if (acceptedToast && scanFeedbackPending(id)) toast(t(acceptedToast));
  } catch (e) {
    cancelScanFeedback(id);
    reportFailure('settings.failureTopics.scan', e, () => rescanLibrary(full, acceptedToast), 'run');
  }
}

function scanStarted() { if (before == null) before = useLibrary.getState().tracks.size; }

function scanFinished() {
  const now = useLibrary.getState().tracks.size;
  const delta = before == null ? 0 : now - before;
  const wasAsked = asked, first = before === 0 && now > 0;
  asked = false; before = null;
  if (first) { toast(t('header.toast.ready', { n: now })); void suggestHeadphones(); return; }
  if (delta > 0) toast(t('header.toast.grew', { n: delta, total: now }));
  else if (delta < 0) toast(t('header.toast.shrank', { n: -delta, total: now }));
  else if (wasAsked === 'folder') toast(t('header.toast.folderEmpty'));
  else if (wasAsked) toast(t('header.toast.unchanged'));
}

// Phase changes are watched on the store itself, not in a component effect: React batches a burst of progress
// events into one render, so a scan that starts and ends within a frame was never seen as «active» by the header
// (first run with a tiny folder: «Папка добавлена — сканирую» and then silence). The store listener sees every
// event; `done` arrives after the new snapshot is applied (see `library:scan` in api/tauri.ts).
useLibrary.subscribe((n, p) => {
  const now = n.scan.phase, was = p.scan.phase;
  if (now === was) return;
  if (ACTIVE.has(now) && !ACTIVE.has(was)) scanStarted();
  else if (now === 'done' && (ACTIVE.has(was) || asked)) scanFinished();
});

/** Once ever, after the first scan: «Слушаете в наушниках?» → Настройки → Наушники. Skipped when correction is already on. */
async function suggestHeadphones() {
  const s = useSettings.getState();
  if (s.hpHintSeen) return;
  s.set({ hpHintSeen: true });
  const hp = useHeadphones.getState();
  if (!hp.s) await hp.load().catch(() => {});
  if (useHeadphones.getState().s?.enabled) return;
  // after the «Библиотека готова» toast has been read
  setTimeout(() => toast(t('header.toast.headphones'), { label: t('common.action.configure'), run: () => openSettings('headphones') }, 12000), 3500);
}
