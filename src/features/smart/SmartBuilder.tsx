/**
 * Smart playlist builder (overlay 'smart'): name · ALL/ANY · condition rows (field / operator / value) ·
 * sort · limit · live «подходит N треков» with the first 5 matches. Creates a new smart playlist or
 * edits the rules of an existing one (`openSmartBuilder(id)`; playlist menu «Изменить правила…»).
 * The draft keeps numbers as typed text (so «44.1» can be typed); `serializeSmartRule` normalizes on save.
 * Rule model and semantics: evaluate.ts. Labels and templates: rules.ts.
 */
import { useMemo, useState } from 'react';
import { api } from '@/api';
import { openPlaylist } from '@/actions';
import { Icon } from '@/components/Icon';
import { CloseButton, OverlayFrame, Segment } from '@/features/overlays/shared';
import { formatTime, formatTotal, plural, tracksWord } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { usePlaylists } from '@/store/playlists';
import { closeOverlay, toast } from '@/store/ui';
import { openSmartBuilder, smartBuilderTarget } from './open';
import {
  conditionReady, emptyRule, evaluateSmart, parseSmartRule, serializeSmartRule, SMART_SORT_KEYS,
  type SmartCondition, type SmartField, type SmartOp, type SmartRule, type SmartSortKey,
} from './evaluate';
import { conditionFor, FIELD_LABEL, FIELD_ORDER, OP_LABEL, opsOf, SORT_LABEL, TEMPLATES, typeOf } from './rules';
import './smart.css';

// `openSmartBuilder(id)` lives in ./open (this overlay is a lazy chunk — openers must not import this file).
export { openSmartBuilder };

const newSeed = () => Math.floor(Math.random() * 0x7fffffff);
const PREVIEW = 5;

