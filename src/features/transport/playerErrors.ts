/**
 * Playback errors reach the user (they used to end in riff.log only). The engine reports a failure in
 * `PlayerState.lastError` (+ `lastErrorKind / lastErrorTrackId / lastErrorPath`); this module turns it into:
 *
 *   - file errors (missing / unsupported / damaged / network): a toast — «Файл не найден: <track>» with
 *     «Показать в Проводнике» (a missing file: «Потерянные файлы» instead) — and a mark on the track's rows (`usePlayFail`, see playlist/rows.tsx). Several
 *     tracks failing in a row (an unplugged drive) are coalesced into one summary toast;
 *   - output-device errors (busy / lost / refuses the format): a persistent, non-modal bar on the transport
 *     (PlayerErrorBar.tsx) with «Повторить» / «Общий режим» / «Настройки звука». It goes away by itself as soon
 *     as sound is back. A lost device is retried by the engine first, so that bar waits a few seconds.
 *
 * Installed once at module load (imported by the transport). Wording is chosen here by `lastErrorKind`;
 * `lastError` itself is the fallback text.
 */
import { create } from 'zustand';
import { api } from '@/api';
import type { PlayerErrorKind, PlayerState, TrackId } from '@/api/types';
import { openSettings } from '@/features/overlays/settingsNav';
import { openMissingFiles } from '@/features/duplicates/actions';
import { t, type Key } from '@/i18n';
import { artistTitle } from '@/lib/format';
import { patchAudio } from '@/store/audio';
import { getTrack } from '@/store/library';
import { usePlayer } from '@/store/player';
import { toast, useUi } from '@/store/ui';

type DeviceKind = 'deviceBusy' | 'deviceLost' | 'deviceFormat';
const DEVICE_TEXT = {
  deviceBusy: 'player.errors.deviceBusy',
  deviceLost: 'player.errors.deviceLost',
  deviceFormat: 'player.errors.deviceFormat',
} as const satisfies Record<DeviceKind, Key>;
const isDevice = (k: PlayerErrorKind): k is DeviceKind => k === 'deviceBusy' || k === 'deviceLost' || k === 'deviceFormat';

/** Older backends send only the text: recover the kind from its fixed prefix. */
export function errorKind(s: Pick<PlayerState, 'lastError' | 'lastErrorKind'>): PlayerErrorKind {
  if (s.lastErrorKind) return s.lastErrorKind;
  const m = s.lastError ?? '';
  // i18n-ok: legacy backend message prefixes (Russian), recognised only to recover the kind
  if (m.startsWith('Вывод звука недоступен')) return 'deviceFormat'; // i18n-ok: legacy backend prefix
  if (m.startsWith('Ошибка устройства вывода')) return 'deviceLost'; // i18n-ok: legacy backend prefix
  if (m.startsWith('Ошибка декодирования')) return 'decode'; // i18n-ok: legacy backend prefix
  if (m.startsWith('Не удалось открыть')) return /not found|не найден/i.test(m) ? 'fileNotFound' : 'unsupported'; // i18n-ok: legacy backend prefix
  return 'other';
}

/** Short reason shown on the failed track's rows (tooltip of the ⚠ mark). */
const ROW_REASON: Partial<Record<PlayerErrorKind, Key>> = {
  fileNotFound: 'player.errors.fileNotFound', unsupported: 'player.errors.unsupported', decode: 'player.errors.decode', network: 'player.errors.network',
};
const reasonOf = (kind: PlayerErrorKind): string | undefined => { const k = ROW_REASON[kind]; return k ? t(k) : undefined; };

/** Tracks that failed to play in this session: id → reason. Rows subscribe to their own entry only. */
export const usePlayFail = create<{ ids: Record<TrackId, string> }>(() => ({ ids: {} }));
/** The output device cannot be opened: what the transport bar says (null = no bar). */
export const useDeviceError = create<{ error: { kind: DeviceKind; text: string } | null }>(() => ({ error: null }));

const markFailed = (id: TrackId, reason: string) => usePlayFail.setState((s) => (s.ids[id] === reason ? s : { ids: { ...s.ids, [id]: reason } }));
const clearFailed = (id: TrackId) => usePlayFail.setState((s) => { if (!(id in s.ids)) return s; const ids = { ...s.ids }; delete ids[id]; return { ids }; });

