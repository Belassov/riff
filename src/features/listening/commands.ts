/** Listening commands: radio by track, queue → playlist, add the playing track to a playlist, shuffle flavour, auto-continue, crossfeed. */
import type { CrossfeedLevel, ShuffleMode } from '@/api/types';
import { registerCommands, type Command } from '@/commands/registry';
import { lower, t } from '@/i18n';
import { crossfeedLabel, shuffleModeLabel } from './labels';
import { usePlayer } from '@/store/player';
import { addCurrentToPlaylist, currentTrackId, playRadio, saveQueueAsPlaylist, setCrossfeed, setShuffleMode, toggleAutoContinue } from './actions';

const MODES: ShuffleMode[] = ['random', 'smart', 'albums'];
const LEVELS: CrossfeedLevel[] = ['off', 'light', 'medium', 'strong'];

registerCommands([
  {
    id: 'player.radio', title: () => t('listening.cmd.radio'), group: 'playback', keywords: () => t('listening.cmd.radioKw'),
    enabled: () => currentTrackId() != null, run: () => { const id = currentTrackId(); if (id != null) return playRadio(id); },
  },
  { id: 'player.autoContinue', title: () => t('listening.cmd.autoContinue'), group: 'playback', keywords: () => t('listening.cmd.autoContinueKw'), run: toggleAutoContinue },
  ...MODES.map((mode): Command => ({
    id: `player.shuffleMode.${mode}`, title: () => t('listening.cmd.shuffleMode', { mode: lower(shuffleModeLabel(mode)) }), group: 'playback', noHotkeys: true, paletteSub: true, keywords: () => t('listening.cmd.shuffleModeKw'),
    run: () => setShuffleMode(mode),
  })),
  {
    id: 'queue.saveAsPlaylist', title: () => t('listening.cmd.queueToPlaylist'), group: 'playlist', keywords: () => t('listening.cmd.queueToPlaylistKw'),
    enabled: () => usePlayer.getState().queue.length > 0, run: saveQueueAsPlaylist,
  },
  {
    id: 'playlist.addCurrent', title: () => t('listening.cmd.addCurrent'), group: 'playlist', keywords: () => t('listening.cmd.addCurrentKw'),
    enabled: () => currentTrackId() != null, run: addCurrentToPlaylist,
  },
  ...LEVELS.map((level): Command => ({
    id: `headphones.crossfeed.${level}`, title: () => t('listening.cmd.crossfeed', { level: lower(crossfeedLabel(level)) }), group: 'sound', noHotkeys: true, paletteSub: true, keywords: () => t('listening.cmd.crossfeedKw'),
    run: () => setCrossfeed(level),
  })),
]);
