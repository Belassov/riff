/** Namespace `whatsnew` — structure in src/whatsnew.ts (`whatsnew.<entry.key>.date / .items.<id>.title|text`). */
export const whatsnew = {
  title: "What's new",
  hint: 'This list is always available in Settings → About.',
  ok: 'Got it',
  openItem: 'Open: {title}',
  cmd: {
    open: "What's new in Riff",
    openKw: 'update changes changelog news version release notes',
  },
  v050: {
    date: "December 10, 2026",
    items: {
      browse: { title: "Genres & Folders in Library", text: "Browse by Albums, Genres, or Folders, flip sort order, filter artists, and play filtered results." },
      tableTools: { title: "Smarter track tables", text: "Filter with is:loved, is:hires, codec: or year:, show Format/Plays/Added columns, and Shift+Click for secondary sort." },
      outputSwitch: { title: "Live audio output switch", text: "The device list refreshes when you plug in a DAC or headphones; right-click the format badge to switch device or mode." },
      palettePickers: { title: "Two-step Ctrl+K pickers", text: "Themes, EQ presets, audio devices, sorting, and sleep timer live in clean pickers inside Ctrl+K." },
      customEq: { title: "Custom EQ & album sleep", text: "Save your own EQ presets and stop playback at the end of the current album or after any custom time." },
      queueMini: { title: "Queue, mini player & imports", text: "Multi-select and filter the queue, scrub the mini strip, seek from Windows media controls, and import .m3u/.m3u8." },
    },
  },
  v042: {
    date: "November 29, 2026",
    items: {
      safeVolume: { title: "No surprise 100 % volume", text: "The bit-perfect «fix volume» button now asks first and reminds you to turn the amp down." },
      queueSafe: { title: "The queue keeps what you add", text: "Adding or removing tracks while the song changes no longer loses them or brings back played ones." },
      palette: { title: "Clearer search", text: "Ctrl+K highlights the matching letters and tells same-named albums apart (edition, year)." },
      honest: { title: "Nothing fails silently", text: "If a setting can't be saved, Riff says so and offers to try again. Old results are no longer shown as new ones." },
    },
  },
  v041: {
    date: "November 29, 2026",
    items: {
      queueRoom: { title: "Room for the queue", text: "The cover in the right panel can be large, small or hidden. The queue shows its total length and can be shuffled." },
      miniStrip: { title: "Mini player as a strip", text: "A slim 420×88 strip with cover, controls and ♥ — pick it in Appearance → Advanced." },
      fsSpectrum: { title: "Even fullscreen spectrum", text: "The F11 spectrum starts under the title and uses the same bands as the right panel." },
      cueNames: { title: "Names from CUE sheets", text: "Apostrophes in titles no longer turn into Japanese characters. Refresh the library once to fix old names." },
    },
  },
  v040: {
    date: "November 29, 2026",
    items: {
      love: { title: "♥ with one key", text: "L loves the playing track. The heart is now in the player bar and the mini player too." },
      queueKeys: { title: "Q for the queue", text: "Q adds the selected tracks to the queue, Shift+Q plays them next, Ctrl+C copies «Artist — Title»." },
      artist: { title: "Artist page", text: "Play, Shuffle, Queue and artist radio. Click the artist name in the player to get there." },
      albums: { title: "Album grid", text: "Small, medium or large covers and a sort order of your choice — in Appearance." },
      recent: { title: "Recently played", text: "A ready smart playlist of the last 30 days: «+» in the playlist list." },
      quiet: { title: "Quiet in the background", text: "Minimized or in the tray, Riff barely touches the CPU, and the sleep timer still works." },
    },
  },
  v030: {
    date: "November 29, 2026",
    items: {
      languages: { title: "Nine languages", text: "English, Русский, Українська, Deutsch, Español, Français, Português, 中文, 日本語. Riff follows your system language; change it in Settings → System." },
      liveBg: { title: "Living fullscreen background", text: "In F11 view the colours of the cover flow behind the music and react to bass and beats." },
      fsControls: { title: "More control in fullscreen", text: "Volume (also the mouse wheel and ↑ ↓), ♥ and Add to playlist without leaving the fullscreen view." },
      upNext: { title: "Up next in shuffle", text: "With shuffle on, the queue shows the next five tracks, and exactly those play." },
      pulse: { title: "Sharper waveform pulse", text: "The bars near the playhead jump with the music like the spectrum, and the beat lands on time." },
    },
  },
  v020: {
    date: 'November 28, 2026',
    items: {
      styles: { title: 'Five new themes', text: 'Swiss, Phantom, Vinyl, Midnight and Mono — each in a dark and a light variant.' },
      headphones: { title: 'Headphone correction', text: 'AutoEQ profiles for your model, DT 770 PRO built in. A/B comparison — Ctrl B. Crossfeed is there too.' },
      autoEq: { title: 'Auto-EQ per album', text: 'Riff evens out the tonal balance of each album; strength and exceptions are adjustable.' },
      radio: { title: 'Track radio', text: 'Track menu → Track radio: 50 similar tracks from your library. It can also continue a playlist by itself when it ends.' },
      smart: { title: 'Smart playlists', text: 'Built from rules: format, year, plays, ♥ — and they update themselves. Use «+» in the playlist list.' },
      stats: { title: 'Listening statistics', text: 'Top artists, albums and tracks, time listened and streaks. The link is at the bottom of the playlist list.' },
      fullscreen: { title: 'Now playing — fullscreen', text: 'Big cover, spectrum and waveform. F11 or double-click the cover.' },
      mini: { title: 'New mini player', text: 'Cover, spectrum, waveform and Up next in an always-on-top window.' },
      live: { title: 'Living appearance', text: 'The waveform pulses to the beat, the accent comes from the cover, animations are quick. All of it can be switched in Appearance.' },
      system: { title: 'Tray and global shortcuts', text: 'Close to tray, shortcuts that work in any app, taskbar buttons and progress, start with Windows — all optional.' },
      sleep: { title: 'Sleep timer', text: 'Fades out smoothly and pauses: Settings → Sound, or right-click the time.' },
      library: { title: 'Library', text: 'Loudness (ReplayGain) is measured for all tracks; there is a finder for duplicates and missing files.' },
    },
  },
};
