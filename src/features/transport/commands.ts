/** Commands owned by the transport feature. */
import { api } from '@/api';
import { toggleLovedPlaying } from '@/actions';
import { registerCommands, type Command } from '@/commands/registry';
import { t } from '@/i18n';
import { usePlayer } from '@/store/player';
import { useUi } from '@/store/ui';
import { cancelSleep, SLEEP_PRESETS, startSleep, useSleep } from './sleep';
import { toggleRemaining } from './timeMode';

registerCommands([
  { id: 'player.volumeReset', title: () => t('player.cmd.volumeReset'), group: 'sound', keywords: () => t('player.cmd.volumeResetKw'), run: () => api.setVolume(1) },
  {
    id: 'player.trackDetails', title: () => t('player.cmd.trackDetails'), group: 'playback', keywords: () => t('player.cmd.trackDetailsKw'),
    enabled: () => usePlayer.getState().trackId != null,
    run: () => { const id = usePlayer.getState().trackId; if (id != null) useUi.setState({ overlay: 'details', detailsTrackId: id, menu: null }); },
  },
  ...SLEEP_PRESETS.map((m): Command => ({
    id: `player.sleep${m}`, title: () => t('player.cmd.sleep', { m: String(m) }), group: 'playback', keywords: () => t('player.cmd.sleepKw'),
    run: () => startSleep(m),
  })),
  {
    id: 'player.sleepOff', title: () => t('player.cmd.sleepOff'), group: 'playback', keywords: () => t('player.cmd.sleepOffKw'),
    enabled: () => useSleep.getState().endsAt != null, run: () => cancelSleep(),
  },
  {
    id: 'player.love', title: () => t('player.cmd.love'), group: 'playback', keys: ['L'], keywords: () => t('player.cmd.loveKw'),
    enabled: () => { const u = useUi.getState(); return !u.menu && !u.modal && !u.overlay && (usePlayer.getState().trackId ?? -1) >= 0; },
    run: toggleLovedPlaying,
  },
  { id: 'view.timeRemaining', title: () => t('player.cmd.timeRemaining'), group: 'view', keywords: () => t('player.cmd.timeRemainingKw'), run: toggleRemaining },
]);
