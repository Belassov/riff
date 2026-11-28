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
  menu: { duplicate: '创建副本', freeze: '转为普通播放列表', snapshot: '另存为普通播放列表' },
  copyName: '{name}（副本）',
  snapshotName: '{name} · {date}',
  dropNew: '用 {tracks} 新建播放列表',
  toast: {
    duplicated: '已创建副本：“{name}”',
    frozen: '“{name}”已转为普通播放列表 · {tracks}',
    unfrozen: '已恢复“{name}”的规则',
    snapshot: '已保存“{name}” · {tracks}',
    failed: '操作失败：{err}',
  },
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
