/** 命名空间 sidebar。 */
import type { PartialMessages } from '../../types';
import type { sidebar as En } from '../en/sidebar';

export const sidebar: PartialMessages<typeof En> = {
  title: '播放列表',
  addTitle: '新建播放列表 (Ctrl N) 或智能播放列表',
  createMenu: '新建',
  newPlaylist: '播放列表',
  newSmart: '智能播放列表…',
  listAria: '播放列表',
  empty: '音乐库中有音乐后，这里会显示播放列表。',
  stats: '统计',
  statsTitle: '收听统计',
  metaSmart: '{tracks} · 智能',
  cmd: {
    moveUp: '在列表中上移播放列表',
    moveDown: '在列表中下移播放列表',
    rename: '重命名播放列表',
    delete: '删除播放列表',
    deleteKey: '删除播放列表（在播放列表栏中）',
    next: '下一个播放列表',
    prev: '上一个播放列表',
    toTable: '转到曲目列表',
  },
};
