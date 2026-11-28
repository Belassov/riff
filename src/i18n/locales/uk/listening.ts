import type { PartialMessages } from '../../types';
import type { listening as En } from '../en/listening';

export const listening: PartialMessages<typeof En> = {
  shuffle: {
    random: 'Випадково',
    smart: 'Розумно',
    albums: 'За альбомами',
    hintRandom: 'У довільному порядку.',
    hintSmart: 'Той самий виконавець не грає двічі поспіль; треки, яких ви давно не чули, трапляються трохи раніше.',
    hintAlbums: 'Альбоми у випадковому порядку, треки в них — по порядку.',
  },
  crossfeed: {
    off: 'Вимк.',
    light: 'Легкий',
    medium: 'Середній',
    strong: 'Сильний',
  },
  radio: {
    sourceName: 'Радіо: {title}',
    toPlaylist: 'У плейлист',
  },
  queue: {
    dialogTitle: 'Черга → плейлист',
    defaultName: 'Черга · {date}',
    save: 'Зберегти',
    newPlaylist: 'Новий плейлист…',
  },
  toast: {
    radioNeedsLibrary: 'Радіо працює лише з треками бібліотеки',
    radioFailed: 'Не вдалося створити радіо: {err}',
    radioNoSimilar: 'Схожих треків не знайдено — можливо, бібліотеку ще аналізують?',
    radioStarted: 'Радіо: {artist} — {title} · {tracks}',
    queueEmpty: 'Черга порожня',
    playlistCreated: 'Плейлист «{name}» створено: {tracks}',
    nothingPlaying: 'Нічого не грає',
    shuffle: 'Перемішування: {mode}',
    autoContinueOn: 'Продовжувати схожими: увімкнено',
    autoContinueOff: 'Продовжувати схожими: вимкнено',
    crossfeed: 'Crossfeed: {level}',
  },
  cmd: {
    radio: 'Радіо за треком (схоже на поточний)',
    radioKw: 'радіо схожі мікс станція radio similar mix station',
    autoContinue: 'Продовжувати схожими увімк./вимк.',
    autoContinueKw: 'радіо схожі автовідтворення radio similar autoplay keep playing',
    shuffleMode: 'Перемішування: {mode}',
    shuffleModeKw: 'перемішування розумне альбоми випадково shuffle smart albums random',
    queueToPlaylist: 'Черга → плейлист',
    queueToPlaylistKw: 'черга зберегти чергу в плейлист queue save queue to playlist',
    addCurrent: 'Додати поточний трек до плейлиста…',
    addCurrentKw: 'додати зараз грає поточний add playing now current',
    crossfeed: 'Crossfeed: {level}',
    crossfeedKw: 'навушники crossfeed bs2b стерео сцена headphones stereo soundstage',
  },
};
