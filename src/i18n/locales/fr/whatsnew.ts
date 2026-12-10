/** Namespace `whatsnew`. */
export const whatsnew = {
  title: 'Nouveautés',
  hint: 'Cette liste reste toujours disponible dans Paramètres → À propos.',
  ok: 'Compris',
  openItem: 'Ouvrir\u00A0: {title}',
  cmd: {
    open: 'Nouveautés de Riff',
    openKw: 'mise à jour changements journal actualités version notes de version update changes changelog news release notes',
  },
  v050: {
    date: "10 décembre 2026",
    items: {
      browse: { title: "Genres et dossiers dans la bibliothèque", text: "Naviguez par Albums, Genres ou Dossiers, inversez le tri, filtrez les artistes et lancez les résultats filtrés." },
      tableTools: { title: "Liste de pistes enrichie", text: "Filtrez avec is:loved, is:hires, codec: ou year:, affichez Format/Lectures/Ajouté et faites Shift+clic pour un tri secondaire." },
      outputSwitch: { title: "Changement de sortie en direct", text: "La liste des périphériques se met à jour automatiquement ; clic droit sur le badge de format pour changer de sortie ou de mode." },
      palettePickers: { title: "Sélecteurs en deux étapes dans Ctrl+K", text: "Thèmes, préréglages EQ, sorties audio, tri et minuterie sont regroupés proprement dans Ctrl+K." },
      customEq: { title: "Préréglages EQ et fin d'album", text: "Enregistrez vos propres préréglages EQ et arrêtez la lecture à la fin de l'album ou après une durée libre." },
      queueMini: { title: "File d'attente, mini-lecteur et import", text: "Sélection multiple et filtre dans la file, curseur dans le mini bandeau, recherche depuis Windows SMTC et import .m3u/.m3u8." },
    },
  },
  v042: {
    date: "29 novembre 2026",
    items: {
      safeVolume: { title: "Plus de volume à 100\u00A0% par surprise", text: "Le bouton «\u00A0Corriger le volume\u00A0» de la sortie bit-perfect demande maintenant confirmation et te rappelle de baisser le volume de ton ampli." },
      queueSafe: { title: "La file d’attente garde tes modifications", text: "Si tu ajoutes ou retires des titres pendant un changement de morceau, les ajouts restent en file d’attente et les titres déjà lus ne reviennent pas." },
      palette: { title: "Une recherche plus claire", text: "La recherche avec Ctrl+K surligne les lettres correspondantes et distingue les albums du même nom par édition et par année." },
      honest: { title: "Riff te signale les erreurs", text: "Si un réglage ne peut pas être enregistré, Riff te prévient et te propose de réessayer. Les résultats précédents sont signalés." },
    },
  },
  v041: {
    date: "29 novembre 2026",
    items: {
      queueRoom: { title: "Plus de place pour la file d’attente", text: "La pochette du panneau droit peut être grande, petite ou masquée. La file d’attente affiche sa durée totale et peut être mélangée." },
      miniStrip: { title: "Mini lecteur en barre", text: "Une barre compacte de 420×88 avec la pochette, les commandes et ♥. Choisissez-la dans « Apparence → Avancé »." },
      fsSpectrum: { title: "Spectre uniforme en plein écran", text: "En plein écran (F11), le spectre commence sous le titre et affiche les mêmes bandes que le panneau droit." },
      cueNames: { title: "Titres issus des fichiers CUE", text: "Les apostrophes dans les titres ne se transforment plus en caractères japonais. Actualisez la bibliothèque une fois pour corriger les anciens titres." },
    },
  },
  v040: {
    date: "29 novembre 2026",
    items: {
      love: { title: "♥ avec une touche", text: "Appuie sur L pour ajouter le titre en cours aux favoris. Le cœur est aussi dans la barre du lecteur et le mini lecteur." },
      queueKeys: { title: "Q pour la file d’attente", text: "Q ajoute les titres sélectionnés à la file d’attente, Shift+Q les lit ensuite et Ctrl+C copie « Artiste — titre »." },
      artist: { title: "Page de l’artiste", text: "Écoute dans l’ordre ou en mode aléatoire, ajoute à la file d’attente ou lance la radio de l’artiste. Clique sur le nom de l’artiste dans le lecteur pour ouvrir sa page." },
      albums: { title: "Grille des albums", text: "Choisis des pochettes petites, moyennes ou grandes et l’ordre des albums dans Apparence." },
      recent: { title: "Écoutés récemment", text: "Utilise « + » dans la liste des playlists pour créer une playlist intelligente de tes écoutes des 30 derniers jours." },
      quiet: { title: "Moins gourmand en arrière-plan", text: "Réduit ou dans la zone de notification, Riff sollicite à peine le processeur et le minuteur de veille fonctionne toujours." },
    },
  },
  v030: {
    date: "29 novembre 2026",
    items: {
      languages: { title: "Neuf langues", text: "English, Русский, Українська, Deutsch, Español, Français, Português, 中文, 日本語. Riff suit la langue du système ; change-la dans Paramètres → Système." },
      liveBg: { title: "Fond vivant en plein écran", text: "En mode F11, les couleurs de la pochette ondulent avec la musique et réagissent aux basses et au rythme." },
      fsControls: { title: "Plus de contrôle en plein écran", text: "Volume (aussi à la molette et avec ↑ ↓), ♥ et « Ajouter à une playlist » sans quitter le plein écran." },
      upNext: { title: "À suivre en lecture aléatoire", text: "En lecture aléatoire, la file d’attente montre les cinq titres suivants, et ce sont eux qui passent." },
      pulse: { title: "Pulsation plus nette", text: "Les barres près de la tête de lecture sautent avec la musique comme le spectre, et le temps fort tombe juste." },
    },
  },
  v020: {
    date: '28 novembre 2026',
    items: {
      styles: { title: 'Cinq nouveaux thèmes', text: 'Swiss, Phantom, Vinyl, Midnight et Mono — chacun en variante sombre et claire.' },
      headphones: { title: 'Correction du casque', text: 'Des profils AutoEQ pour ton modèle, DT 770 PRO intégré. Comparaison A/B — Ctrl B. Le crossfeed est là aussi.' },
      autoEq: { title: 'Auto-EQ par album', text: 'Riff égalise l’équilibre tonal de chaque album\u00A0; l’intensité et les exceptions sont réglables.' },
      radio: { title: 'Radio du titre', text: 'Menu du titre → Radio du titre\u00A0: 50 titres similaires de ta bibliothèque. Elle peut aussi prolonger une playlist toute seule à sa fin.' },
      smart: { title: 'Playlists intelligentes', text: 'Créées à partir de règles\u00A0: format, année, lectures, ♥ — et elles se mettent à jour toutes seules. Utilise\u00A0«\u00A0+\u00A0» dans la liste des playlists.' },
      stats: { title: 'Statistiques d’écoute', text: 'Top des artistes, albums et titres, temps d’écoute et séries. Le lien est en bas de la liste des playlists.' },
      fullscreen: { title: 'Lecture en cours — plein écran', text: 'Grande pochette, spectre et forme d’onde. F11 ou double-clic sur la pochette.' },
      mini: { title: 'Nouveau mini lecteur', text: 'Pochette, spectre, forme d’onde et À suivre dans une fenêtre toujours au premier plan.' },
      live: { title: 'Une apparence vivante', text: 'La forme d’onde pulse en rythme, l’accent vient de la pochette, les animations sont rapides. Tout se règle dans Apparence.' },
      system: { title: 'Zone de notification et raccourcis globaux', text: 'Fermer dans la zone de notification, raccourcis valables dans toutes les applications, boutons et progression dans la barre des tâches, démarrage avec Windows — tout est facultatif.' },
      sleep: { title: 'Minuteur de veille', text: 'Baisse le son en douceur puis met en pause\u00A0: Paramètres → Son, ou clic droit sur le temps.' },
      library: { title: 'Bibliothèque', text: 'Le volume sonore (ReplayGain) est mesuré pour tous les titres\u00A0; un outil trouve les doublons et les fichiers manquants.' },
    },
  },
};
