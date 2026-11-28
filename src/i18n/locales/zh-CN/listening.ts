/** 命名空间 listening。 */
import type { PartialMessages } from '../../types';
import type { listening as En } from '../en/listening';

export const listening: PartialMessages<typeof En> = {
  shuffle: {
    random: '随机',
    smart: '智能',
    albums: '按专辑',
    hintRandom: '任意顺序。',
    hintSmart: '同一艺人不会连续播放，很久没听的曲目会稍早出现。',
    hintAlbums: '专辑随机排序，专辑内的曲目按原顺序播放。',
  },
  crossfeed: {
    off: '关',
    light: '轻',
    medium: '中',
    strong: '强',
  },
  radio: {
    sourceName: '电台：{title}',
    toPlaylist: '存为播放列表',
  },
  queue: {
    dialogTitle: '队列 → 播放列表',
    defaultName: '队列 · {date}',
    save: '保存',
    newPlaylist: '新建播放列表…',
  },
  toast: {
    radioNeedsLibrary: '电台仅适用于音乐库中的曲目',
    radioFailed: '无法生成电台：{err}',
    radioNoSimilar: '没有找到相似的曲目。音乐库是否仍在分析中？',
    radioStarted: '电台：{artist} — {title} · {tracks}',
    queueEmpty: '队列为空',
    playlistCreated: '已创建播放列表“{name}”：{tracks}',
    nothingPlaying: '当前没有播放内容',
    shuffle: '随机播放：{mode}',
    autoContinueOn: '继续播放相似曲目：开',
    autoContinueOff: '继续播放相似曲目：关',
    crossfeed: 'Crossfeed：{level}',
  },
  cmd: {
    radio: '曲目电台（与当前曲目相似）',
    radioKw: '电台 相似 混音 radio similar mix station',
    autoContinue: '继续播放相似曲目 开 / 关',
    autoContinueKw: '电台 相似 自动播放 继续 radio similar autoplay keep playing',
    shuffleMode: '随机播放：{mode}',
    shuffleModeKw: '随机 智能 专辑 shuffle smart albums random',
    queueToPlaylist: '队列 → 播放列表',
    queueToPlaylistKw: '队列 保存 播放列表 queue save queue to playlist',
    addCurrent: '将当前曲目添加到播放列表…',
    addCurrentKw: '添加 正在播放 当前 add playing now current',
    crossfeed: 'Crossfeed：{level}',
    crossfeedKw: '耳机 串扰 立体声 声场 headphones crossfeed bs2b stereo soundstage',
  },
};
