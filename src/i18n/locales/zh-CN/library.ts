/** 命名空间 library。 */
import { p, type PartialMessages } from '../../types';
import type { library as En } from '../en/library';

export const library: PartialMessages<typeof En> = {
  artists: '艺人',
  allArtists: '所有艺人',
  noArtist: '无艺人',
  pickArtist: '选择艺人',
  title: '音乐库',
  allAlbums: '所有专辑',
  filterPlaceholder: '筛选专辑',
  clear: '清除',
  meta: '{albums} · {tracks}',
  metaFiltered: '{n} / {total} · {albums} · {tracks}',
  notFound: '未找到',
  notFoundText: '没有与“{text}”匹配的专辑。',
  resetFilter: '清除筛选',
  album: {
    back: '返回 (Backspace)',
    label: '专辑',
    labelYear: '专辑 · {year}',
    toQueue: '添加到队列',
    moreTitle: '更多：下一首播放、添加到播放列表、专辑自动均衡…',
    more: '更多',
    gridLabel: '“{title}”的曲目',
    disc: '碟 {n}',
  },
  empty: {
    scanning: '正在扫描音乐库',
    phaseWalking: '正在查找文件',
    phaseReading: '正在读取标签',
    phaseCovers: '封面',
    progress: '{phase} · {done}',
    progressOf: '{phase} · {done} / {total}',
    chooseTitle: '选择音乐文件夹',
    chooseText: 'Riff 会为其建立索引并监视变化。磁盘上的文件不会被修改。',
    chooseButton: '选择文件夹',
    notFound: '没有找到音乐',
    notFoundText: p({
      other: '文件夹 {list} 中没有受支持的音频文件。',
    }),
    quoted: '“{s}”',
    addFolder: '添加文件夹',
    rescan: '重新扫描',
  },
  cmd: {
    focusFilter: '专辑筛选',
    focusFilterKw: '查找 搜索 筛选 find search filter',
    back: '音乐库：返回',
    playAlbum: '播放打开的专辑',
    enqueueAlbum: '将打开的专辑添加到队列',
  },
};
