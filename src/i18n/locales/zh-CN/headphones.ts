/** 命名空间 headphones。 */
import { p, type PartialMessages } from '../../types';
import type { headphones as En } from '../en/headphones';

export const headphones: PartialMessages<typeof En> = {
  failureTopics: { settings: '耳机设置', bypass: 'A/B 对比', profile: '耳机配置文件' },
  ohm: '欧姆',
  sec: { title: '耳机校正', kw: '耳机 频率响应 校正 headphones frequency response eq autoeq' },
  suggest: {
    text: '已预选配置文件。校正会将耳机调整到 Harman 目标曲线：抑制高频刺耳和低频轰头。',
  },
  noProfile: '尚未选择配置文件，请在下方查找你的耳机或导入文件。',
  enabled: { label: '耳机校正', kw: '开 关 启用 禁用 配置文件 on off enable disable profile autoeq', hint: '校正耳机的频率响应' },
  strength: { label: '校正强度', kw: '强度 百分比 strength percent amount' },
  bass: { label: '保留低频', kw: '低频 低音 bass low frequencies', hint: '100% 将保持耳机原有的低频' },
  crossfeed: {
    secKw: '串扰 立体声 声场 耳机 crossfeed bs2b stereo soundstage headphones',
    rowKw: '关 轻 中 强 off light medium strong',
    hint: '就像听音箱一样：每只耳朵会听到一点另一声道的声音。响度和声场中央不会改变。',
  },
  card: {
    meta: p({ other: '{source} · {n} 个滤波器 · 余量 {head}' }),
    hide: '隐藏',
    filters: '滤波器',
  },
  ab: {
    unknown: '无法确认 A/B 对比状态',
    title: '对比开启与关闭校正的效果 (Ctrl B)。按住可临时对比',
    unavailable: '开启校正后才能使用 A/B 对比',
    b: 'B：无校正',
    a: 'A：有校正',
    hint: '单击切换，按住可临时对比 · {key}',
  },
  graph: {
    aria: '频率响应：耳机、目标和校正',
    headphones: '耳机',
    target: '目标',
    correction: '校正',
    after: '校正后',
    noMeasurement: '此配置文件没有测量数据，只显示校正曲线',
  },
  search: {
    sec: '其他耳机',
    secKw: '配置文件 型号 profile autoeq model',
    rowLabel: '查找或导入配置文件',
    rowKw: '搜索 导入 文件 参量 search import file parametric eq apo oratory1990',
    placeholder: '耳机型号，例如 HD 600',
    aria: '搜索 AutoEQ 配置文件',
    import: '导入文件…',
    importTitle: 'AutoEQ 的 ParametricEQ.txt 或 Equalizer APO 配置',
    hint: 'AutoEQ 数据库：约 8,800 款型号；首次搜索时会从 GitHub 下载列表。',
    results: '找到的配置文件',
    none: '未找到',
    loading: '正在加载…',
    cached: '已保存',
  },
  toast: {
    profile: '配置文件：{name}（{source}）',
    imported: '配置文件：{name}（已导入）',
    off: '耳机校正已关闭',
    abOff: 'A/B：无校正',
    abOn: 'A/B：校正 {name}',
    on: '耳机校正：{name}',
  },
  chip: { title: 'A/B：耳机校正已暂时关闭，单击或按 Ctrl B 恢复' },
  cmd: {
    ab: '耳机校正：A/B 对比',
    abKw: '耳机 校正 对比 旁路 headphones autoeq correction compare bypass dt 770',
    toggle: '耳机校正 开 / 关',
    toggleKw: '耳机 校正 配置文件 headphones autoeq correction dt 770 profile',
    settings: '设置：耳机（校正、Crossfeed）',
    settingsKw: '耳机 配置文件 参量 headphones autoeq profile oratory1990 dt 770 parametric crossfeed',
  },
};
