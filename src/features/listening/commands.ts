/** Listening commands: radio by track, queue → playlist, add the playing track to a playlist, shuffle flavour, auto-continue, crossfeed. */
import type { CrossfeedLevel, ShuffleMode } from '@/api/types';
import { registerCommands, type Command } from '@/commands/registry';
import { CROSSFEED, SHUFFLE_MODES } from './labels';
import { usePlayer } from '@/store/player';
import { addCurrentToPlaylist, currentTrackId, playRadio, saveQueueAsPlaylist, setCrossfeed, setShuffleMode, toggleAutoContinue } from './actions';

registerCommands([
  {
    id: 'player.radio', title: 'Радио по треку (похожие на текущий)', group: 'Воспроизведение', keywords: 'radio похожие similar микс mix станция',
    enabled: () => currentTrackId() != null, run: () => { const id = currentTrackId(); if (id != null) return playRadio(id); },
  },
  { id: 'player.autoContinue', title: 'Автопродолжение похожими вкл/выкл', group: 'Воспроизведение', keywords: 'radio радио похожие autoplay автоплей продолжать', run: toggleAutoContinue },
  ...SHUFFLE_MODES.map(([mode, label]: [ShuffleMode, string]): Command => ({
    id: `player.shuffleMode.${mode}`, title: `Перемешивание: ${label.toLowerCase()}`, group: 'Воспроизведение', keywords: 'shuffle перемешать умное smart альбомами albums случайное random',
    run: () => setShuffleMode(mode),
  })),
  {
    id: 'queue.saveAsPlaylist', title: 'Очередь → плейлист', group: 'Плейлист', keywords: 'queue сохранить очередь save',
    enabled: () => usePlayer.getState().queue.length > 0, run: saveQueueAsPlaylist,
  },
  {
    id: 'playlist.addCurrent', title: 'Добавить текущий трек в плейлист…', group: 'Плейлист', keywords: 'add playing играющий сейчас',
    enabled: () => currentTrackId() != null, run: addCurrentToPlaylist,
  },
  ...CROSSFEED.map(([level, label]: [CrossfeedLevel, string]): Command => ({
    id: `headphones.crossfeed.${level}`, title: `Crossfeed: ${label.toLowerCase()}`, group: 'Звук', keywords: 'наушники headphones кроссфид bs2b стерео сцена',
    run: () => setCrossfeed(level),
  })),
]);
