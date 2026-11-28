/** Namespace `header`. */
import { p } from '../../types';

export const header = {
  tabs: {
    label: 'Sections',
    playlists: 'Playlists',
    playlistsTip: 'Playlists (Ctrl 1)',
    library: 'Bibliothèque',
    libraryTip: 'Bibliothèque (Ctrl 2)\u00A0· encore — tous les albums',
  },
  search: {
    tip: 'Rechercher des titres, albums, commandes (Ctrl K)',
    short: 'Rechercher',
    full: 'Rechercher des titres, albums, commandes',
  },
  btn: {
    eq: 'Égaliseur (Ctrl E)',
    layout: 'Apparence\u00A0: style, thème, panneaux (Ctrl Maj L)',
    mini: 'Mini lecteur (Ctrl M)',
    settings: 'Paramètres (Ctrl ,)',
  },
  scan: {
    walking: 'Recherche des fichiers',
    reading: 'Lecture des tags',
    covers: 'Pochettes',
  },
  toast: {
    ready: p({ one: 'Bibliothèque prête\u00A0: {n} titre', many: 'Bibliothèque prête\u00A0: {n} titres', other: 'Bibliothèque prête\u00A0: {n} titres' }),
    grew: p({ one: 'Bibliothèque mise à jour\u00A0: +{n} titre\u00A0· {total} au total', many: 'Bibliothèque mise à jour\u00A0: +{n} titres\u00A0· {total} au total', other: 'Bibliothèque mise à jour\u00A0: +{n} titres\u00A0· {total} au total' }),
    shrank: p({ one: 'Bibliothèque mise à jour\u00A0: −{n} titre\u00A0· {total} au total', many: 'Bibliothèque mise à jour\u00A0: −{n} titres\u00A0· {total} au total', other: 'Bibliothèque mise à jour\u00A0: −{n} titres\u00A0· {total} au total' }),
    folderEmpty: 'Aucune musique trouvée dans ce dossier',
    unchanged: 'La bibliothèque est à jour — aucun changement',
    headphones: 'Tu écoutes au casque\u00A0? Riff peut égaliser leur son',
  },
};
