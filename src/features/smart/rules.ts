/** Russian labels, defaults and ready-made templates for the smart playlist builder (model: evaluate.ts). */
import { SMART_FIELDS, SMART_OPS, type SmartCondition, type SmartField, type SmartFieldType, type SmartOp, type SmartRule, type SmartSortKey } from './evaluate';

export const FIELD_LABEL: Record<SmartField, string> = {
  title: 'Название', artist: 'Исполнитель', albumArtist: 'Исполнитель альбома', album: 'Альбом', genre: 'Жанр', codec: 'Формат', path: 'Путь к файлу',
  year: 'Год', duration: 'Длительность, мин', playCount: 'Прослушиваний', bitDepth: 'Разрядность, бит', sampleRate: 'Частота, кГц',
  lastPlayed: 'Последнее прослушивание', added: 'Добавлен',
  loved: 'В любимых', lossless: 'Lossless', hires: 'Hi-Res',
};

/** Builder order: what people filter by most first. */
export const FIELD_ORDER: SmartField[] = [
  'artist', 'albumArtist', 'album', 'title', 'genre', 'year', 'codec', 'lossless', 'hires', 'bitDepth', 'sampleRate', 'duration',
  'playCount', 'lastPlayed', 'added', 'loved', 'path',
];

export const OP_LABEL: Record<SmartOp, string> = {
  contains: 'содержит', notContains: 'не содержит', is: 'равно', isNot: 'не равно', startsWith: 'начинается с',
  gt: 'больше', lt: 'меньше', between: 'между', inLast: 'за последние', notInLast: 'не за последние', true: 'да', false: 'нет',
};

export const SORT_LABEL: Record<SmartSortKey, string> = {
  artist: 'Исполнитель', album: 'Альбом', title: 'Название', year: 'Год', duration: 'Длительность',
  playCount: 'Прослушивания', lastPlayed: 'Последнее прослушивание', added: 'Дата добавления', random: 'Случайно',
};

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

export interface SmartTemplate { id: string; label: string; name: string; rule: SmartRule }

/** Ready-made starting points shown in the builder (nothing is created automatically). */
export const TEMPLATES: SmartTemplate[] = [
  {
    id: 'unheard', label: 'Недослушанное: 0 прослушиваний', name: 'Недослушанное',
    rule: { v: 1, match: 'all', conditions: [{ field: 'playCount', op: 'is', value: 0 }] },
  },
  {
    id: 'hires', label: 'Hi-Res', name: 'Hi-Res',
    rule: { v: 1, match: 'all', conditions: [{ field: 'hires', op: 'true' }] },
  },
  {
    id: 'loved-year', label: 'Любимое за год', name: 'Любимое за год',
    rule: { v: 1, match: 'all', conditions: [{ field: 'loved', op: 'true' }, { field: 'lastPlayed', op: 'inLast', value: 365 }], sort: { by: 'playCount', dir: 'desc' } },
  },
];
