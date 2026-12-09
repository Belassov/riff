/** 命名空间 sidebar。 */
import type { PartialMessages } from '../../types';
import type { sidebar as En } from '../en/sidebar';

export const sidebar: PartialMessages<typeof En> = {
  title: '播放列表',
  addTitle: '新建播放列表 (Ctrl N) 或智能播放列表',
  createMenu: '新建',
  newPlaylist: '播放列表',
  newSmart: '智能播放列表…',
  importM3u: '导入 .m3u / .m3u8…',
  listAria: '播放列表',
  empty: '音乐库中有音乐后，这里会显示播放列表。',
  stats: '统计',
  statsTitle: '收听统计',
  metaSmart: '{tracks} · 智能',
  menu: { dedupe: '移除重复项', commitSort: '保存当前排序', duplicate: '创建副本', freeze: '转为普通播放列表', snapshot: '另存为普通播放列表' },
  copyName: '{name}（副本）',
  snapshotName: '{name} · {date}',
  dropNew: '用 {tracks} 新建播放列表',
  toast: {
    importEmpty: '在音乐库中未找到列表文件中的曲目',
    importedOne: '已导入“{name}” · {tracks}',
    importedMany: '已导入 {n} 个播放列表',
    noDuplicates: '此播放列表没有重复曲目',
    deduped: '已从“{name}”移除 {n} 个重复项',
    sortCommitted: '已在“{name}”中保存排序',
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