export function dismissDeviceError() { clearTimeout(deviceTimer); useDeviceError.setState({ error: null }); }
/** «Повторить»: start again where playback stopped. */
export function retryPlayback() { dismissDeviceError(); void api.play(); }
/** «Общий режим»: leave exclusive mode (the usual way out of «занято другой программой») and try again. */
export async function retryInSharedMode() {
  await patchAudio({ mode: 'shared' }, () => {
    dismissDeviceError();
    toast(t('player.errors.sharedMode'), { label: t('player.errorBar.soundSettings'), run: () => openSettings('sound') });
    void api.play();
  });
}

// ---- file errors: one toast per failure, a summary for a burst ----
const BURST_MS = 4000;
let burstStart = 0, burstCount = 0, burstKind: PlayerErrorKind = 'other';
let burstTimer: ReturnType<typeof setTimeout> | undefined;
let deviceTimer: ReturnType<typeof setTimeout> | undefined;

function fileToast(kind: PlayerErrorKind, s: PlayerState) {
  const trk = s.lastErrorTrackId != null ? getTrack(s.lastErrorTrackId) : undefined;
  const name = trk ? artistTitle(trk) : s.lastErrorPath?.split(/[\\/]/).pop() ?? '';
  const what = reasonOf(kind) ?? s.lastError ?? t('player.errors.playFailed');
  const path = s.lastErrorPath ?? trk?.path;
  // A file that is gone cannot be shown in Explorer: offer the tool that lists (and cleans up) every missing file.
  const action = kind === 'fileNotFound' ? { label: t('player.errors.missingFiles'), run: openMissingFiles }
    : path && kind !== 'network' ? { label: t('player.errors.reveal'), run: () => void api.revealInExplorer(path) } : undefined;
  toast(name ? `${what}: ${name}` : what, action, undefined, true);
}

function onFileError(kind: PlayerErrorKind, s: PlayerState) {
  if (s.lastErrorTrackId != null) markFailed(s.lastErrorTrackId, reasonOf(kind) ?? t('player.errors.playFailed'));
  const now = Date.now();
  if (now - burstStart > BURST_MS) { burstStart = now; burstCount = 0; }
  burstCount++; burstKind = kind;
  if (burstCount === 1) { fileToast(kind, s); return; }
  // The first failure already has its toast; the rest of the burst gets one summary when it calms down.
  burstStart = now;
  clearTimeout(burstTimer);
  burstTimer = setTimeout(() => {
    const n = burstCount - 1; burstCount = 0;
    if (n <= 0) return;
    toast(t(burstKind === 'fileNotFound' ? 'player.errors.skippedNotFound' : 'player.errors.skippedOpen', { n }),
      burstKind === 'fileNotFound' ? { label: t('player.errors.missingFiles'), run: openMissingFiles } : undefined, undefined, true);
  }, 1500);
}

function onDeviceError(kind: DeviceKind, s: PlayerState) {
  const error = { kind, text: t(DEVICE_TEXT[kind]) };
  // Mini player / fullscreen view have no transport bar: say it with a toast there.
  const show = () => {
    const cur = usePlayer.getState();
    if (!cur.lastError || (cur.status === 'playing' && !!cur.output)) return; // recovered meanwhile
    useDeviceError.setState({ error });
    if (useUi.getState().mini || !document.querySelector('.tr')) toast(error.text, { label: t('player.errorBar.soundSettings'), run: () => openSettings('sound') }, undefined, true);
  };
  clearTimeout(deviceTimer);
  // The engine retries a lost device by itself (up to ~4 s): don't flash a bar for a hiccup.
  if (kind === 'deviceLost' && s.status !== 'stopped') deviceTimer = setTimeout(show, 4200); else show();
}

usePlayer.subscribe((s, prev) => {
  // Sound is back (or the user started something that plays): the bar and the row mark are stale.
  if (s.status === 'playing' && !s.loading && !s.lastError) {
    if (useDeviceError.getState().error && s.output) dismissDeviceError();
    if (s.trackId != null && s.trackId in usePlayFail.getState().ids) clearFailed(s.trackId);
  }
  if (!s.lastError) return;
  if (s.lastError === prev.lastError && s.lastErrorTrackId === prev.lastErrorTrackId && s.lastErrorPath === prev.lastErrorPath) return;
  const kind = errorKind(s);
  if (isDevice(kind)) onDeviceError(kind, s); else onFileError(kind, s);
});
