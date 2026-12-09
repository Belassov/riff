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
import { fmtNum, useT } from '@/i18n';
import { formatTime, formatTotal, tracksWord } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { normalPlaylistTrackIds, usePlaylists } from '@/store/playlists';
import { closeOverlay, toast } from '@/store/ui';
import { openSmartBuilder, smartBuilderTarget } from './open';
import {
  conditionReady, emptyRule, evaluateSmart, parseSmartRule, serializeSmartRule, SMART_SORT_KEYS, smartUsesPlaylists,
  type SmartCondition, type SmartField, type SmartOp, type SmartRule, type SmartSortKey,
} from './evaluate';
import { conditionFor, FIELD_LABEL, FIELD_ORDER, OP_LABEL, opsOf, SORT_LABEL, TEMPLATES, typeOf } from './rules';
import './smart.css';

// `openSmartBuilder(id)` lives in ./open (this overlay is a lazy chunk — openers must not import this file).
export { openSmartBuilder };

const newSeed = () => Math.floor(Math.random() * 0x7fffffff);
const PREVIEW = 5;

export function SmartBuilder() {
  const t = useT();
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
  const playlists = usePlaylists((s) => s.list);

  /** The rule as it would be saved (limit merged in; half-typed rows are ignored by the evaluator). */
  const effective = useMemo<SmartRule>(() => {
    const n = Number(limitN.trim().replace(',', '.'));
    const { limit: _drop, ...rest } = rule;
    return Number.isFinite(n) && n > 0 ? { ...rest, limit: { n: Math.round(n), unit: limitUnit } } : rest;
  }, [rule, limitN, limitUnit]);

  const preview = useMemo(() => {
    const { allIds, tracks } = useLibrary.getState();
    const inPl = smartUsesPlaylists(effective) ? normalPlaylistTrackIds(playlists) : undefined;
    const ids = evaluateSmart(effective, allIds, (id) => tracks.get(id), Date.now(), inPl);
    let seconds = 0; for (const id of ids) seconds += tracks.get(id)?.duration ?? 0;
    return { count: ids.length, seconds, first: ids.slice(0, PREVIEW).map((id) => tracks.get(id)!) };
  }, [effective, version, statsVersion, playlists]);

  const setCond = (i: number, c: SmartCondition) => setRule((r) => ({ ...r, conditions: r.conditions.map((x, k) => (k === i ? c : x)) }));
  const addCond = () => setRule((r) => ({ ...r, conditions: [...r.conditions, conditionFor(r.conditions[r.conditions.length - 1]?.field ?? 'artist')] }));
  const removeCond = (i: number) => setRule((r) => ({ ...r, conditions: r.conditions.filter((_, k) => k !== i) }));
  const setSort = (by: SmartSortKey | '') => setRule((r) => {
    const { sort: _s, ...rest } = r;
    if (!by) return rest;
    return { ...rest, sort: { by, dir: r.sort?.dir ?? (by === 'artist' || by === 'album' || by === 'title' ? 'asc' : 'desc') }, ...(by === 'random' && r.seed === undefined ? { seed: newSeed() } : {}) };
  });
  const applyTemplate = (id: string) => {
    const tpl = TEMPLATES.find((x) => x.id === id); if (!tpl) return;
    const { limit, ...rest } = structuredClone(tpl.rule);
    if (rest.sort?.by === 'random' && rest.seed === undefined) rest.seed = newSeed();
    setRule(rest); setLimitN(limit ? String(limit.n) : ''); if (limit) setLimitUnit(limit.unit);
    if (!name.trim() || TEMPLATES.some((x) => t(x.name) === name.trim())) setName(t(tpl.name));
  };

  const ready = effective.conditions.filter(conditionReady).length;
  const save = async () => {
    const title = name.trim(); if (!title || busy) return;
    const ruleStr = serializeSmartRule({ ...effective, conditions: effective.conditions.filter(conditionReady) });
    setBusy(true);
    try {
      if (existing) {
        if (ruleStr !== existing.rule && title !== existing.name) {
          await api.updateSmartPlaylist(existing.id, title, ruleStr);
        } else if (ruleStr !== existing.rule) {
          await api.setPlaylistRule(existing.id, ruleStr);
        } else if (title !== existing.name) {
          await api.renamePlaylist(existing.id, title);
        }
        await usePlaylists.getState().load();
        closeOverlay(); toast(t('smart.toast.updated', { name: title, count: tracksWord(preview.count) }));
      } else {
        const p = await api.createSmartPlaylist(title, ruleStr);
        await usePlaylists.getState().load();
        closeOverlay(); openPlaylist(p.id); toast(t('smart.toast.created', { name: title, count: tracksWord(preview.count) }));
      }
    } catch (e) { setBusy(false); toast(t('smart.toast.saveFailed', { error: String(e) })); }
  };

  return (
    <OverlayFrame align="center" width={660} className="sm" label={existing ? t('smart.title.rules') : t('smart.title.new')}>
      <div className="ov-head">
        <div className="ov-title display">{existing ? t('smart.title.rules') : t('smart.title.new')}</div>
        <div className="ov-head-actions"><CloseButton /></div>
      </div>
      <form className="sm-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <div className="sm-body">
          <div className="sm-sec">
            <label className="label" htmlFor="sm-name">{t('smart.name')}</label>
            <div className="field"><input id="sm-name" data-autofocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t('smart.namePlaceholder')} spellCheck={false} /></div>
          </div>

          {!existing && (
            <div className="sm-sec">
              <div className="label">{t('smart.templates')}</div>
              <div className="sm-chips">
                {TEMPLATES.map((tpl) => <button key={tpl.id} type="button" className="btn btn-sm" onClick={() => applyTemplate(tpl.id)}>{t(tpl.label)}</button>)}
              </div>
            </div>
          )}

          <div className="sm-sec">
            <div className="sm-line">
              <div className="label">{t('smart.conditions')}</div>
              <div className="sm-match"><Segment label={t('smart.matchLabel')} value={rule.match} options={[['all', t('smart.matchAll')], ['any', t('smart.matchAny')]]} onChange={(match) => setRule((r) => ({ ...r, match }))} /></div>
            </div>
            <div className="sm-rows">
              {rule.conditions.map((c, i) => <Row key={i} c={c} onChange={(x) => setCond(i, x)} onRemove={() => removeCond(i)} />)}
              {rule.conditions.length === 0 && <div className="sm-hint">{t('smart.noConditionsHint')}</div>}
            </div>
            <div><button type="button" className="btn btn-sm" onClick={addCond}><Icon name="plus" size={14} />{t('smart.addCondition')}</button></div>
          </div>

          <div className="sm-sec sm-two">
            <div className="sm-sec">
              <div className="label">{t('smart.order')}</div>
              <div className="sm-inline">
                <Select label={t('smart.sortLabel')} value={rule.sort?.by ?? ''} onChange={(v) => setSort(v as SmartSortKey | '')}
                  options={[['', t('smart.sort.library')], ...SMART_SORT_KEYS.map((k) => [k, t(SORT_LABEL[k])] as [string, string])]} />
                {rule.sort && rule.sort.by !== 'random' && (
                  <Select label={t('smart.dirLabel')} value={rule.sort.dir} onChange={(dir) => setRule((r) => (r.sort ? { ...r, sort: { ...r.sort, dir: dir as 'asc' | 'desc' } } : r))}
                    options={[['asc', t('smart.dir.asc')], ['desc', t('smart.dir.desc')]]} />
                )}
                {rule.sort?.by === 'random' && <button type="button" className="btn btn-sm" title={t('smart.reshuffleTitle')} onClick={() => setRule((r) => ({ ...r, seed: newSeed() }))}><Icon name="shuffle" size={14} />{t('smart.reshuffle')}</button>}
              </div>
            </div>
            <div className="sm-sec">
              <div className="label">{t('smart.limit')}</div>
              <div className="sm-inline">
                <div className="field sm-num"><input value={limitN} onChange={(e) => setLimitN(e.target.value)} inputMode="numeric" placeholder={t('smart.limitNone')} aria-label={t('smart.limit')} /></div>
                <Select label={t('smart.limitUnit')} value={limitUnit} onChange={(v) => setLimitUnit(v as 'tracks' | 'minutes')} options={[['tracks', t('smart.unit.tracks')], ['minutes', t('smart.unit.minutes')]]} />
              </div>
            </div>
          </div>

          <div className="sm-sec sm-preview">
            <div className="sm-count" aria-live="polite">
              <span className="sm-count-n mono">{fmtNum(preview.count)}</span>
              <span>{preview.count ? `${t('smart.preview.matches', { n: preview.count })} · ${formatTotal(preview.seconds)}` : t('smart.preview.none')}</span>
              {ready < rule.conditions.length && <span className="sm-hint">· {t('smart.preview.incomplete')}</span>}
            </div>
            {preview.first.map((t) => (
              <div key={t.id} className="sm-prev-row">
                <span className="ellipsis sm-prev-title">{t.title}</span>
                <span className="ellipsis sm-prev-sub">{t.artist}{t.album ? ` · ${t.album}` : ''}</span>
                <span className="mono sm-prev-dur">{formatTime(t.duration)}</span>
              </div>
            ))}
            {preview.count > PREVIEW && <div className="sm-hint mono">{t('smart.preview.more', { n: preview.count - PREVIEW })}</div>}
          </div>
        </div>
        <div className="dlg-foot">
          <button type="button" className="btn btn-sm" onClick={closeOverlay}>{t('common.action.cancel')}</button>
          <button type="submit" className="btn btn-sm btn-primary" disabled={!name.trim() || busy}>{existing ? t('common.action.save') : t('smart.create')}</button>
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

const TEXT_HINT: Partial<Record<SmartField, string>> = { artist: 'Linkin Park', albumArtist: 'Various Artists', album: 'Hybrid Theory', title: 'Intro', genre: 'Rock', codec: 'FLAC', path: 'E:\\music\\Live' };

function Row({ c, onChange, onRemove }: { c: SmartCondition; onChange: (c: SmartCondition) => void; onRemove: () => void }) {
  const t = useT();
  const fieldOptions = FIELD_ORDER.map((f) => [f, t(FIELD_LABEL[f])] as [string, string]);
  const type = typeOf(c.field);
  const noVal = type === 'flag' || c.op === 'isEmpty' || c.op === 'isNotEmpty';
  const unitKey = c.field === 'duration' ? 'smart.unit.minShort' : c.field === 'sampleRate' ? 'smart.unit.khzShort' : c.field === 'bitDepth' ? 'smart.unit.bitShort' : c.field === 'bitrate' ? 'smart.unit.kbpsShort' : null;
  const text = (v: string | number | undefined) => (v === undefined ? '' : String(v));
  return (
    <div className={noVal ? 'sm-row sm-row-noval' : 'sm-row'}>
      <Select label={t('smart.fieldLabel')} value={c.field} options={fieldOptions} onChange={(f) => onChange(conditionFor(f as SmartField, c))} />
      <Select label={t('smart.opLabel')} value={c.op} options={opsOf(c.field).map((o) => [o, t(OP_LABEL[o])] as [string, string])}
        onChange={(op) => onChange({ ...c, op: op as SmartOp })} />
      {!noVal && (
        <div className="sm-value">
          {type === 'text' && <div className="field"><input value={text(c.value)} onChange={(e) => onChange({ ...c, value: e.target.value })} placeholder={TEXT_HINT[c.field] ?? t('smart.value.text')} aria-label={t('smart.valueLabel')} spellCheck={false} /></div>}
          {type === 'number' && (
            <>
              <div className="field sm-num"><input value={text(c.value)} onChange={(e) => onChange({ ...c, value: e.target.value })} inputMode="decimal" placeholder={c.op === 'between' ? t('smart.value.from') : t('smart.value.number')} aria-label={t('smart.valueLabel')} /></div>
              {c.op === 'between' && (
                <>
                  <span className="sm-unit">{t('smart.value.and')}</span>
                  {/* value2 is typed text in the draft too (normalized on save) */}
                  <div className="field sm-num"><input value={text(c.value2)} onChange={(e) => onChange({ ...c, value2: e.target.value as unknown as number })} inputMode="decimal" placeholder={t('smart.value.to')} aria-label={t('smart.value.upper')} /></div>
                </>
              )}
              {unitKey && <span className="sm-unit">{t(unitKey)}</span>}
            </>
          )}
          {type === 'age' && (
            <>
              <div className="field sm-num"><input value={text(c.value)} onChange={(e) => onChange({ ...c, value: e.target.value })} inputMode="numeric" placeholder="30" aria-label={t('smart.value.daysLabel')} /></div>
              <span className="sm-unit">{t('smart.value.days')}</span>
            </>
          )}
        </div>
      )}
      <button type="button" className="icon-btn sm-x" title={t('smart.removeCondition')} aria-label={t('smart.removeCondition')} onClick={onRemove}><Icon name="close" size={14} /></button>
    </div>
  );
}
