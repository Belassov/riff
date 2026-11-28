/** 命名空间 header。 */
import { p, type PartialMessages } from '../../types';
import type { header as En } from '../en/header';

export const header: PartialMessages<typeof En> = {
  tabs: {
    label: '分区',
    playlists: '播放列表',
    playlistsTip: '播放列表 (Ctrl 1)',
    library: '音乐库',
    libraryTip: '音乐库 (Ctrl 2) · 再按一次：所有专辑',
  },
  search: {
    tip: '搜索曲目、专辑、命令 (Ctrl K)',
    short: '搜索',
    full: '搜索曲目、专辑、命令',
  },
  btn: {
    eq: '均衡器 (Ctrl E)',
    layout: '外观：样式、主题、面板 (Ctrl Shift L)',
    mini: '迷你播放器 (Ctrl M)',
    settings: '设置 (Ctrl ,)',
  },
  scan: {
    walking: '正在查找文件',
    reading: '正在读取标签',
    covers: '封面',
  },
  toast: {
    ready: p({ other: '音乐库已就绪：{n} 首曲目' }),
    grew: p({ other: '音乐库已更新：新增 {n} 首 · 共 {total}' }),
    shrank: p({ other: '音乐库已更新：减少 {n} 首 · 共 {total}' }),
    folderEmpty: '此文件夹中没有找到音乐',
    unchanged: '音乐库已是最新，没有变化',
    headphones: '正在使用耳机听歌？Riff 可以校正耳机的音质',
  },
};
