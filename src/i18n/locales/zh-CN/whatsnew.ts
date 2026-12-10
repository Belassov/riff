/** 命名空间 whatsnew。 */
import type { PartialMessages } from '../../types';
import type { whatsnew as En } from '../en/whatsnew';

export const whatsnew: PartialMessages<typeof En> = {
  title: '新功能',
  hint: '此列表始终可在“设置 → 关于”中查看。',
  ok: '知道了',
  openItem: '打开：{title}',
  cmd: {
    open: 'Riff 的新功能',
    openKw: '更新 更改 更新日志 新闻 版本 发行说明 update changes changelog news version release notes',
  },
  v050: {
    date: "2026年12月10日",
    items: {
      browse: { title: "曲库支持流派与文件夹", text: "支持按专辑、流派和文件夹浏览，可反转排序、筛选艺人并直接播放筛选结果。" },
      tableTools: { title: "更强大的曲目列表", text: "筛选支持 is:loved、is:hires、codec: 和 year:，新增格式/播放次数/添加时间列，按住 Shift 点击列头可设次级排序。" },
      outputSwitch: { title: "音频输出实时切换", text: "插拔 DAC 或耳机时自动刷新设备列表；右键底部格式标签即可快速切换设备和共享/独占模式。" },
      palettePickers: { title: "Ctrl+K 两步选择器", text: "主题、均衡器预设、输出设备、排序与睡眠定时均已整理为 Ctrl+K 内的二级列表。" },
      customEq: { title: "自定义 EQ 预设与专辑结束停止", text: "可保存与删除自定义均衡器预设；睡眠定时新增“当前专辑结束后”和自定义时长。" },
      queueMini: { title: "队列、迷你模式与导入", text: "队列支持多选和筛选，迷你条支持拖动进度与右键菜单，支持 Windows 媒体控件拖动进度及导入 .m3u/.m3u8。" },
    },
  },
  v042: {
    date: "2026年11月29日",
    items: {
      safeVolume: { title: "音量不会突然调到 100%", text: "bit-perfect 输出的“修正音量”按钮现在会先请你确认，并提醒你调低功放音量。" },
      queueSafe: { title: "队列会保留更改", text: "切歌时增删曲目，新加入的曲目会留在队列中，已播放的曲目也不会重新出现。" },
      palette: { title: "搜索结果更清楚", text: "Ctrl+K 搜索会高亮匹配的字母，并按版本和年份区分同名专辑。" },
      honest: { title: "操作失败时会有提示", text: "设置保存失败时，Riff 会说明情况并提供重试选项。上次的结果也会明确标出。" },
    },
  },
  v041: {
    date: "2026年11月29日",
    items: {
      queueRoom: { title: "为队列腾出更多空间", text: "右侧面板的封面可以放大、缩小或隐藏。队列会显示总时长，也可以打乱顺序。" },
      miniStrip: { title: "横条式迷你播放器", text: "420×88 的紧凑横条，带有封面、播放控件和 ♥。可在“外观 → 高级”中选择。" },
      fsSpectrum: { title: "全屏频谱对齐", text: "在 F11 全屏模式下，频谱从标题下方开始显示，频段与右侧面板一致。" },
      cueNames: { title: "CUE 文件中的标题", text: "标题中的撇号不再变成日文字符。刷新一次音乐库即可修正旧标题。" },
    },
  },
  v040: {
    date: "2026年11月29日",
    items: {
      love: { title: "一键添加到“喜欢”", text: "按 L 将正在播放的曲目添加到“喜欢”。播放控制栏和迷你播放器也有 ♥ 按钮了。" },
      queueKeys: { title: "按 Q 加入队列", text: "按 Q 将所选曲目添加到队列，按 Shift+Q 让它们接下来播放，按 Ctrl+C 复制“艺人 — 标题”。" },
      artist: { title: "艺人页面", text: "支持播放、随机播放、添加到队列和艺人电台。点击播放器中的艺人姓名即可打开。" },
      albums: { title: "专辑网格", text: "在“外观”中选择小、中或大封面，并设置专辑排序方式。" },
      recent: { title: "最近播放", text: "点击播放列表栏的“+”，即可创建包含过去 30 天播放过的曲目的智能播放列表。" },
      quiet: { title: "降低后台占用", text: "最小化或收进托盘时，Riff 几乎不占用 CPU，睡眠定时器照常工作。" },
    },
  },
  v030: {
    date: "2026年11月29日",
    items: {
      languages: { title: "九种语言", text: "English、Русский、Українська、Deutsch、Español、Français、Português、中文、日本語。Riff 跟随系统语言，可在 设置 → 系统 中更改。" },
      liveBg: { title: "全屏动态背景", text: "在 F11 全屏模式下，封面的颜色随音乐流动，并对低音和节拍作出反应。" },
      fsControls: { title: "全屏下更多控制", text: "无需退出全屏即可调节音量（也可用鼠标滚轮和 ↑ ↓）、加 ♥ 和添加到播放列表。" },
      upNext: { title: "随机播放时的接下来播放", text: "开启随机播放后，队列会显示接下来的五首歌曲，播放的正是它们。" },
      pulse: { title: "更利落的波形跳动", text: "播放位置附近的波形条像频谱一样随音乐跳动，节拍也更准时。" },
    },
  },
  v020: {
    date: '2026 年 11 月 28 日',
    items: {
      styles: { title: '五种新主题', text: 'Swiss、Phantom、Vinyl、Midnight 和 Mono，每种都有深色和浅色两个版本。' },
      headphones: { title: '耳机校正', text: '提供适用于你的耳机型号的 AutoEQ 配置文件，并内置 DT 770 PRO。A/B 对比：Ctrl B。同时还有 Crossfeed。' },
      autoEq: { title: '按专辑自动均衡', text: 'Riff 会平衡每张专辑的音色；强度和例外情况均可调整。' },
      radio: { title: '曲目电台', text: '曲目菜单 → 曲目电台：从你的音乐库中挑选 50 首相似曲目。播放列表播完后，它也可以自动接着播放。' },
      smart: { title: '智能播放列表', text: '按规则生成：格式、年份、播放次数、♥，并且会自动更新。点击播放列表栏中的“+”即可创建。' },
      stats: { title: '收听统计', text: '热门艺人、专辑和曲目，收听时长和连续天数。入口在播放列表栏底部。' },
      fullscreen: { title: '“正在播放”全屏', text: '大封面、频谱和波形。按 F11 或双击封面。' },
      mini: { title: '全新的迷你播放器', text: '在置顶窗口中显示封面、频谱、波形和“接下来播放”。' },
      live: { title: '灵动的外观', text: '波形随节拍脉动，强调色取自封面，动画迅捷。这些都可以在“外观”中开关。' },
      system: { title: '托盘和全局快捷键', text: '关闭时最小化到托盘、在任何应用中都可用的快捷键、任务栏按钮和进度、开机启动，均为可选项。' },
      sleep: { title: '睡眠定时器', text: '平滑渐弱后暂停：设置 → 声音，或右键单击时间。' },
      library: { title: '音乐库', text: '所有曲目的响度 (ReplayGain) 都会被测量；还提供了查找重复项和丢失文件的工具。' },
    },
  },
};
