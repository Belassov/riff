/** Namespace `listening`. */
import { p } from '../../types';

export const listening = {
  shuffle: {
    random: 'Aléatoire',
    smart: 'Intelligent',
    albums: 'Par album',
    hintRandom: 'Dans n’importe quel ordre.',
    hintSmart: 'Le même artiste ne passe jamais deux fois de suite\u00A0; les titres que tu n’as pas entendus depuis un moment arrivent un peu plus tôt.',
    hintAlbums: 'Albums dans un ordre aléatoire, titres de chaque album dans l’ordre.',
  },
  crossfeed: {
    off: 'Désactivé',
    light: 'Léger',
    medium: 'Moyen',
    strong: 'Fort',
  },
  radio: {
    sourceName: 'Radio\u00A0: {title}',
    toPlaylist: 'Vers une playlist',
  },
  queue: {
    dialogTitle: 'File d’attente → playlist',
    defaultName: 'File d’attente\u00A0· {date}',
    save: 'Enregistrer',
    newPlaylist: 'Nouvelle playlist…',
  },
  toast: {
    radioNeedsLibrary: 'La radio ne fonctionne qu’avec les titres de la bibliothèque',
    radioFailed: 'Impossible de créer la radio\u00A0: {err}',
    radioNoSimilar: 'Aucun titre similaire trouvé — la bibliothèque est-elle encore en cours d’analyse\u00A0?',
    radioStarted: 'Radio\u00A0: {artist} — {title}\u00A0· {tracks}',
    queueEmpty: 'La file d’attente est vide',
    playlistCreated: 'Playlist\u00A0«\u00A0{name}\u00A0» créée\u00A0: {tracks}',
    nothingPlaying: 'Aucune lecture en cours',
    shuffle: 'Lecture aléatoire\u00A0: {mode}',
    autoContinueOn: 'Poursuite avec des titres similaires\u00A0: activée',
    autoContinueOff: 'Poursuite avec des titres similaires\u00A0: désactivée',
    crossfeed: 'Crossfeed\u00A0: {level}',
  },
  cmd: {
    radio: 'Radio du titre (similaire au titre en cours)',
    radioKw: 'radio similaire mix station similar',
    autoContinue: 'Poursuite avec des titres similaires activée/désactivée',
    autoContinueKw: 'radio similaire lecture automatique continuer similar autoplay keep playing',
    shuffleMode: 'Lecture aléatoire\u00A0: {mode}',
    shuffleModeKw: 'aléatoire intelligent albums shuffle smart random',
    queueToPlaylist: 'File d’attente → playlist',
    queueToPlaylistKw: 'file attente enregistrer en playlist queue save',
    addCurrent: 'Ajouter le titre en cours à une playlist…',
    addCurrentKw: 'ajouter lecture en cours add playing now current',
    crossfeed: 'Crossfeed\u00A0: {level}',
    crossfeedKw: 'casque crossfeed bs2b stéréo scène sonore headphones stereo soundstage',
  },
};

void p;