export function SmartBuilder() {
  const [editId] = useState(smartBuilderTarget);
  const existing = editId ? usePlaylists.getState().byId(editId) : undefined;
  const initial = useMemo(() => parseSmartRule(existing?.rule), [existing]);
  const [name, setName] = useState(existing?.name ?? '');
  const [rule, setRule] = useState<SmartRule>(() => (initial ? structuredClone(initial) : { ...emptyRule(), conditions: [conditionFor('artist')] }));
  const [limitN, setLimitN] = useState(initial?.limit ? String(initial.limit.n) : '');
  const [limitUnit, setLimitUnit] = useState<'tracks' | 'minutes'>(initial?.limit?.unit ?? 'tracks');
  const [busy, setBusy] = useState(false);
  const version = useLibrary((s) => s.version);
  const statsVersion = useLibrary((s) => s.statsVersion);

  /** The rule as it would be saved (limit merged in; half-typed rows are ignored by the evaluator). */
  const effective = useMemo<SmartRule>(() => {
    const n = Number(limitN.trim().replace(',', '.'));
    const { limit: _drop, ...rest } = rule;
    return Number.isFinite(n) && n > 0 ? { ...rest, limit: { n: Math.round(n), unit: limitUnit } } : rest;
  }, [rule, limitN, limitUnit]);

  const preview = useMemo(() => {
    const { allIds, tracks } = useLibrary.getState();
    const ids = evaluateSmart(effective, allIds, (id) => tracks.get(id));
    let seconds = 0; for (const id of ids) seconds += tracks.get(id)?.duration ?? 0;
    return { count: ids.length, seconds, first: ids.slice(0, PREVIEW).map((id) => tracks.get(id)!) };
  }, [effective, version, statsVersion]);

  const setCond = (i: number, c: SmartCondition) => setRule((r) => ({ ...r, conditions: r.conditions.map((x, k) => (k === i ? c : x)) }));
  const addCond = () => setRule((r) => ({ ...r, conditions: [...r.conditions, conditionFor(r.conditions[r.conditions.length - 1]?.field ?? 'artist')] }));
  const removeCond = (i: number) => setRule((r) => ({ ...r, conditions: r.conditions.filter((_, k) => k !== i) }));
  const setSort = (by: SmartSortKey | '') => setRule((r) => {
    const { sort: _s, ...rest } = r;
    if (!by) return rest;
    return { ...rest, sort: { by, dir: r.sort?.dir ?? (by === 'artist' || by === 'album' || by === 'title' ? 'asc' : 'desc') }, ...(by === 'random' && r.seed === undefined ? { seed: newSeed() } : {}) };
  });
  const applyTemplate = (id: string) => {
    const t = TEMPLATES.find((x) => x.id === id); if (!t) return;
    setRule(structuredClone(t.rule)); setLimitN('');
    if (!name.trim() || TEMPLATES.some((x) => x.name === name.trim())) setName(t.name);
  };

  const ready = effective.conditions.filter(conditionReady).length;
  const save = async () => {
    const title = name.trim(); if (!title || busy) return;
    const ruleStr = serializeSmartRule({ ...effective, conditions: effective.conditions.filter(conditionReady) });
    setBusy(true);
    try {
      if (existing) {
        await api.setPlaylistRule(existing.id, ruleStr);
        if (title !== existing.name) await api.renamePlaylist(existing.id, title);
        await usePlaylists.getState().load();
        closeOverlay(); toast(`Правила «${title}» обновлены · ${tracksWord(preview.count)}`);
      } else {
        const p = await api.createSmartPlaylist(title, ruleStr);
        await usePlaylists.getState().load();
        closeOverlay(); openPlaylist(p.id); toast(`Умный плейлист «${title}» создан · ${tracksWord(preview.count)}`);
      }
    } catch (e) { setBusy(false); toast(`Не удалось сохранить: ${String(e)}`); }
  };

  return (
    <OverlayFrame align="center" width={660} className="sm" label={existing ? 'Правила плейлиста' : 'Умный плейлист'}>
      <div className="ov-head">
        <div className="ov-title display">{existing ? 'Правила плейлиста' : 'Умный плейлист'}</div>
        <div className="ov-head-actions"><CloseButton /></div>
      </div>
      <form className="sm-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <div className="sm-body">
          <div className="sm-sec">
            <label className="label" htmlFor="sm-name">Название</label>
            <div className="field"><input id="sm-name" data-autofocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Например: Недослушанное" spellCheck={false} /></div>
          </div>

          {!existing && (
            <div className="sm-sec">
              <div className="label">Шаблоны</div>
              <div className="sm-chips">
                {TEMPLATES.map((t) => <button key={t.id} type="button" className="btn btn-sm" onClick={() => applyTemplate(t.id)}>{t.label}</button>)}
              </div>
            </div>
          )}

          <div className="sm-sec">
            <div className="sm-line">
              <div className="label">Условия</div>
              <div className="sm-match"><Segment label="Как сочетать условия" value={rule.match} options={[['all', 'Все условия'], ['any', 'Любое из условий']]} onChange={(match) => setRule((r) => ({ ...r, match }))} /></div>
            </div>
            <div className="sm-rows">
              {rule.conditions.map((c, i) => <Row key={i} c={c} onChange={(x) => setCond(i, x)} onRemove={() => removeCond(i)} />)}
              {rule.conditions.length === 0 && <div className="sm-hint">Без условий в плейлист попадает вся библиотека — удобно для «50 случайных треков».</div>}
            </div>
            <div><button type="button" className="btn btn-sm" onClick={addCond}><Icon name="plus" size={14} />Условие</button></div>
          </div>

          <div className="sm-sec sm-two">
            <div className="sm-sec">
              <div className="label">Порядок</div>
              <div className="sm-inline">
                <Select label="Сортировка" value={rule.sort?.by ?? ''} onChange={(v) => setSort(v as SmartSortKey | '')}
                  options={[['', 'Как в библиотеке'], ...SMART_SORT_KEYS.map((k) => [k, SORT_LABEL[k]] as [string, string])]} />
                {rule.sort && rule.sort.by !== 'random' && (
                  <Select label="Направление" value={rule.sort.dir} onChange={(dir) => setRule((r) => (r.sort ? { ...r, sort: { ...r.sort, dir: dir as 'asc' | 'desc' } } : r))}
                    options={[['asc', '↑ по возрастанию'], ['desc', '↓ по убыванию']]} />
                )}
                {rule.sort?.by === 'random' && <button type="button" className="btn btn-sm" title="Новый случайный порядок" onClick={() => setRule((r) => ({ ...r, seed: newSeed() }))}><Icon name="shuffle" size={14} />Перемешать</button>}
              </div>
            </div>
            <div className="sm-sec">
              <div className="label">Лимит</div>
              <div className="sm-inline">
                <div className="field sm-num"><input value={limitN} onChange={(e) => setLimitN(e.target.value)} inputMode="numeric" placeholder="нет" aria-label="Лимит" /></div>
                <Select label="Единица лимита" value={limitUnit} onChange={(v) => setLimitUnit(v as 'tracks' | 'minutes')} options={[['tracks', 'треков'], ['minutes', 'минут']]} />
              </div>
            </div>
          </div>

          <div className="sm-sec sm-preview">
            <div className="sm-count" aria-live="polite">
              <span className="sm-count-n mono">{preview.count.toLocaleString('ru-RU')}</span>
              <span>{preview.count ? `${plural(preview.count, ['трек подходит', 'трека подходят', 'треков подходит'])} · ${formatTotal(preview.seconds)}` : 'треков — ничего не подходит'}</span>
              {ready < rule.conditions.length && <span className="sm-hint">· незаполненные условия не учитываются</span>}
            </div>
            {preview.first.map((t) => (
              <div key={t.id} className="sm-prev-row">
                <span className="ellipsis sm-prev-title">{t.title}</span>
                <span className="ellipsis sm-prev-sub">{t.artist}{t.album ? ` · ${t.album}` : ''}</span>
                <span className="mono sm-prev-dur">{formatTime(t.duration)}</span>
              </div>
            ))}
            {preview.count > PREVIEW && <div className="sm-hint mono">… и ещё {(preview.count - PREVIEW).toLocaleString('ru-RU')}</div>}
          </div>
        </div>
        <div className="dlg-foot">
          <button type="button" className="btn btn-sm" onClick={closeOverlay}>Отмена</button>
          <button type="submit" className="btn btn-sm btn-primary" disabled={!name.trim() || busy}>{existing ? 'Сохранить' : 'Создать'}</button>
        </div>
      </form>
    </OverlayFrame>
  );
}

