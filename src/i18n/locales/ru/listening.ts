import { p } from '../../types';
import type { listening as En } from '../en/listening';

export const listening: typeof En = {
  shuffle: {
    random: 'Случайное',
    smart: 'Умное',
    albums: 'Альбомами',
    hintRandom: 'Любой порядок.',
    hintSmart: 'Исполнитель не повторяется подряд; давно не игравшие треки — чуть раньше.',
    hintAlbums: 'Альбомы в случайном порядке, треки внутри — по порядку.',
  },
  crossfeed: {
    off: 'Выкл',
    light: 'Лёгкий',
    medium: 'Средний',
    strong: 'Сильный',
  },
  radio: {
    sourceName: 'Радио: {title}',
    toPlaylist: 'В плейлист',
  },
  queue: {
    dialogTitle: 'Очередь → плейлист',
    defaultName: 'Очередь · {date}',
    save: 'Сохранить',
    newPlaylist: 'Новый плейлист…',
  },
  toast: {
    radioNeedsLibrary: 'Радио работает по трекам библиотеки',
    radioFailed: 'Не удалось собрать радио: {err}',
    radioNoSimilar: 'Похожих треков не нашлось — библиотека ещё анализируется?',
    radioStarted: 'Радио: {artist} — {title} · {tracks}',
    queueEmpty: 'Очередь пуста',
    playlistCreated: 'Плейлист «{name}» создан: {tracks}',
    nothingPlaying: 'Сейчас ничего не играет',
    shuffle: 'Перемешивание: {mode}',
    autoContinueOn: 'Автопродолжение похожими: вкл',
    autoContinueOff: 'Автопродолжение похожими: выкл',
    crossfeed: 'Crossfeed: {level}',
  },
  cmd: {
    radio: 'Радио по треку (похожие на текущий)',
    radioKw: 'radio похожие similar микс mix станция',
    autoContinue: 'Автопродолжение похожими вкл/выкл',
    autoContinueKw: 'radio радио похожие autoplay автоплей продолжать',
    shuffleMode: 'Перемешивание: {mode}',
    shuffleModeKw: 'shuffle перемешать умное smart альбомами albums случайное random',
    queueToPlaylist: 'Очередь → плейлист',
    queueToPlaylistKw: 'queue сохранить очередь save',
    addCurrent: 'Добавить текущий трек в плейлист…',
    addCurrentKw: 'add playing играющий сейчас',
    crossfeed: 'Crossfeed: {level}',
    crossfeedKw: 'наушники headphones кроссфид bs2b стерео сцена',
  },
};

void p;
