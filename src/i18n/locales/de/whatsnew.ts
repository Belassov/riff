/** Deutsch — Namespace `whatsnew`. */
export const whatsnew = {
  title: 'Neuigkeiten',
  hint: 'Diese Liste findest du immer unter Einstellungen → Info.',
  ok: 'Verstanden',
  openItem: 'Öffnen: {title}',
  cmd: {
    open: 'Neuigkeiten in Riff',
    openKw: 'update änderungen changelog neuigkeiten version release notes changes news',
  },
  v050: {
    date: "10. Dezember 2026",
    items: {
      browse: { title: "Genres & Ordner in der Bibliothek", text: "Wechsle zwischen Alben, Genres und Ordnern, kehre die Sortierung um, filtere Interpreten und spiele Gefundenes ab." },
      tableTools: { title: "Stärkere Titeltabelle", text: "Filtere mit is:loved, is:hires, codec: oder year:, blende Format/Wiedergaben/Hinzugefügt ein und nutze Shift+Klick für eine zweite Sortierung." },
      outputSwitch: { title: "Live-Ausgabegerätewechsel", text: "Die Geräteliste aktualisiert sich beim Anschließen von DAC oder Kopfhörern; Rechtsklick auf das Format-Badge wechselt Gerät oder Modus." },
      palettePickers: { title: "Zweistufige Ctrl+K-Auswahl", text: "Themes, EQ-Presets, Ausgabegeräte, Sortierung und Sleep-Timer sind jetzt kompakt in Ctrl+K gruppiert." },
      customEq: { title: "Eigene EQ-Presets & Album-Sleep", text: "Speichere eigene EQ-Presets und stoppe die Wiedergabe am Ende des Albums oder nach eigener Zeit." },
      queueMini: { title: "Warteschlange, Mini-Player & Import", text: "Mehrfachauswahl und Filter in der Warteschlange, Spulen in der Mini-Leiste und im Windows-Flyout sowie .m3u/.m3u8-Import." },
    },
  },
  v042: {
    date: "29. November 2026",
    items: {
      safeVolume: { title: "Lautstärke auf 100 % nur nach Bestätigung", text: "„Lautstärke korrigieren“ für die Bit-Perfect-Ausgabe fragt jetzt nach und erinnert dich daran, den Verstärker leiser zu drehen." },
      queueSafe: { title: "Änderungen an der Warteschlange bleiben erhalten", text: "Beim Hinzufügen oder Entfernen während eines Titelwechsels bleiben hinzugefügte Titel in der Warteschlange. Abgespielte Titel tauchen nicht wieder auf." },
      palette: { title: "Übersichtlichere Suche", text: "Die Suche mit Ctrl+K hebt passende Buchstaben hervor und unterscheidet gleichnamige Alben nach Ausgabe und Jahr." },
      honest: { title: "Riff meldet Fehler", text: "Wenn sich eine Einstellung nicht speichern lässt, meldet Riff das und bietet einen weiteren Versuch an. Bisherige Ergebnisse sind als solche gekennzeichnet." },
    },
  },
  v041: {
    date: "29. November 2026",
    items: {
      queueRoom: { title: "Mehr Platz für die Warteschlange", text: "Das Cover im rechten Panel lässt sich groß oder klein anzeigen oder ausblenden. Die Warteschlange zeigt ihre Gesamtdauer an und lässt sich mischen." },
      miniStrip: { title: "Mini-Player als Leiste", text: "Eine schmale Leiste (420×88) mit Cover, Bedienelementen und ♥. Wähle sie unter „Darstellung → Erweitert“." },
      fsSpectrum: { title: "Gleichmäßiges Spektrum im Vollbild", text: "Im Vollbild (F11) beginnt das Spektrum unter dem Titel und zeigt dieselben Frequenzbänder wie das rechte Panel." },
      cueNames: { title: "Titel aus CUE-Dateien", text: "Apostrophe in Titeln werden wieder korrekt angezeigt und erscheinen nicht mehr als japanische Schriftzeichen. Aktualisiere die Bibliothek einmal, um ältere Titel zu korrigieren." },
    },
  },
  v040: {
    date: "29. November 2026",
    items: {
      love: { title: "♥ per Tastendruck", text: "Mit L fügst du den laufenden Titel zu den Favoriten hinzu. Das Herz gibt es jetzt auch in der Playerleiste und im Mini-Player." },
      queueKeys: { title: "Mit Q in die Warteschlange", text: "Q fügt die ausgewählten Titel zur Warteschlange hinzu, Shift+Q spielt sie als Nächstes ab, Ctrl+C kopiert „Interpret — Titel“." },
      artist: { title: "Interpretenseite", text: "Abspielen, Zufallswiedergabe, Warteschlange und Interpretenradio. Klicke im Player auf den Namen des Interpreten, um die Seite zu öffnen." },
      albums: { title: "Albumraster", text: "Wähle unter „Darstellung“ kleine, mittlere oder große Cover und die gewünschte Sortierung." },
      recent: { title: "Zuletzt gespielt", text: "Eine fertige smarte Playlist mit Titeln, die du in den letzten 30 Tagen gehört hast. Klicke dazu auf „+“ in der Playlist-Liste." },
      quiet: { title: "Weniger CPU-Last im Hintergrund", text: "Minimiert oder im Tray beansprucht Riff kaum CPU-Leistung. Der Schlaftimer funktioniert weiterhin." },
    },
  },
  v030: {
    date: "29. November 2026",
    items: {
      languages: { title: "Neun Sprachen", text: "English, Русский, Українська, Deutsch, Español, Français, Português, 中文, 日本語. Riff folgt der Systemsprache; ändern unter Einstellungen → System." },
      liveBg: { title: "Lebendiger Vollbild-Hintergrund", text: "Im F11-Modus fließen die Farben des Covers zur Musik und reagieren auf Bass und Beats." },
      fsControls: { title: "Mehr Steuerung im Vollbild", text: "Lautstärke (auch per Mausrad und ↑ ↓), ♥ und „Zur Playlist hinzufügen“, ohne das Vollbild zu verlassen." },
      upNext: { title: "Als Nächstes bei Zufallswiedergabe", text: "Mit Zufallswiedergabe zeigt die Warteschlange die nächsten fünf Titel – und genau die laufen." },
      pulse: { title: "Knackigerer Wellenpuls", text: "Die Balken an der Abspielposition springen wie das Spektrum mit der Musik, der Beat sitzt." },
    },
  },
  v020: {
    date: '28. November 2026',
    items: {
      styles: { title: 'Fünf neue Designs', text: 'Swiss, Phantom, Vinyl, Midnight und Mono – jeweils in einer dunklen und einer hellen Variante.' },
      headphones: { title: 'Kopfhörerkorrektur', text: 'AutoEQ-Profile für dein Modell, DT 770 PRO ist eingebaut. A/B-Vergleich mit Strg B. Crossfeed gibt es auch.' },
      autoEq: { title: 'Auto-EQ pro Album', text: 'Riff gleicht die Klangbalance jedes Albums aus; Stärke und Ausnahmen lassen sich einstellen.' },
      radio: { title: 'Titelradio', text: 'Titelmenü → Titelradio: 50 ähnliche Titel aus deiner Bibliothek. Es kann auch eine Playlist von selbst fortsetzen, wenn sie endet.' },
      smart: { title: 'Smarte Playlists', text: 'Aus Regeln erstellt: Format, Jahr, Wiedergaben, ♥ – und sie aktualisieren sich selbst. Nutze „+“ in der Playlist-Liste.' },
      stats: { title: 'Hörstatistik', text: 'Top-Interpreten, -Alben und -Titel, Hördauer und Serien. Der Link steht unten in der Playlist-Liste.' },
      fullscreen: { title: 'Wiedergabe im Vollbild', text: 'Großes Cover, Spektrum und Wellenform. F11 oder Doppelklick auf das Cover.' },
      mini: { title: 'Neuer Mini-Player', text: 'Cover, Spektrum, Wellenform und „Als Nächstes“ in einem Fenster, das immer im Vordergrund bleibt.' },
      live: { title: 'Lebendige Darstellung', text: 'Die Wellenform pulsiert im Takt, der Akzent kommt vom Cover, Animationen sind flott. Alles lässt sich unter „Darstellung“ umschalten.' },
      system: { title: 'Tray und globale Kürzel', text: 'Beim Schließen in den Tray, Kürzel, die in jeder App funktionieren, Taskleisten-Buttons und Fortschritt, Start mit Windows – alles optional.' },
      sleep: { title: 'Schlaftimer', text: 'Blendet sanft aus und pausiert: Einstellungen → Klang oder Rechtsklick auf die Zeit.' },
      library: { title: 'Bibliothek', text: 'Die Lautheit (ReplayGain) wird für alle Titel gemessen; es gibt eine Suche nach Duplikaten und fehlenden Dateien.' },
    },
  },
};
