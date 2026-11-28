/** Namespace `startup` — the blocking startup error screen and the audio-engine bar. */
export const startup = {
  kicker: 'Riff n’a pas démarré',
  title: {
    database: 'Impossible d’ouvrir la bibliothèque',
    dataDir: 'Le dossier de données est indisponible',
  },
  msg: {
    corrupt: 'Le fichier de la bibliothèque est endommagé.',
    newerSchema: 'La bibliothèque a été créée par une version plus récente de Riff — cette version ne peut pas l’ouvrir. Mets Riff à jour.',
    locked: 'Le fichier de la bibliothèque est utilisé par un autre programme — peut-être qu’une autre instance de Riff est déjà ouverte.',
    io: 'Accès au fichier de la bibliothèque refusé.',
    failed: 'Impossible d’ouvrir la bibliothèque.',
    dataDir: 'Impossible d’écrire dans le dossier de données de Riff.',
  },
  hint: {
    database: 'Ce fichier contient tes playlists, compteurs de lecture et ♥. Tes fichiers de musique sont intacts — Riff ne les modifie jamais.',
    dataDir: 'Riff garde ses paramètres et sa bibliothèque dans ce dossier, à côté du programme. Vérifie qu’il n’est pas en lecture seule et que le disque est connecté.',
  },
  fact: {
    file: 'Fichier',
    folder: 'Dossier',
    backup: 'Sauvegarde',
  },
  note: {
    retry: 'Échec persistant\u00A0: la même erreur.',
    reset: 'Impossible de démarrer avec une nouvelle bibliothèque.',
    restore: 'La sauvegarde n’a pas pu être ouverte non plus.',
  },
  busy: {
    retry: 'Nouvel essai…',
    reset: 'Création…',
    restore: 'Restauration…',
  },
  act: {
    openData: 'Ouvrir le dossier de données',
    restore: 'Restaurer depuis la sauvegarde…',
    restoreShort: 'Restaurer la sauvegarde',
    reset: 'Repartir avec une nouvelle bibliothèque…',
    resetShort: 'Nouvelle bibliothèque',
  },
  confirm: {
    reset: 'Le fichier actuel reste à côté sous le nom {name} — tu pourras le récupérer. Riff démarrera avec une bibliothèque vide\u00A0: tu devras choisir de nouveau tes dossiers de musique, et les playlists et statistiques repartiront de zéro.',
    restore: 'La bibliothèque reviendra à l’état de la sauvegarde — Riff l’a faite avant la dernière mise à niveau de la base. Les playlists et statistiques modifiées depuis n’y figurent pas. Le fichier actuel reste à côté sous le nom {name}, et la sauvegarde est conservée aussi.',
    restoreDated: 'La bibliothèque reviendra à l’état de la sauvegarde du {when} — Riff l’a faite avant la dernière mise à niveau de la base. Les playlists et statistiques modifiées depuis n’y figurent pas. Le fichier actuel reste à côté sous le nom {name}, et la sauvegarde est conservée aussi.',
  },
  os: {
    noAccess: 'Windows n’autorise pas Riff à écrire ici. Cela arrive quand le programme se trouve dans\u00A0«\u00A0Program Files\u00A0» ou dans un dossier en lecture seule — déplace Riff dans ton propre dossier ou accorde l’accès en écriture.',
    notFound: 'Dossier introuvable — le disque est peut-être déconnecté ou le dossier renommé.',
    writeProtected: 'Le disque est protégé en écriture.',
    notReady: 'Le disque n’est pas prêt — le périphérique semble déconnecté.',
    inUse: 'Le fichier est utilisé par un autre programme. Ferme-le (ou la deuxième instance de Riff) et réessaie.',
    diskFull: 'Il n’y a plus d’espace sur le disque.',
    network: 'Le dossier réseau est indisponible pour le moment.',
    badPath: 'Le chemin du dossier est incorrect ou trop long.',
    fileInPlace: 'Un fichier du même nom se trouve là où devrait être le dossier — renomme-le ou supprime-le.',
    diskErrors: 'Le disque signale des erreurs de lecture — il est peut-être endommagé.',
    antivirus: 'Un antivirus ou une protection de Windows bloque l’accès.',
    locked: 'Le fichier est indisponible\u00A0: il est ouvert ou verrouillé par le système.',
  },
  engine: {
    down: 'Le moteur audio s’est arrêté',
    restart: 'Relancer',
    restarting: 'Relance…',
    restarted: 'Moteur audio relancé',
    restartFailed: 'Impossible de relancer le moteur audio',
    restartFailedWith: 'Impossible de relancer le moteur audio\u00A0: {error}',
  },
  cmd: {
    restartEngine: 'Relancer le moteur audio',
    restartEngineKw: 'son plus de son pas de lecture moteur relancer sound gone not playing engine restart',
  },
};
