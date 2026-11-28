import type { PartialMessages } from '../../types';
import type { listening as En } from '../en/listening';

export const listening: PartialMessages<typeof En> = {
  shuffle: {
    random: 'Aleatorio',
    smart: 'Inteligente',
    albums: 'Por álbumes',
    hintRandom: 'En cualquier orden.',
    hintSmart: 'Nunca suena el mismo artista dos veces seguidas; las pistas que hace tiempo que no oyes salen un poco antes.',
    hintAlbums: 'Álbumes en orden aleatorio, con sus pistas en orden.',
  },
  crossfeed: {
    off: 'No',
    light: 'Ligero',
    medium: 'Medio',
    strong: 'Fuerte',
  },
  radio: {
    sourceName: 'Radio: {title}',
    toPlaylist: 'A una lista',
  },
  queue: {
    dialogTitle: 'Cola → lista',
    defaultName: 'Cola · {date}',
    save: 'Guardar',
    newPlaylist: 'Nueva lista…',
  },
  toast: {
    radioNeedsLibrary: 'La radio solo funciona con pistas de la biblioteca',
    radioFailed: 'No se pudo crear la radio: {err}',
    radioNoSimilar: 'No se encontraron pistas similares: ¿se sigue analizando la biblioteca?',
    radioStarted: 'Radio: {artist} — {title} · {tracks}',
    queueEmpty: 'La cola está vacía',
    playlistCreated: 'Lista «{name}» creada: {tracks}',
    nothingPlaying: 'No hay nada en reproducción',
    shuffle: 'Aleatorio: {mode}',
    autoContinueOn: 'Continuar con similares: activado',
    autoContinueOff: 'Continuar con similares: desactivado',
    crossfeed: 'Crossfeed: {level}',
  },
  cmd: {
    radio: 'Radio de la pista (similares a la actual)',
    radioKw: 'radio similares mezcla emisora similar mix station',
    autoContinue: 'Continuar con similares: activar / desactivar',
    autoContinueKw: 'radio similares reproducción automática seguir sonando similar autoplay keep playing',
    shuffleMode: 'Aleatorio: {mode}',
    shuffleModeKw: 'aleatorio mezclar inteligente álbumes shuffle smart albums random',
    queueToPlaylist: 'Cola → lista',
    queueToPlaylistKw: 'cola guardar cola en una lista queue save queue to playlist',
    addCurrent: 'Añadir la pista actual a una lista…',
    addCurrentKw: 'añadir sonando ahora actual add playing now current',
    crossfeed: 'Crossfeed: {level}',
    crossfeedKw: 'auriculares crossfeed bs2b estéreo escena sonora headphones stereo soundstage',
  },
};
