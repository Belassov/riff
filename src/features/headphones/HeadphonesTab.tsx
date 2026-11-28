/**
 * Settings → «Наушники»: Коррекция наушников (profile from the AutoEQ database, on/off, A/B — click = toggle,
 * hold = compare while held; Ctrl+B — frequency-response graph, «Дополнительно»: strength, «Сохранить бас») ·
 * Crossfeed · Другие наушники (AutoEQ search, APO file import).
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/api';
import type { HeadphoneProfile, HeadphoneSearchResult } from '@/api/types';
import { Icon } from '@/components/Icon';
import { filterLabel, headroomDb, interpCurve, logFreqs, responseDb, scaledFilters } from '@/lib/peq';
import { hpActive, isBundledDefault, useHeadphones } from '@/store/headphones';
import { toast } from '@/store/ui';
import { HSlider, Segment, ToggleRow } from '@/features/overlays/shared';
import { CROSSFEED } from '@/features/listening/labels';
import { Adv, Choice, Line, Row, Sec } from '@/features/settings/rows';
import { HpChip, ruName } from './HpChip';
import './headphones.css';

const pct = (v: number) => `${Math.round(v * 100)} %`;
const fmtDb = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)} дБ`;
// `ruName` and the transport's «HP» chip live in ./HpChip (the transport must not import this lazy-loaded tab).
export { HpChip, ruName };

export function HeadphonesTab() {
  const s = useHeadphones((x) => x.s);
  useEffect(() => { void useHeadphones.getState().load(); }, []);
  if (!s) return <div className="muted set-loading">Загрузка…</div>;
  const p = s.profile;
  const st = useHeadphones.getState();
  return (
    <>
      <Sec title="Коррекция наушников" kw="headphones ачх">
        {p && !s.enabled && isBundledDefault(p) && (
          <div className="hp-suggest">
            <div className="hp-suggest-text">
              <b>{ruName(p.name)}</b>
              <span>Профиль выбран заранее. Коррекция выравнивает звучание наушников к целевой кривой Harman: убирает резкость на верхах и гул на басах.</span>
            </div>
            <button className="btn btn-primary" onClick={() => st.setEnabled(true)} data-autofocus>
              <Icon name="check" size={16} />Включить коррекцию
            </button>
          </div>
        )}
        {p ? <ProfileCard profile={p} /> : <div className="set-hint">Профиль не выбран — найдите свои наушники ниже или импортируйте файл.</div>}
        <Row id="hp.enabled" label="Коррекция наушников" kw="включить выключить профиль autoeq">
          <ToggleRow label="Коррекция наушников" hint="Выравнивает частотную характеристику ваших наушников" on={s.enabled && !!p} disabled={!p} onChange={(on) => st.setEnabled(on)} />
        </Row>
        <AbRow />
        {p && <ResponseGraph profile={p} strength={s.strength} bassStrength={s.bassStrength} />}
        <Adv id="hp.strength">
          <Row id="hp.strength" label="Сила коррекции" kw="strength процент">
            <Line label="Сила коррекции" dim={!s.enabled}>
              <HSlider label="Сила коррекции" min={0} max={1} step={0.05} value={s.strength} onChange={(strength) => st.update({ strength }, true)} width={200} format={pct} />
              <span className="mono set-val">{pct(s.strength)}</span>
            </Line>
          </Row>
          <Row id="hp.bass" label="Сохранить бас" kw="bass низкие частоты">
            <Line label="Сохранить бас" hint="100 % — бас наушников остаётся как есть" dim={!s.enabled}>
              <HSlider label="Сохранить бас" min={0} max={1} step={0.05} value={1 - s.bassStrength} onChange={(keep) => st.update({ bassStrength: Math.round((1 - keep) * 100) / 100 }, true)} width={200} format={pct} />
              <span className="mono set-val">{pct(1 - s.bassStrength)}</span>
            </Line>
          </Row>
        </Adv>
      </Sec>

      <Sec title="Crossfeed" kw="кроссфид bs2b стерео сцена наушники">
        <Row id="hp.crossfeed" label="Crossfeed" kw="выкл лёгкий средний сильный">
          <Choice hint="Как от колонок: каждое ухо слышит немного соседнего канала. Громкость и центр сцены не меняются.">
            <Segment label="Crossfeed" value={s.crossfeed ?? 'off'} options={CROSSFEED} onChange={(crossfeed) => st.update({ crossfeed })} />
          </Choice>
        </Row>
      </Sec>

      <SearchSection />
    </>
  );
}

const ProfileCard = memo(function ProfileCard({ profile: p }: { profile: HeadphoneProfile }) {
  const [open, setOpen] = useState(false);
  const s = useHeadphones((x) => x.s)!;
  const head = useMemo(() => headroomDb(scaledFilters(p.eq, s.strength, s.bassStrength)), [p, s.strength, s.bassStrength]);
  return (
    <div className="hp-card">
      <div className="hp-card-main">
        <Icon name="headphones" size={18} />
        <div className="hp-card-text">
          <div className="ellipsis hp-card-name" title={p.name}>{ruName(p.name)}</div>
          <div className="mono hp-card-meta">{p.source} · {p.eq.filters.length} фильтров · запас {fmtDb(head)}</div>
        </div>
        <button className="btn btn-sm" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? 'Скрыть' : 'Фильтры'}</button>
      </div>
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
  const s = useHeadphones((x) => x.s)!;
  const bypass = useHeadphones((x) => x.bypass);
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
        title="Сравнить с коррекцией и без (Ctrl B). Удерживайте — сравнение, пока нажато"
        onPointerDown={(e) => { if (e.button !== 0) return; down.current = { t: performance.now(), was: bypass }; set(!bypass); }}
        onPointerUp={release} onPointerCancel={release} onPointerLeave={() => down.current && release()}
        onClick={(e) => { if (e.detail === 0) set(!bypass); }}
      >
        <span className={!bypass ? 'on' : ''}>A</span><span className="hp-ab-sep">/</span><span className={bypass ? 'on' : ''}>B</span>
      </button>
      <div className="hp-ab-text">
        <span>{!on ? 'A/B доступно, когда коррекция включена' : bypass ? 'B — без коррекции' : 'A — с коррекцией'}</span>
        <span className="set-hint">Клик — переключить, удержание — сравнить, пока нажато · <span className="mono">Ctrl B</span></span>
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

const ResponseGraph = memo(function ResponseGraph({ profile, strength, bassStrength }: { profile: HeadphoneProfile; strength: number; bassStrength: number }) {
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
    <div className="hp-graph">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Частотная характеристика: наушники, цель и коррекция">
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
        {d.raw && <span><i className="hp-k-raw" />Наушники</span>}
        {d.target && <span><i className="hp-k-target" />Цель</span>}
        <span><i className="hp-k-corr" />Коррекция</span>
        {d.after && <span><i className="hp-k-after" />С коррекцией</span>}
        {!d.raw && <span className="muted">Измерения для этого профиля нет — показана только кривая коррекции</span>}
      </div>
    </div>
  );
});

// ---------------------------------------------------------------- search / import

function SearchSection() {
  const [q, setQ] = useState('');
  const [res, setRes] = useState<HeadphoneSearchResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const cur = useHeadphones((x) => x.s?.profile?.id);
  const seq = useRef(0);
  useEffect(() => {
    const query = q.trim();
    if (query.length < 2) { setRes(null); setErr(null); setBusy(false); return; }
    const my = ++seq.current;
    setBusy(true);
    const t = setTimeout(() => {
      api.searchHeadphoneProfiles(query).then(
        (r) => { if (my === seq.current) { setRes(r); setErr(null); setBusy(false); } },
        (e) => { if (my === seq.current) { setErr(String(e)); setBusy(false); } },
      );
    }, 220);
    return () => clearTimeout(t);
  }, [q]);

  const pick = async (r: HeadphoneSearchResult) => {
    setLoadingId(r.id);
    try {
      const p = await api.downloadHeadphoneProfile(r.id);
      useHeadphones.getState().selectProfile(p);
      toast(`Профиль: ${ruName(p.name)} (${p.source})`);
    } catch (e) { toast(`Не удалось загрузить профиль: ${String(e)}`); }
    finally { setLoadingId(null); }
  };
  const doImport = async () => {
    try {
      const p = await api.importHeadphoneProfile();
      if (!p) return;
      useHeadphones.getState().selectProfile(p);
      toast(`Профиль: ${ruName(p.name)} (импортирован)`);
    } catch (e) { toast(`Не удалось импортировать: ${String(e)}`); }
  };
  const idOf = (r: HeadphoneSearchResult) => (r.id.startsWith('bundled:') ? r.id : `autoeq:${r.id}`);

  return (
    <Sec title="Другие наушники" kw="профиль autoeq модель">
      <Row id="hp.search" label="Найти или импортировать профиль" kw="поиск search import импорт файла parametric eq apo oratory1990">
      <div className="set-hk-top hp-search">
        <div className="field" style={{ flex: 1, height: 34 }}>
          <Icon name="search" size={14} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Модель наушников, например HD 600" aria-label="Поиск профиля AutoEQ" spellCheck={false} />
          {busy && <span className="hp-spin mono muted">…</span>}
        </div>
        <button className="btn btn-sm" onClick={() => void doImport()} title="ParametricEQ.txt из AutoEQ или конфиг Equalizer APO"><Icon name="folder" size={14} />Импорт файла…</button>
      </div>
      <div className="set-hint">База AutoEQ: около 8 800 моделей, список загружается с GitHub при первом поиске.</div>
      {err && <div className="set-warn"><Icon name="warning" size={14} /><span>{err}</span></div>}
      {res && (
        <div className="hp-results" role="listbox" aria-label="Найденные профили">
          {res.length === 0 && <div className="set-hint" style={{ padding: '10px 12px' }}>Ничего не найдено</div>}
          {res.map((r) => {
            const selected = cur === idOf(r);
            return (
              <button key={r.id} role="option" aria-selected={selected} className={`hp-res ${selected ? 'sel' : ''}`} disabled={loadingId != null} onClick={() => void pick(r)}>
                <span className="ellipsis hp-res-name">{ruName(r.name)}</span>
                <span className="mono hp-res-meta ellipsis">{r.source}{r.rig ? ` · ${r.rig}` : ''}{r.form ? ` · ${r.form}` : ''}</span>
                <span className="hp-res-state mono">{loadingId === r.id ? 'загрузка…' : selected ? <Icon name="check" size={14} /> : r.cached ? 'есть' : ''}</span>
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
