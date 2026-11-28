/** 命名空间 startup：启动错误界面和音频引擎提示条。 */
import type { PartialMessages } from '../../types';
import type { startup as En } from '../en/startup';

export const startup: PartialMessages<typeof En> = {
  kicker: 'Riff 未能启动',
  title: {
    database: '无法打开音乐库',
    dataDir: '数据文件夹不可用',
  },
  msg: {
    corrupt: '音乐库文件已损坏。',
    newerSchema: '音乐库由更新版本的 Riff 创建，当前版本无法打开。请更新 Riff。',
    locked: '音乐库文件正被其他程序使用，可能已有另一个 Riff 在运行。',
    io: '无权访问音乐库文件。',
    failed: '无法打开音乐库。',
    dataDir: '无法写入 Riff 的数据文件夹。',
  },
  hint: {
    database: '此文件保存了你的播放列表、播放次数和 ♥。你的音乐文件不受影响，Riff 从不修改它们。',
    dataDir: 'Riff 把设置和音乐库保存在程序旁边的这个文件夹中。请检查它是否为只读，以及磁盘是否已连接。',
  },
  fact: {
    file: '文件',
    folder: '文件夹',
    backup: '备份',
  },
  note: {
    retry: '仍然失败：错误相同。',
    reset: '无法使用新的音乐库启动。',
    restore: '备份同样无法打开。',
  },
  busy: {
    retry: '正在重试…',
    reset: '正在创建…',
    restore: '正在恢复…',
  },
  act: {
    openData: '打开数据文件夹',
    restore: '从备份恢复…',
    restoreShort: '从备份恢复',
    reset: '使用新的音乐库启动…',
    resetShort: '使用新的音乐库启动',
  },
  confirm: {
    reset: '当前文件会以 {name} 的名称保留在原处，你可以将其恢复。Riff 将以空的音乐库启动：你需要重新选择音乐文件夹，播放列表和统计数据将从零开始。',
    restore: '音乐库将恢复到备份时的状态，该备份由 Riff 在上次数据库升级前创建。此后更改过的播放列表和统计数据不在其中。当前文件会以 {name} 的名称保留在原处，备份也会保留。',
    restoreDated: '音乐库将恢复到 {when} 备份时的状态，该备份由 Riff 在上次数据库升级前创建。此后更改过的播放列表和统计数据不在其中。当前文件会以 {name} 的名称保留在原处，备份也会保留。',
  },
  os: {
    noAccess: 'Windows 不允许 Riff 写入此处。当程序位于“Program Files”或只读文件夹中时会出现这种情况，请把 Riff 移到你自己的文件夹，或授予写入权限。',
    notFound: '找不到该文件夹，可能是磁盘已断开连接，或文件夹已被重命名。',
    writeProtected: '磁盘处于写保护状态。',
    notReady: '磁盘未就绪，设备似乎已断开连接。',
    inUse: '文件正被其他程序使用。请关闭该程序（或第二个 Riff）后重试。',
    diskFull: '磁盘空间不足。',
    network: '网络文件夹目前不可用。',
    badPath: '文件夹路径无效或过长。',
    fileInPlace: '在应为文件夹的位置存在同名文件，请将其重命名或删除。',
    diskErrors: '磁盘报告读取错误，可能已损坏。',
    antivirus: '杀毒软件或 Windows 保护功能阻止了访问。',
    locked: '文件不可用：已被打开或被系统锁定。',
  },
  engine: {
    down: '音频引擎已停止',
    restart: '重新启动',
    restarting: '正在重新启动…',
    restarted: '音频引擎已重新启动',
    restartFailed: '无法重新启动音频引擎',
    restartFailedWith: '无法重新启动音频引擎：{error}',
  },
  cmd: {
    restartEngine: '重新启动音频引擎',
    restartEngineKw: '没有声音 不播放 引擎 重启 sound gone not playing engine restart',
  },
};
