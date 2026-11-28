/**
 * Settings → «Наушники»: headphone correction (AutoEQ parametric profiles).
 * Profile + on/off + A/B (click = toggle, hold = compare while held; Ctrl+B), strength, «Сохранить бас»,
 * frequency-response graph (raw / target / correction / result), AutoEQ search, APO file import.
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/api';
import type { HeadphoneProfile, HeadphoneSearchResult } from '@/api/types';
import { Icon } from '@/components/Icon';
import { filterLabel, headroomDb, interpCurve, logFreqs, responseDb, scaledFilters } from '@/lib/peq';
import { ensureHeadphonesLoaded, hpActive, isBundledDefault, useHeadphones } from '@/store/headphones';
import { toast } from '@/store/ui';
import { HSlider, ToggleRow } from '@/features/overlays/shared';
import './headphones.css';

const pct = (v: number) => `${Math.round(v * 100)} %`;
const fmtDb = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)} dB`;
/** Russian display name: "250 Ohm" → "250 Ом". */
export const ruName = (n: string) => n.replace(/(\d)\s*Ohm\b/gi, '$1 Ом');

export function HeadphonesTab() {
  const s = useHeadphones((x) => x.s);
  useEffect(() => { void useHeadphones.getState().load(); }, []);
  if (!s) return <div className="muted" style={{ padding: 8 }}>Загрузка…</div>;
  const p = s.profile;
  const st = useHeadphones.getState();
  return (
    <>
      <section className="set-sec">
        <div className="label">Профиль наушников</div>
        {p && !s.enabled && isBundledDefault(p) && (
          <div className="hp-suggest">
            <div className="hp-suggest-text">
              <b>beyerdynamic DT 770 PRO 250 Ом</b>
              <span>Профиль AutoEQ по измерениям oratory1990 выбран заранее. Коррекция выравнивает АЧХ наушников к целевой кривой Harman: приглушает резкость на 6–10 кГц, заполняет провал около 3,7 кГц и снимает лишний бас.</span>
            </div>
            <button className="btn btn-primary" onClick={() => st.setEnabled(true)} data-autofocus>
              <Icon name="check" size={16} />Включить коррекцию для DT 770 PRO 250 Ом
            </button>
          </div>
        )}
        {p ? <ProfileCard profile={p} /> : <div className="set-hint">Профиль не выбран — найдите свои наушники ниже или импортируйте файл.</div>}
        <ToggleRow label="Коррекция наушников" hint="ReplayGain → коррекция → авто-EQ альбома → эквалайзер → громкость" on={s.enabled && !!p} disabled={!p} onChange={(on) => st.setEnabled(on)} />
        <AbRow />
      </section>

      {p && (
        <section className="set-sec">
          <div className="label">Частотная характеристика</div>
          <ResponseGraph profile={p} strength={s.strength} bassStrength={s.bassStrength} />
        </section>
      )}

      <section className={`set-sec ${s.enabled ? '' : 'hp-dim'}`}>
        <div className="label">Сила коррекции</div>
        <div className="set-line">
          <span>Сила</span>
          <HSlider label="Сила коррекции" min={0} max={1} step={0.05} value={s.strength} onChange={(strength) => st.update({ strength }, true)} width={200} format={pct} />
          <span className="mono set-val">{pct(s.strength)}</span>
        </div>
        <div className="set-line">
          <span>Сохранить бас</span>
          <HSlider label="Сохранить бас" min={0} max={1} step={0.05} value={1 - s.bassStrength} onChange={(keep) => st.update({ bassStrength: Math.round((1 - keep) * 100) / 100 }, true)} width={200} format={pct} />
          <span className="mono set-val">{pct(1 - s.bassStrength)}</span>
        </div>
        <div className="set-hint">«Сохранить бас» ослабляет только фильтры ниже 200 Гц: 100 % — бас DT 770 остаётся как есть, коррекция работает лишь в середине и на верхах. Запас по громкости (против клиппинга) считается автоматически.</div>
      </section>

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
      toast(`Импортирован профиль «${p.name}» — ${p.eq.filters.length} фильтров`);
    } catch (e) { toast(`Не удалось импортировать: ${String(e)}`); }
  };
  const idOf = (r: HeadphoneSearchResult) => (r.id.startsWith('bundled:') ? r.id : `autoeq:${r.id}`);

  return (
    <section className="set-sec">
      <div className="label">Другие наушники</div>
      <div className="set-hk-top hp-search">
        <div className="field" style={{ flex: 1, height: 34 }}>
          <Icon name="search" size={14} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Модель наушников, например HD 600" aria-label="Поиск профиля AutoEQ" spellCheck={false} />
          {busy && <span className="hp-spin mono muted">…</span>}
        </div>
        <button className="btn btn-sm" onClick={() => void doImport()} title="ParametricEQ.txt из AutoEQ или конфиг Equalizer APO"><Icon name="folder" size={14} />Импорт файла…</button>
      </div>
      <div className="set-hint">Поиск по базе AutoEQ (~8800 моделей; список загружается с GitHub при первом поиске и хранится в data\headphones). Измерения oratory1990 — в начале списка.</div>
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
    </section>
  );
}

/** «HP» chip for the transport / status line (only while the correction is audible or A/B'd). */
export const HpChip = memo(function HpChip({ onClick }: { onClick: () => void }) {
  const st = useHeadphones((x) => (x.s?.enabled && x.s.profile ? (x.bypass ? 'b' : 'on') : 'off'));
  const name = useHeadphones((x) => x.s?.profile?.name ?? '');
  useEffect(ensureHeadphonesLoaded, []);
  if (st === 'off') return null;
  return (
    <button className={`hp-chip mono ${st === 'b' ? 'is-b' : ''}`} onClick={onClick}
      title={st === 'b' ? 'A/B: коррекция наушников временно выключена (Ctrl B)' : `Коррекция наушников: ${ruName(name)} — Ctrl B для сравнения`}>
      HP{st === 'b' ? ' B' : ''}
    </button>
  );
});

export { hpActive };
