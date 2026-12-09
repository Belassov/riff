/**
 * Settings → «Наушники»: Коррекция наушников (profile from the AutoEQ database, on/off, A/B — click = toggle,
 * hold = compare while held; Ctrl+B — frequency-response graph, «Дополнительно»: strength, «Сохранить бас») ·
 * Crossfeed · Другие наушники (AutoEQ search, APO file import).
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/api';
import type { HeadphoneProfile, HeadphoneSearchResult } from '@/api/types';
import { Icon } from '@/components/Icon';
import { FailureNotice } from '@/components/FailureNotice';
import { filterLabel, headroomDb, interpCurve, logFreqs, responseDb, scaledFilters } from '@/lib/peq';
import { reportFailure } from '@/lib/fail';
import { latestRequest } from '@/lib/latestRequest';
import { fmtNum, t as tt, useT } from '@/i18n';
import { hpActive, isBundledDefault, useHeadphones } from '@/store/headphones';
import { toast } from '@/store/ui';
import { HSlider, Segment, Switch } from '@/features/overlays/shared';
import { crossfeedOptions } from '@/features/listening/labels';
import { tn } from '@/i18n/nodes';
import { Adv, Choice, Line, Row, Sec } from '@/features/settings/rows';
import { fmtDb } from '@/features/settings/rg';
import { HpChip, hpName, ruName } from './HpChip';
import './headphones.css';

const pct = (v: number) => tt('common.unit.percent', { v: fmtNum(Math.round(v * 100)) });
// `ruName` and the transport's «HP» chip live in ./HpChip (the transport must not import this lazy-loaded tab).
export { HpChip, hpName, ruName };

export function HeadphonesTab() {
  const t = useT();
  const s = useHeadphones((x) => x.s);
  const loadFailed = useHeadphones((x) => x.loadFailed);
  useEffect(() => { void useHeadphones.getState().load(); }, []);
  if (!s) return <div className="muted set-loading">{loadFailed
    ? <FailureNotice text={t('common.failure.load', { topic: t('headphones.failureTopics.settings') })} retry={() => void useHeadphones.getState().load()} />
    : t('common.state.loading')}</div>;
  const p = s.profile;
  const st = useHeadphones.getState();
  return (
    <>
      <Sec title={t('headphones.sec.title')} kw={t('headphones.sec.kw')}>
        {p ? (
          <Row id="hp.enabled" label={t('headphones.enabled.label')} kw={t('headphones.enabled.kw')}>
            <ProfileCard profile={p} />
          </Row>
        ) : <div className="set-hint">{t('headphones.noProfile')}</div>}
        <Row id="hp.ab" label={t('headphones.ab.rowLabel')} kw={t('headphones.ab.rowKw')}>
          <AbRow />
        </Row>
        {p && (
          <Row id="hp.graph" label={t('headphones.graph.rowLabel')} kw={t('headphones.graph.rowKw')}>
            <ResponseGraph profile={p} strength={s.strength} bassStrength={s.bassStrength} dim={!s.enabled} />
          </Row>
        )}
        <Adv id="hp.strength">
          <Row id="hp.strength" label={t('headphones.strength.label')} kw={t('headphones.strength.kw')}>
            <Line label={t('headphones.strength.label')} dim={!s.enabled}>
              <HSlider label={t('headphones.strength.label')} min={0} max={1} step={0.05} value={s.strength} onChange={(strength) => st.update({ strength }, true)} width={200} format={pct} />
              <span className="mono set-val">{pct(s.strength)}</span>
            </Line>
          </Row>
          <Row id="hp.bass" label={t('headphones.bass.label')} kw={t('headphones.bass.kw')}>
            <Line label={t('headphones.bass.label')} hint={t('headphones.bass.hint')} dim={!s.enabled}>
              <HSlider label={t('headphones.bass.label')} min={0} max={1} step={0.05} value={1 - s.bassStrength} onChange={(keep) => st.update({ bassStrength: Math.round((1 - keep) * 100) / 100 }, true)} width={200} format={pct} />
              <span className="mono set-val">{pct(1 - s.bassStrength)}</span>
            </Line>
          </Row>
        </Adv>
      </Sec>

      <Sec title={t('headphones.crossfeed.title')} kw={t('headphones.crossfeed.secKw')}>
        <Row id="hp.crossfeed" label={t('headphones.crossfeed.title')} kw={t('headphones.crossfeed.rowKw')}>
          <Choice hint={t('headphones.crossfeed.hint')}>
            <Segment label={t('headphones.crossfeed.title')} value={s.crossfeed ?? 'off'} options={crossfeedOptions()} onChange={(crossfeed) => st.update({ crossfeed })} />
          </Choice>
        </Row>
      </Sec>

      <SearchSection />
    </>
  );
}

const ProfileCard = memo(function ProfileCard({ profile: p }: { profile: HeadphoneProfile }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const s = useHeadphones((x) => x.s)!;
  const on = s.enabled;
  const st = useHeadphones.getState();
  const head = useMemo(() => headroomDb(scaledFilters(p.eq, s.strength, s.bassStrength)), [p, s.strength, s.bassStrength]);
  return (
    <div className="hp-card">
      <div className="hp-card-main">
        <Icon name="headphones" size={18} />
        <div className="hp-card-text">
          <div className="ellipsis hp-card-name" title={p.name}>{hpName(p.name)}</div>
          <div className="mono hp-card-meta">{t('headphones.card.meta', { source: p.source, n: p.eq.filters.length, head: fmtDb(head) })}</div>
        </div>
        <button className="btn btn-sm" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? t('headphones.card.hide') : t('headphones.card.filters')}</button>
        <span className="hp-card-sw">
          <Switch on={on} onChange={(v) => st.setEnabled(v)} label={t('headphones.enabled.label')} />
        </span>
      </div>
      <div className="hp-card-hint">{!on && isBundledDefault(p) ? t('headphones.suggest.text') : t('headphones.enabled.hint')}</div>
      {open && (
        <ol className="hp-filters mono fade-in">
          {p.eq.filters.map((f, i) => <li key={i}>{filterLabel(f)}</li>)}
        </ol>
      )}
    </div>
  );
});

/** A/B: click toggles; holding the button > 300 ms compares only while held. */
function AbRow() {
  const t = useT();
  const s = useHeadphones((x) => x.s)!;
  const bypass = useHeadphones((x) => x.bypass);
  const bypassUnknown = useHeadphones((x) => x.bypassUnknown);
  const on = s.enabled && !!s.profile;
  const down = useRef<{ t: number; was: boolean } | null>(null);
  const set = (v: boolean) => useHeadphones.getState().setBypass(v);
  const release = () => {
    const d = down.current; down.current = null;
    if (d && performance.now() - d.t > 300) set(d.was);
  };
  return (
    <div className={`hp-ab ${on ? '' : 'hp-dim'}`}>
      <button
        className={`hp-ab-btn mono ${bypass ? 'is-b' : ''}`} disabled={!on} aria-pressed={bypass}
        title={t('headphones.ab.title')}
        onPointerDown={(e) => { if (e.button !== 0) return; down.current = { t: performance.now(), was: bypass }; set(!bypass); }}
        onPointerUp={release} onPointerCancel={release} onPointerLeave={() => down.current && release()}
        onClick={(e) => { if (e.detail === 0) set(!bypass); }}
      >
        <span className={!bypass ? 'on' : ''}>A</span><span className="hp-ab-sep">/</span><span className={bypass ? 'on' : ''}>B</span>
      </button>
      <div className="hp-ab-text">
        <span>{!on ? t('headphones.ab.unavailable') : bypassUnknown ? t('headphones.ab.unknown') : bypass ? t('headphones.ab.b') : t('headphones.ab.a')}</span>
        <span className="set-hint">{tn(t('headphones.ab.hint'), { key: <span className="mono">Ctrl B</span> })}</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- graph

const W = 640, H = 230, PL = 34, PR = 8, PT = 8, PB = 22;
const F_LO = 20, F_HI = 20000, DB = 15;
const xOf = (f: number) => PL + (Math.log(f / F_LO) / Math.log(F_HI / F_LO)) * (W - PL - PR);
const yOf = (db: number) => PT + ((DB - Math.max(-DB, Math.min(DB, db))) / (2 * DB)) * (H - PT - PB);
const path = (fs: number[], vs: number[]) => fs.map((f, i) => `${i ? 'L' : 'M'}${xOf(f).toFixed(1)},${yOf(vs[i]).toFixed(1)}`).join('');
const GRID_F: Array<[number, string]> = [[20, '20'], [50, '50'], [100, '100'], [200, '200'], [500, '500'], [1000, '1k'], [2000, '2k'], [5000, '5k'], [10000, '10k'], [20000, '20k']];

const ResponseGraph = memo(function ResponseGraph({ profile, strength, bassStrength, dim }: { profile: HeadphoneProfile; strength: number; bassStrength: number; dim: boolean }) {
  const t = useT();
  const d = useMemo(() => {
    const fs = logFreqs(220);
    const corr = responseDb(scaledFilters(profile.eq, strength, bassStrength), fs);
    const c = profile.curve;
    if (!c || !c.freqs.length) return { corr: path(fs, corr), raw: null, target: null, after: null };
    // Raw / target as measured (AutoEQ normalises them around 1 kHz); "after" = raw + correction.
    const raw = fs.map((f) => interpCurve(c.freqs, c.raw, f));
    const target = fs.map((f) => interpCurve(c.freqs, c.target, f));
    return { corr: path(fs, corr), raw: path(fs, raw), target: path(fs, target), after: path(fs, raw.map((v, i) => v + corr[i])) };
  }, [profile, strength, bassStrength]);
  return (
    <div className={`hp-graph${dim ? ' hp-dim' : ''}`}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t('headphones.graph.aria')}>
        {[-15, -10, -5, 0, 5, 10, 15].map((db) => (
          <g key={db}>
            <line x1={PL} x2={W - PR} y1={yOf(db)} y2={yOf(db)} className={db === 0 ? 'hp-g0' : 'hp-g'} />
            <text x={PL - 6} y={yOf(db) + 3.5} className="hp-gt" textAnchor="end">{db > 0 ? `+${db}` : db}</text>
          </g>
        ))}
        {GRID_F.map(([f, l]) => (
          <g key={f}>
            <line x1={xOf(f)} x2={xOf(f)} y1={PT} y2={H - PB} className="hp-g" />
            <text x={xOf(f)} y={H - 6} className="hp-gt" textAnchor={f === 20 ? 'start' : f === 20000 ? 'end' : 'middle'}>{l}</text>
          </g>
        ))}
        {d.target && <path d={d.target} className="hp-l-target" />}
        {d.raw && <path d={d.raw} className="hp-l-raw" />}
        {d.after && <path d={d.after} className="hp-l-after" />}
        <path d={d.corr} className="hp-l-corr" />
      </svg>
      <div className="hp-legend">
        {d.raw && <span><i className="hp-k-raw" />{t('headphones.graph.headphones')}</span>}
        {d.target && <span><i className="hp-k-target" />{t('headphones.graph.target')}</span>}
        <span><i className="hp-k-corr" />{t('headphones.graph.correction')}</span>
        {d.after && <span><i className="hp-k-after" />{t('headphones.graph.after')}</span>}
        {!d.raw && <span className="muted">{t('headphones.graph.noMeasurement')}</span>}
      </div>
    </div>
  );
});

// ---------------------------------------------------------------- search / import

// Keep profile selection ordered even if the settings tab is closed and reopened mid-download.
const profileRequest = latestRequest();

function SearchSection() {
  const t = useT();
  const [q, setQ] = useState('');
  const [res, setRes] = useState<HeadphoneSearchResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const cur = useHeadphones((x) => x.s?.profile?.id);
  const request = useMemo(latestRequest, []);
  useLayoutEffect(() => {
    const query = q.trim();
    if (query.length < 2) return;
    const current = request.start();
    const timer = setTimeout(() => {
      if (!current()) return;
      api.searchHeadphoneProfiles(query).then(
        (r) => { if (current()) { setRes(r); setBusy(false); } },
        (e) => { if (current()) { setErr(String(e)); setBusy(false); } },
      );
    }, 220);
    return () => { request.invalidate(); clearTimeout(timer); };
  }, [q, request]);

  const changeQuery = (value: string) => {
    if (q === value) return;
    request.invalidate();
    setQ(value);
    setRes(null);
    setErr(null);
    setBusy(value.trim().length >= 2);
  };

  const pick = async (r: HeadphoneSearchResult) => {
    const current = profileRequest.start();
    setLoadingId(r.id);
    try {
      const p = await api.downloadHeadphoneProfile(r.id);
      if (current()) useHeadphones.getState().selectProfile(p, false, () => toast(tt('headphones.toast.profile', { name: hpName(p.name), source: p.source })));
    } catch (e) { if (current()) reportFailure('headphones.failureTopics.profile', e, () => { if (current()) return pick(r); }, 'load'); }
    finally { if (current()) setLoadingId(null); }
  };
  const doImport = async () => {
    const current = profileRequest.start();
    setLoadingId('import');
    try {
      const p = await api.importHeadphoneProfile();
      if (p && current()) useHeadphones.getState().selectProfile(p, false, () => toast(tt('headphones.toast.imported', { name: hpName(p.name) })));
    } catch (e) { if (current()) reportFailure('headphones.failureTopics.profile', e, () => { if (current()) return doImport(); }, 'load'); }
    finally { if (current()) setLoadingId(null); }
  };
  const idOf = (r: HeadphoneSearchResult) => (r.id.startsWith('bundled:') ? r.id : `autoeq:${r.id}`);

  return (
    <Sec title={t('headphones.search.sec')} kw={t('headphones.search.secKw')}>
      <Row id="hp.search" label={t('headphones.search.rowLabel')} kw={t('headphones.search.rowKw')}>
      <div className="set-hk-top hp-search">
        <div className="field" style={{ flex: 1, height: 34 }}>
          <Icon name="search" size={14} />
          <input value={q} onChange={(e) => changeQuery(e.target.value)} placeholder={t('headphones.search.placeholder')} aria-label={t('headphones.search.aria')} spellCheck={false}
            onKeyDown={(e) => { if (e.key === 'Escape' && q) { e.preventDefault(); e.stopPropagation(); changeQuery(''); } }} />
          {busy ? <span className="hp-spin mono muted">…</span>
            : q && <button type="button" className="pl-filter-x" title={t('settings.modal.clear')} aria-label={t('settings.modal.clearAria')} onClick={() => changeQuery('')}><Icon name="close" size={13} /></button>}
        </div>
        <button className="btn btn-sm" disabled={loadingId != null} onClick={() => void doImport()} title={t('headphones.search.importTitle')}><Icon name="folder" size={14} />{t('headphones.search.import')}</button>
      </div>
      <div className="set-hint">{t('headphones.search.hint')}</div>
      {err && <div className="set-warn"><Icon name="warning" size={14} /><span>{err}</span></div>}
      {res && (
        <div className="hp-results" role="listbox" aria-label={t('headphones.search.results')}>
          {res.length === 0 && <div className="set-hint" style={{ padding: '10px 12px' }}>{t('headphones.search.none')}</div>}
          {res.map((r) => {
            const selected = cur === idOf(r);
            return (
              <button key={r.id} role="option" aria-selected={selected} className={`hp-res ${selected ? 'sel' : ''}`} disabled={loadingId != null} onClick={() => void pick(r)}>
                <span className="ellipsis hp-res-name">{hpName(r.name)}</span>
                <span className="mono hp-res-meta ellipsis">{r.source}{r.rig ? ` · ${r.rig}` : ''}{r.form ? ` · ${r.form}` : ''}</span>
                <span className="hp-res-state mono">{loadingId === r.id ? t('headphones.search.loading') : selected ? <Icon name="check" size={14} /> : r.cached ? t('headphones.search.cached') : ''}</span>
              </button>
            );
          })}
        </div>
      )}
      </Row>
    </Sec>
  );
}

export { hpActive };
