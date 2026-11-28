/** Commands owned by the transport feature. */
import { api } from '@/api';
import { registerCommands } from '@/commands/registry';
import { usePlayer } from '@/store/player';
import { useUi } from '@/store/ui';

registerCommands([
  { id: 'player.volumeReset', title: 'Громкость 100%', group: 'Звук', keywords: 'громкость volume сброс', run: () => api.setVolume(1) },
  {
    id: 'player.trackDetails', title: 'Сведения об играющем треке', group: 'Воспроизведение', keywords: 'формат битрейт теги details info',
    enabled: () => usePlayer.getState().trackId != null,
    run: () => { const id = usePlayer.getState().trackId; if (id != null) useUi.setState({ overlay: 'details', detailsTrackId: id, menu: null }); },
  },
]);
