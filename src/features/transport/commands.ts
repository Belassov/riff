/** Commands owned by the transport feature. */
import { api } from '@/api';
import { registerCommands, type Command } from '@/commands/registry';
import { usePlayer } from '@/store/player';
import { useUi } from '@/store/ui';
import { cancelSleep, SLEEP_PRESETS, startSleep, useSleep } from './sleep';
import { toggleRemaining } from './timeMode';

registerCommands([
  { id: 'player.volumeReset', title: 'Громкость 100 %', group: 'Звук', keywords: 'громкость volume сброс', run: () => api.setVolume(1) },
  {
    id: 'player.trackDetails', title: 'Сведения об играющем треке', group: 'Воспроизведение', keywords: 'формат битрейт теги details info',
    enabled: () => usePlayer.getState().trackId != null,
    run: () => { const id = usePlayer.getState().trackId; if (id != null) useUi.setState({ overlay: 'details', detailsTrackId: id, menu: null }); },
  },
  ...SLEEP_PRESETS.map((m): Command => ({
    id: `player.sleep${m}`, title: `Таймер сна: ${m} мин`, group: 'Воспроизведение', keywords: 'sleep timer таймер сна уснуть пауза',
    run: () => startSleep(m),
  })),
  {
    id: 'player.sleepOff', title: 'Выключить таймер сна', group: 'Воспроизведение', keywords: 'sleep timer таймер сна',
    enabled: () => useSleep.getState().endsAt != null, run: () => cancelSleep(),
  },
  { id: 'view.timeRemaining', title: 'Время: показывать оставшееся / длительность', group: 'Вид', keywords: 'remaining осталось время', run: toggleRemaining },
]);