function Select({ value, options, onChange, label }: { value: string; options: Array<[string, string]>; onChange: (v: string) => void; label: string }) {
  return (
    <div className="field sm-select">
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}>
        {options.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
      </select>
      <Icon name="chevronDown" size={14} />
    </div>
  );
}

const FIELD_OPTIONS = FIELD_ORDER.map((f) => [f, FIELD_LABEL[f]] as [string, string]);
const TEXT_HINT: Partial<Record<SmartField, string>> = { artist: 'Linkin Park', albumArtist: 'Various Artists', album: 'Hybrid Theory', title: 'Intro', genre: 'Rock', codec: 'FLAC', path: 'E:\\music\\Live' };

function Row({ c, onChange, onRemove }: { c: SmartCondition; onChange: (c: SmartCondition) => void; onRemove: () => void }) {
  const type = typeOf(c.field);
  const text = (v: string | number | undefined) => (v === undefined ? '' : String(v));
  return (
    <div className="sm-row">
      <Select label="Поле" value={c.field} options={FIELD_OPTIONS} onChange={(f) => onChange(conditionFor(f as SmartField, c))} />
      <Select label="Оператор" value={c.op} options={opsOf(c.field).map((o) => [o, OP_LABEL[o]] as [string, string])}
        onChange={(op) => onChange({ ...c, op: op as SmartOp })} />
      <div className="sm-value">
        {type === 'text' && <div className="field"><input value={text(c.value)} onChange={(e) => onChange({ ...c, value: e.target.value })} placeholder={TEXT_HINT[c.field] ?? 'текст'} aria-label="Значение" spellCheck={false} /></div>}
        {type === 'number' && (
          <>
            <div className="field sm-num"><input value={text(c.value)} onChange={(e) => onChange({ ...c, value: e.target.value })} inputMode="decimal" placeholder={c.op === 'between' ? 'от' : 'число'} aria-label="Значение" /></div>
            {c.op === 'between' && (
              <>
                <span className="sm-unit">и</span>
                {/* value2 is typed text in the draft too (normalized on save) */}
                <div className="field sm-num"><input value={text(c.value2)} onChange={(e) => onChange({ ...c, value2: e.target.value as unknown as number })} inputMode="decimal" placeholder="до" aria-label="Верхняя граница" /></div>
              </>
            )}
          </>
        )}
        {type === 'age' && (
          <>
            <div className="field sm-num"><input value={text(c.value)} onChange={(e) => onChange({ ...c, value: e.target.value })} inputMode="numeric" placeholder="30" aria-label="Дней" /></div>
            <span className="sm-unit">дней</span>
          </>
        )}
      </div>
      <button type="button" className="icon-btn sm-x" title="Убрать условие" aria-label="Убрать условие" onClick={onRemove}><Icon name="close" size={14} /></button>
    </div>
  );
}
