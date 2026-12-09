/** Commands owned by the transport feature. */
import { api } from '@/api';
import { toggleLoved, toggleLovedPlaying } from '@/actions';
import { registerCommands, type Command } from '@/commands/registry';
import { t } from '@/i18n';
import { getTrack } from '@/store/library';
import { usePlayer } from '@/store/player';
import { toast, useUi } from '@/store/ui';
import { getActiveList, listFocusedStrict } from '@/features/playlist/trackList';
import { cancelSleep, SLEEP_PRESETS, startSleep, useSleep } from './sleep';
import { toggleRemaining } from './timeMode';

const noLayer = () => { const u = useUi.getState(); return !u.menu && !u.modal && !u.overlay; };

/** Local track ids selected in the focused track list (empty when focus is elsewhere). */
function focusedSelection(): number[] {
  if (!listFocusedStrict()) return [];
  return (getActiveList()?.selectedIds() ?? []).filter((id) => id >= 0 && !!getTrack(id));
}

/** Focused track-list selection when the list has focus, otherwise the playing track. */
function targetTrackId(): number | null {
  if (listFocusedStrict()) {
    const sel = getActiveList()?.selectedIds();
    if (sel?.length) return sel[0];
  }
  return usePlayer.getState().trackId;
}

async function loveContext() {
  const sel = focusedSelection();
  if (sel.length === 1) { await toggleLoved(sel[0]); return; }
  if (sel.length > 1) {
    const allLoved = sel.every((id) => getTrack(id)?.loved);
    const next = !allLoved;
    for (let i = 0; i < sel.length; i += 32) await Promise.all(sel.slice(i, i + 32).map((id) => api.setLoved(id, next)));
    toast(next ? t('overlays.menu.lovedMany', { n: sel.length }) : t('overlays.menu.unloved'));
    return;
  }
  toggleLovedPlaying();
}

registerCommands([
  { id: 'player.volumeReset', title: () => t('player.cmd.volumeReset'), group: 'sound', keywords: () => t('player.cmd.volumeResetKw'), run: () => api.setVolume(1) },
  {
    id: 'player.trackDetails', title: () => t('player.cmd.trackDetails'), group: 'playback', keys: ['Alt+Enter'], keywords: () => t('player.cmd.trackDetailsKw'),
    enabled: () => noLayer() && targetTrackId() != null,
    run: () => { const id = targetTrackId(); if (id != null) useUi.setState({ overlay: 'details', detailsTrackId: id, menu: null }); },
  },
  {
    id: 'player.revealFile', title: () => t('overlays.menu.reveal'), group: 'playback', keywords: () => t('player.cmd.revealKw'),
    enabled: () => { const id = targetTrackId(); const tk = id != null ? getTrack(id) : undefined; return !!tk && tk.id >= 0 && !!tk.path; },
    run: () => { const id = targetTrackId(); const tk = id != null ? getTrack(id) : undefined; if (tk && tk.id >= 0) void api.revealInExplorer(tk.path); },
  },
  ...SLEEP_PRESETS.map((m): Command => ({
    id: `player.sleep${m}`, title: () => t('player.cmd.sleep', { m: String(m) }), group: 'playback', noHotkeys: true, paletteSub: true, keywords: () => t('player.cmd.sleepKw'),
    run: () => startSleep(m),
  })),
  {
    id: 'player.sleepOff', title: () => t('player.cmd.sleepOff'), group: 'playback', keywords: () => t('player.cmd.sleepOffKw'),
    enabled: () => { const s = useSleep.getState(); return s.endsAt != null || s.afterAlbum; }, run: () => cancelSleep(),
  },
  {
    id: 'player.love', title: () => t('player.cmd.love'), group: 'playback', keys: ['L'], keywords: () => t('player.cmd.loveKw'),
    enabled: () => noLayer() && (focusedSelection().length > 0 || (usePlayer.getState().trackId ?? -1) >= 0),
    run: loveContext,
  },
  { id: 'view.timeRemaining', title: () => t('player.cmd.timeRemaining'), group: 'view', keywords: () => t('player.cmd.timeRemainingKw'), run: toggleRemaining },
]);
