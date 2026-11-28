/**
 * Feedback when a library scan ends (it used to finish silently).
 *   - the track count changed            → «Библиотека обновлена: +12 треков» (any scan, also the startup one)
 *   - nothing changed, the user asked    → «Библиотека в порядке — изменений нет» (F5 / «Обновить библиотеку»)
 *   - nothing changed, automatic scan    → silence (no toast on every app start)
 * After the very first scan (library was empty → has tracks) one more toast, once ever, offers headphone correction
 * when it is not set up — the single onboarding nudge; it never blocks anything.
 * `Header`'s ScanStatus calls `scanStarted` / `scanFinished` on phase changes; commands call `expectScanFeedback`.
 */
import { tracksWord } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { openSettings } from '@/features/overlays/settingsNav';
import { useHeadphones } from '@/store/headphones';
import { useSettings } from '@/store/settings';
import { toast } from '@/store/ui';

let asked = false;
let before: number | null = null;

/** A user-initiated rescan: its end is always announced. */
export function expectScanFeedback() { asked = true; }

export function scanStarted() { before = useLibrary.getState().tracks.size; }

export function scanFinished() {
  const now = useLibrary.getState().tracks.size;
  const delta = before == null ? 0 : now - before;
  const wasAsked = asked, first = before === 0 && now > 0;
  asked = false; before = null;
  if (first) { toast(`Библиотека готова: ${tracksWord(now)}`); void suggestHeadphones(); return; }
  if (delta > 0) toast(`Библиотека обновлена: +${tracksWord(delta)} · всего ${now.toLocaleString('ru-RU')}`);
  else if (delta < 0) toast(`Библиотека обновлена: −${tracksWord(-delta)} · всего ${now.toLocaleString('ru-RU')}`);
  else if (wasAsked) toast('Библиотека в порядке — изменений нет');
}

/** Once ever, after the first scan: «Слушаете в наушниках?» → Настройки → Наушники. Skipped when correction is already on. */
async function suggestHeadphones() {
  const s = useSettings.getState();
  if (s.hpHintSeen) return;
  s.set({ hpHintSeen: true });
  const hp = useHeadphones.getState();
  if (!hp.s) await hp.load().catch(() => {});
  if (useHeadphones.getState().s?.enabled) return;
  // after the «Библиотека готова» toast has been read
  setTimeout(() => toast('Слушаете в наушниках? Riff может выровнять их звучание', { label: 'Настроить', run: () => openSettings('headphones') }, 12000), 3500);
}
