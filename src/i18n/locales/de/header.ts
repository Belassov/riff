/** Deutsch — Namespace `header`. */
import { p } from '../../types';

export const header = {
  tabs: {
    label: 'Bereiche',
    playlists: 'Playlists',
    playlistsTip: 'Playlists (Strg 1)',
    library: 'Bibliothek',
    libraryTip: 'Bibliothek (Strg 2) · nochmal – alle Alben',
  },
  search: {
    tip: 'Titel, Alben und Befehle suchen (Strg K)',
    short: 'Suchen',
    full: 'Titel, Alben und Befehle suchen',
  },
  btn: {
    eq: 'Equalizer (Strg E)',
    layout: 'Darstellung: Stil, Design, Panels (Strg Umschalt L)',
    mini: 'Mini-Player (Strg M)',
    settings: 'Einstellungen (Strg ,)',
  },
  scan: {
    walking: 'Dateien werden gesucht',
    reading: 'Tags werden gelesen',
    covers: 'Cover',
  },
  toast: {
    ready: p({ one: 'Bibliothek bereit: {n} Titel', other: 'Bibliothek bereit: {n} Titel' }),
    grew: p({ one: 'Bibliothek aktualisiert: +{n} Titel · insgesamt {total}', other: 'Bibliothek aktualisiert: +{n} Titel · insgesamt {total}' }),
    shrank: p({ one: 'Bibliothek aktualisiert: −{n} Titel · insgesamt {total}', other: 'Bibliothek aktualisiert: −{n} Titel · insgesamt {total}' }),
    folderEmpty: 'In diesem Ordner wurde keine Musik gefunden',
    unchanged: 'Bibliothek ist aktuell – keine Änderungen',
    headphones: 'Du hörst mit Kopfhörern? Riff kann ihren Klang ausgleichen',
  },
};
