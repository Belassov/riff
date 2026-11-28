/** 命名空间 smart：智能播放列表编辑器。 */
import { p, type PartialMessages } from '../../types';
import type { smart as En } from '../en/smart';

export const smart: PartialMessages<typeof En> = {
  title: { new: '智能播放列表', rules: '播放列表规则' },
  name: '名称',
  namePlaceholder: '例如：没听过的',
  templates: '模板',
  tpl: { unheard: '没听过：播放 0 次', unheardName: '没听过的', hires: 'Hi-Res', lovedYear: '今年喜欢的', recent: '最近播放：过去 30 天', recentName: '最近播放' },
  conditions: '条件',
  matchLabel: '条件的组合方式',
  matchAll: '满足所有条件',
  matchAny: '满足任一条件',
  noConditionsHint: '没有条件时，播放列表包含整个音乐库，适合用来做“随机 50 首”。',
  addCondition: '条件',
  removeCondition: '移除条件',
  fieldLabel: '字段',
  opLabel: '运算符',
  valueLabel: '值',
  order: '顺序',
  sortLabel: '排序依据',
  dirLabel: '方向',
  dir: { asc: '↑ 升序', desc: '↓ 降序' },
  reshuffle: '重新随机',
  reshuffleTitle: '新的随机顺序',
  limit: '数量限制',
  limitNone: '无',
  limitUnit: '限制单位',
  unit: { tracks: '首曲目', minutes: '分钟' },
  value: {
    text: '文本', number: '数字', from: '从', to: '到', and: '和',
    upper: '上限', daysLabel: '天数', days: '天',
  },
  preview: {
    matches: p({ other: '首曲目符合' }),
    none: '首曲目，没有符合条件的',
    incomplete: '不完整的条件将被忽略',
    more: '…… 还有 {n} 首',
  },
  create: '创建',
  toast: {
    updated: '“{name}”的规则已更新 · {count}',
    created: '已创建智能播放列表“{name}” · {count}',
    saveFailed: '无法保存：{error}',
  },
  field: {
    title: '标题', artist: '艺人', albumArtist: '专辑艺人', album: '专辑', genre: '流派', codec: '格式', path: '文件路径',
    year: '年份', duration: '时长（分钟）', playCount: '播放次数', bitDepth: '位深（位）', sampleRate: '采样率（kHz）',
    lastPlayed: '上次播放', added: '添加时间', loved: '喜欢', lossless: '无损', hires: 'Hi-Res',
  },
  op: {
    contains: '包含', notContains: '不包含', is: '等于', isNot: '不等于', startsWith: '开头是',
    gt: '大于', lt: '小于', between: '介于', inLast: '在最近', notInLast: '不在最近', true: '是', false: '否',
  },
  sort: {
    library: '与音乐库相同',
    artist: '艺人', album: '专辑', title: '标题', year: '年份', duration: '时长',
    playCount: '播放次数', lastPlayed: '上次播放', added: '添加日期', random: '随机',
  },
  cmd: {
    new: '新建智能播放列表…',
    newKw: '智能 规则 条件 自动 筛选 编辑器 smart rules conditions auto filter builder',
    editRules: '编辑智能播放列表规则…',
    editRulesKw: '智能 条件 编辑器 smart conditions builder',
    recent: '最近播放（智能播放列表）',
    recentKw: '历史 上次收听 听过 昨天 最近播放 history last listened heard yesterday recently played',
  },
};
