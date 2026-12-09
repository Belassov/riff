/** Labels (message keys), defaults and ready-made templates for the smart playlist builder (model: evaluate.ts). */
import type { Key } from '@/i18n';
import { SMART_FIELDS, SMART_OPS, type SmartCondition, type SmartField, type SmartFieldType, type SmartOp, type SmartRule, type SmartSortKey } from './evaluate';

/** Display labels are message keys (resolved with `t(FIELD_LABEL[f])` when rendered; stored rules keep the field ids). */
export const FIELD_LABEL = {
  title: 'smart.field.title', artist: 'smart.field.artist', albumArtist: 'smart.field.albumArtist', album: 'smart.field.album', genre: 'smart.field.genre',
  codec: 'smart.field.codec', path: 'smart.field.path', year: 'smart.field.year', duration: 'smart.field.duration', playCount: 'smart.field.playCount',
  bitDepth: 'smart.field.bitDepth', sampleRate: 'smart.field.sampleRate', bitrate: 'smart.field.bitrate', lastPlayed: 'smart.field.lastPlayed', added: 'smart.field.added',
  loved: 'smart.field.loved', lossless: 'smart.field.lossless', hires: 'smart.field.hires', inPlaylist: 'smart.field.inPlaylist', neverPlayed: 'smart.field.neverPlayed',
} satisfies Record<SmartField, Key>;

/** Builder order: what people filter by most first. */
export const FIELD_ORDER: SmartField[] = [
  'artist', 'albumArtist', 'album', 'title', 'genre', 'year', 'codec', 'lossless', 'hires', 'bitDepth', 'sampleRate', 'bitrate', 'duration',
  'playCount', 'neverPlayed', 'lastPlayed', 'added', 'loved', 'inPlaylist', 'path',
];

export const OP_LABEL = {
  contains: 'smart.op.contains', notContains: 'smart.op.notContains', is: 'smart.op.is', isNot: 'smart.op.isNot', startsWith: 'smart.op.startsWith',
  isEmpty: 'smart.op.isEmpty', isNotEmpty: 'smart.op.isNotEmpty',
  gt: 'smart.op.gt', gte: 'smart.op.gte', lt: 'smart.op.lt', lte: 'smart.op.lte', between: 'smart.op.between',
  inLast: 'smart.op.inLast', notInLast: 'smart.op.notInLast', true: 'smart.op.true', false: 'smart.op.false',
} satisfies Record<SmartOp, Key>;

export const SORT_LABEL = {
  artist: 'smart.sort.artist', album: 'smart.sort.album', title: 'smart.sort.title', year: 'smart.sort.year', duration: 'smart.sort.duration',
  playCount: 'smart.sort.playCount', lastPlayed: 'smart.sort.lastPlayed', added: 'smart.sort.added', random: 'smart.sort.random',
} satisfies Record<SmartSortKey, Key>;

export const typeOf = (f: SmartField): SmartFieldType => SMART_FIELDS[f];
export const opsOf = (f: SmartField): readonly SmartOp[] => SMART_OPS[typeOf(f)];

/** A fresh condition for `field`, keeping the typed value when the value type stays the same. */
export function conditionFor(field: SmartField, prev?: SmartCondition): SmartCondition {
  const type = typeOf(field);
  const same = prev && typeOf(prev.field) === type;
  const op = same && (opsOf(field) as readonly string[]).includes(prev.op) ? prev.op : opsOf(field)[0];
  if (type === 'flag') return { field, op };
  if (same) return { field, op, value: prev.value, ...(op === 'between' ? { value2: prev.value2 } : {}) };
  return type === 'text' ? { field, op, value: '' } : type === 'age' ? { field, op, value: 30 } : { field, op };
}

export interface SmartTemplate { id: string; label: Key; name: Key; rule: SmartRule }

/** Ready-made starting points shown in the builder (nothing is created automatically). */
export const TEMPLATES: SmartTemplate[] = [
  {
    id: 'unheard', label: 'smart.tpl.unheard', name: 'smart.tpl.unheardName',
    rule: { v: 1, match: 'all', conditions: [{ field: 'playCount', op: 'is', value: 0 }] },
  },
  {
    id: 'forgotten', label: 'smart.tpl.forgotten', name: 'smart.tpl.forgottenName',
    rule: { v: 1, match: 'all', conditions: [{ field: 'playCount', op: 'gte', value: 2 }, { field: 'lastPlayed', op: 'notInLast', value: 180 }], sort: { by: 'random', dir: 'asc' }, limit: { n: 100, unit: 'tracks' } },
  },
  {
    id: 'hires', label: 'smart.tpl.hires', name: 'smart.tpl.hires',
    rule: { v: 1, match: 'all', conditions: [{ field: 'hires', op: 'true' }] },
  },
  {
    id: 'loved-year', label: 'smart.tpl.lovedYear', name: 'smart.tpl.lovedYear',
    rule: { v: 1, match: 'all', conditions: [{ field: 'loved', op: 'true' }, { field: 'lastPlayed', op: 'inLast', value: 365 }], sort: { by: 'playCount', dir: 'desc' } },
  },
  {
    // «what was that song on Tuesday»: also one click from the sidebar «+» (createFromTemplate)
    id: 'recent-played', label: 'smart.tpl.recent', name: 'smart.tpl.recentName',
    rule: { v: 1, match: 'all', conditions: [{ field: 'lastPlayed', op: 'inLast', value: 30 }], sort: { by: 'lastPlayed', dir: 'desc' }, limit: { n: 200, unit: 'tracks' } },
  },
];
