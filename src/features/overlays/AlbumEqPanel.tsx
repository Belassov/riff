/**
 * «Авто-EQ альбома» panel (overlay 'albumEq', `useUi().albumEqId`): the album's automatic tonal
 * balance correction (curve + why), and the per-album override: own curve (copied from the user
 * EQ), back to auto, or off. Data: `store/autoEq.ts` (api.getAlbumAutoEq / setAlbumAutoEqOverride).
 */
import { api } from '@/api';
import type { AutoEqCurve } from '@/api/types';
import { EQ_LABELS } from '@/lib/eq';
import { effectiveCurve, invalidateAutoEq, scaleCurve, setAlbumOverride, useAlbumAutoEq } from '@/store/autoEq';
import { useEq } from '@/store/eq';
import { useLibrary } from '@/store/library';
import { useSettings } from '@/store/settings';
import { toast, useUi } from '@/store/ui';
import { eqCurvePath } from './EqModal';
import { CloseButton, OverlayFrame } from './shared';

/** Panel chart range (corrections are ≤ ±4 dB; own curves may go further and are clipped). */
const CHART_DB = 6;
const fmtDb = (v: number) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(1);

export function AlbumEqPanel() {
  const albumId = useUi((s) => s.albumEqId);
  const album = useLibrary((s) => (albumId != null ? s.albums.get(albumId) : undefined));
  const info = useAlbumAutoEq(albumId);
  const mode = useSettings((s) => s.autoEqMode);
  const strength = useSettings((s) => s.autoEqStrength);
  const userFlat = useEq((s) => !s.eq.enabled || (s.eq.bands.every((v) => v === 0) && s.eq.preamp === 0));
  if (albumId == null) return null;
  const eff = effectiveCurve(info, strength);
  const o = info?.override ?? null;
  const shown: AutoEqCurve | null = eff ?? (o?.kind !== 'off' && info?.auto ? scaleCurve(info.auto, strength) : null);
  const dev = info?.deviationDb.length === 10 ? info.deviationDb : null;

  const saveOwn = async () => {
    const prev = useEq.getState().eq;
    await setAlbumOverride(albumId, { kind: 'curve', bandsDb: [...prev.bands], preampDb: prev.preamp });
    // Own album curve plays on top of the user EQ: reset the user EQ so it doesn't apply twice.
    useEq.getState().reset();
    toast(`Свой EQ для «${album?.title ?? 'альбома'}» сохранён · основной EQ сброшен`, { label: 'Вернуть EQ', run: () => useEq.getState().set({ ...prev }) });
  };
  const status = !info ? 'Загрузка…'
    : o?.kind === 'off' ? 'Авто-EQ отключён для этого альбома'
    : o?.kind === 'curve' ? 'Свой пресет для альбома (играет как задан, без учёта силы)'
    : !info.auto ? (info.tracksTotal ? `Ещё не проанализирован: ${info.tracksAnalyzed} из ${info.tracksTotal} треков` : 'Нет данных анализа')
    : eff ? `Автоматическая коррекция · сила ${Math.round(strength * 100)} %` : 'Коррекция не нужна';

  return (
    <OverlayFrame align="center" width={560} className="aeq" label="Авто-EQ альбома">
      <div className="ov-head">
        <div style={{ minWidth: 0 }}>
          <div className="ov-title display">Авто-EQ альбома</div>
          <div className="aeq-sub ellipsis">{album ? `${album.artist} — ${album.title}` : ''}</div>
        </div>
        <div className="ov-head-actions"><CloseButton /></div>
      </div>

      {mode !== 'album' && (
        <div className="aeq-note">
          <span>Режим «Авто-EQ по альбомам» сейчас выключен — кривая не применяется.</span>
          <button className="btn btn-sm" onClick={() => useSettings.getState().set({ autoEqMode: 'album' })}>Включить</button>
        </div>
      )}

      <div className="aeq-body">
        <div className="label">{status}</div>
        <div className="aeq-chart" title={dev ? 'Тонкая линия — отклонение спектра альбома от эталона; заливка — коррекция' : undefined}>
          <div className="eq-grid" aria-hidden><i /><i /><i className="mid" /><i /><i /></div>
          <svg className="eq-curve" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden>
            {dev && <path d={eqCurvePath(dev, CHART_DB)} className="aeq-dev" />}
            {shown && <path d={`${eqCurvePath(shown.bandsDb, CHART_DB)} L1000 50 L0 50 Z`} className="eq-curve-fill" />}
            {shown && <path d={eqCurvePath(shown.bandsDb, CHART_DB)} className="eq-curve-line" />}
          </svg>
          <span className="aeq-scale mono" aria-hidden><span>+{CHART_DB}</span><span>0</span><span>−{CHART_DB}</span></span>
        </div>
        <div className="eq-row">{EQ_LABELS.map((l, i) => (
          <div key={l} className="aeq-band mono">
            <span className="aeq-v">{shown ? fmtDb(shown.bandsDb[i] ?? 0) : '—'}</span>
            <span className="eq-freq">{l}</span>
          </div>
        ))}</div>
        {info && info.reasons.length > 0 && (
          <div className="aeq-reasons">{info.reasons.map((r) => <span key={r} className="badge">{r}</span>)}</div>
        )}
        {info?.reference && <div className="set-hint">Эталон: {info.reference}. Кривая выравнивает тональный баланс альбома к медиане вашей библиотеки, мягко и с запасом по уровню (не более ±4 dB).</div>}
      </div>

      <div className="ov-foot aeq-foot">
        <button className="btn btn-sm" disabled={userFlat} title={userFlat ? 'Основной EQ выключен или ровный — нечего сохранять' : 'Текущая кривая основного EQ станет кривой этого альбома'}
          onClick={() => void saveOwn()}>Свой пресет для альбома</button>
        <button className="btn btn-sm" disabled={!o} onClick={() => void setAlbumOverride(albumId, null).then(() => toast('Авто-EQ альбома: автоматически'))}>Сбросить к авто</button>
        <span style={{ flex: 1 }} />
        <button className="btn btn-sm" disabled={o?.kind === 'off'} onClick={() => void setAlbumOverride(albumId, { kind: 'off' }).then(() => toast('Авто-EQ отключён для альбома'))}>Отключить для альбома</button>
      </div>
      <div className="aeq-hint mono">Изменения применяются со следующего трека</div>
    </OverlayFrame>
  );
}

/** Re-measure helper for the settings page (kept here so the panel module owns the Auto-EQ UI). */
export async function recomputeCurves(full: boolean) {
  await api.recomputeAutoEq(full);
  invalidateAutoEq();
  toast(full ? 'Спектры будут измерены заново в фоне' : 'Кривые Авто-EQ пересчитаны');
}
