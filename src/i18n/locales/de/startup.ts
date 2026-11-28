/** Deutsch — Namespace `startup`. */
export const startup = {
  kicker: 'Riff wurde nicht gestartet',
  title: {
    database: 'Die Bibliothek lässt sich nicht öffnen',
    dataDir: 'Der Datenordner ist nicht verfügbar',
  },
  msg: {
    corrupt: 'Die Bibliotheksdatei ist beschädigt.',
    newerSchema: 'Die Bibliothek wurde von einer neueren Riff-Version erstellt – diese Version kann sie nicht öffnen. Aktualisiere Riff.',
    locked: 'Die Bibliotheksdatei wird von einem anderen Programm verwendet – vielleicht läuft Riff schon.',
    io: 'Kein Zugriff auf die Bibliotheksdatei.',
    failed: 'Die Bibliothek konnte nicht geöffnet werden.',
    dataDir: 'In den Datenordner von Riff kann nicht geschrieben werden.',
  },
  hint: {
    database: 'Diese Datei enthält deine Playlists, Wiedergabezähler und ♥. Deine Musikdateien sind in Ordnung – Riff ändert sie nie.',
    dataDir: 'Riff speichert Einstellungen und Bibliothek in diesem Ordner neben dem Programm. Prüfe, ob er schreibgeschützt ist und ob das Laufwerk verbunden ist.',
  },
  fact: {
    file: 'Datei',
    folder: 'Ordner',
    backup: 'Sicherung',
  },
  note: {
    retry: 'Weiterhin fehlgeschlagen: derselbe Fehler.',
    reset: 'Start mit einer neuen Bibliothek nicht möglich.',
    restore: 'Auch die Sicherung ließ sich nicht öffnen.',
  },
  busy: {
    retry: 'Wird versucht …',
    reset: 'Wird erstellt …',
    restore: 'Wird wiederhergestellt …',
  },
  act: {
    openData: 'Datenordner öffnen',
    restore: 'Aus Sicherung wiederherstellen …',
    restoreShort: 'Aus Sicherung wiederherstellen',
    reset: 'Mit neuer Bibliothek starten …',
    resetShort: 'Mit neuer Bibliothek starten',
  },
  confirm: {
    reset: 'Die aktuelle Datei bleibt daneben als {name} erhalten – du kannst sie zurückholen. Riff startet mit einer leeren Bibliothek: Du musst deine Musikordner erneut wählen, Playlists und Statistik beginnen bei null.',
    restore: 'Die Bibliothek wird auf den Stand der Sicherung zurückgesetzt – Riff hat sie vor dem letzten Datenbank-Upgrade angelegt. Seitdem geänderte Playlists und Statistiken sind darin nicht enthalten. Die aktuelle Datei bleibt daneben als {name} erhalten, die Sicherung ebenfalls.',
    restoreDated: 'Die Bibliothek wird auf den Stand der Sicherung vom {when} zurückgesetzt – Riff hat sie vor dem letzten Datenbank-Upgrade angelegt. Seitdem geänderte Playlists und Statistiken sind darin nicht enthalten. Die aktuelle Datei bleibt daneben als {name} erhalten, die Sicherung ebenfalls.',
  },
  os: {
    noAccess: 'Windows erlaubt Riff hier kein Schreiben. Das passiert, wenn das Programm in „Program Files“ oder in einem schreibgeschützten Ordner liegt – verschiebe Riff in einen eigenen Ordner oder erteile Schreibrechte.',
    notFound: 'Der Ordner wurde nicht gefunden – vielleicht ist das Laufwerk getrennt oder der Ordner umbenannt.',
    writeProtected: 'Das Laufwerk ist schreibgeschützt.',
    notReady: 'Das Laufwerk ist nicht bereit – das Gerät scheint getrennt zu sein.',
    inUse: 'Die Datei wird von einem anderen Programm verwendet. Schließe es (oder das zweite Riff) und versuche es erneut.',
    diskFull: 'Auf dem Laufwerk ist kein Speicherplatz mehr frei.',
    network: 'Der Netzwerkordner ist derzeit nicht erreichbar.',
    badPath: 'Der Ordnerpfad ist ungültig oder zu lang.',
    fileInPlace: 'Dort, wo der Ordner sein sollte, liegt eine Datei mit demselben Namen – benenne sie um oder entferne sie.',
    diskErrors: 'Das Laufwerk meldet Lesefehler – es ist möglicherweise defekt.',
    antivirus: 'Ein Virenschutz oder der Windows-Schutz blockiert den Zugriff.',
    locked: 'Die Datei ist nicht verfügbar: Sie ist geöffnet oder vom System gesperrt.',
  },
  engine: {
    down: 'Die Audio-Engine wurde angehalten',
    restart: 'Neu starten',
    restarting: 'Wird neu gestartet …',
    restarted: 'Audio-Engine neu gestartet',
    restartFailed: 'Die Audio-Engine ließ sich nicht neu starten',
    restartFailedWith: 'Die Audio-Engine ließ sich nicht neu starten: {error}',
  },
  cmd: {
    restartEngine: 'Audio-Engine neu starten',
    restartEngineKw: 'ton weg spielt nicht engine neustart sound gone not playing restart',
  },
};
