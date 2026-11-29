/**
 * Settings → «Библиотека»: Папки с музыкой (+ «Обновить») · Анализ (громкость + тональный баланс, one button) ·
 * История и инструменты · Состав библиотеки · «Дополнительно» (full rescan, re-measure, clear history, formats).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '@/api';
import type { AnalyzeProgress } from '@/api/types';
import { addLibraryFolder, changeLibraryRoot } from '@/actions';
import { FailureNotice } from '@/components/FailureNotice';
import { Icon } from '@/components/Icon';
import { LibraryToolsSection } from '@/features/duplicates/LibraryTools';
import { rescanLibrary } from '@/features/header/scanFeedback';
import { clearHistory } from '@/features/stats/actions';
import { fmtNum, useT } from '@/i18n';
import { formatTotal, isHiRes, tracksGen, tracksWord } from '@/lib/format';
import { reportFailure } from '@/lib/fail';
import { latestRequest } from '@/lib/latestRequest';
import { recomputeCurves } from '@/store/autoEq';
import { useLibrary } from '@/store/library';
import { askConfirm } from '@/store/ui';
import { stableAnalyzeLine } from './analyzeLine';
import { Action, Adv, Row, Sec } from './rows';

const n = (v: number) => fmtNum(v);

const PHASE = { walking: 'settings.library.phase.walking', reading: 'settings.library.phase.reading', covers: 'settings.library.phase.covers', done: 'settings.library.phase.done' } as const;

/** Background analysis progress (`library:analyze`). */
function useAnalyze() {
  const [p, setP] = useState<AnalyzeProgress | null>(null);
  const [failed, setFailed] = useState(false);
  const request = useMemo(latestRequest, []);
  const retry = useCallback(async () => {
    const current = request.start();
    setFailed(false);
    try {
      const progress = await api.getAnalyzeProgress();
      if (current()) setP(progress);
    } catch (e) {
      if (!current()) return;
      setFailed(true);
      reportFailure('settings.failureTopics.progress', e, () => { if (current()) return retry(); }, 'load');
    }
  }, [request]);
  useEffect(() => {
    void retry();
    const un = api.on('library:analyze', (x) => { request.invalidate(); setP(x); setFailed(false); });
    return () => { request.invalidate(); un(); };
  }, [retry, request]);
  return { p, failed, retry };
}

async function startAnalysis(full: boolean) {
  try { await api.analyzeLoudness(full); }
  catch (e) { reportFailure('settings.failureTopics.analysis', e, () => startAnalysis(full), 'run'); }
}

export function LibraryTab() {
  const t = useT();
  const roots = useLibrary((s) => s.roots);
  const scan = useLibrary((s) => s.scan);
  const version = useLibrary((s) => s.version);
  const gainVersion = useLibrary((s) => s.gainVersion); // «ReplayGain есть у N» follows the analysis
  const { p, failed: analyzeFailed, retry: retryAnalyzeProgress } = useAnalyze();
  const stats = useMemo(() => {
    const { tracks, albums, artists } = useLibrary.getState();
    let dur = 0, lossless = 0, hires = 0, tagged = 0;
    const fmt = new Map<string, number>();
    for (const t of tracks.values()) {
      dur += t.duration; if (t.lossless) lossless++; if (isHiRes(t)) hires++;
      if (t.rgTrackGain != null || t.rgAlbumGain != null) tagged++;
      fmt.set(t.codec, (fmt.get(t.codec) ?? 0) + 1);
    }
    return { tracks: tracks.size, albums: albums.size, artists: artists.length, dur, lossless, hires, tagged, formats: [...fmt].sort((a, b) => b[1] - a[1]) };
  }, [version, gainVersion]);
  const remove = async (path: string) => {
    if (!(await askConfirm(t('settings.library.roots.confirmTitle'), t('settings.library.roots.confirmBody', { path }), t('settings.library.roots.confirm')))) return;
    await changeLibraryRoot(path, false);
  };
  const busy = scan.phase !== 'idle' && scan.phase !== 'done';
  const pct = scan.total ? Math.min(100, (scan.done / scan.total) * 100) : 0;
  const days = Math.floor(stats.dur / 86400);
  const running = !!p?.running;
  const lineOf = useMemo(() => stableAnalyzeLine(), []);
  const line = lineOf(p);
  return (
    <>
      <Sec title={t('settings.library.roots.sec')} kw={t('settings.library.roots.secKw')}>
        <Row id="library.roots" label={t('settings.library.roots.sec')} kw={t('settings.library.roots.kw')}>
          <div className="set-roots">
            {roots.length === 0 && <div className="set-hint">{t('settings.library.roots.empty')}</div>}
            {roots.map((r) => (
              <div key={r} className="set-root">
                <Icon name="folder" size={16} />
                <span className="mono ellipsis" title={r}>{r}</span>
                <button className="icon-btn" style={{ width: 28, height: 28 }} title={t('settings.library.roots.removeTitle')} aria-label={t('settings.library.roots.removeAria', { path: r })} onClick={() => void remove(r)}><Icon name="close" size={14} /></button>
              </div>
            ))}
          </div>
          <div className="set-btns">
            <button className="btn btn-sm" onClick={() => void addLibraryFolder()}><Icon name="plus" size={14} />{t('settings.library.roots.add')}</button>
            <span style={{ flex: 1 }} />
            {scan.phase === 'done' && <span className="set-scan-done set-hint" role="status"><Icon name="check" size={14} />{t(PHASE.done)}</span>}
            <button className="btn btn-sm" disabled={busy} onClick={() => void rescanLibrary(false)} title={t('settings.library.roots.refreshTitle')}>{t('settings.library.roots.refresh')}</button>
          </div>
          {busy && (
            <div className="set-scan">
              <div className="set-scan-line mono">
                <span>{scan.phase in PHASE ? t(PHASE[scan.phase as keyof typeof PHASE]) : ''}</span>
                {scan.total > 0 && <span>{n(scan.done)} / {n(scan.total)}</span>}
              </div>
              <div className="set-bar"><i style={{ width: `${pct}%` }} /></div>
              {scan.currentPath && <div className="set-hint mono ellipsis" title={scan.currentPath}>{scan.currentPath}</div>}
            </div>
          )}
        </Row>
      </Sec>

      <Sec title={t('settings.library.analysis.sec')} kw={t('settings.library.analysis.secKw')}>
        <Row id="library.analyze" label={t('settings.library.analysis.label')} kw={t('settings.library.analysis.kw')}>
          <Action label={t('settings.library.analysis.action')} button={running ? t('settings.library.analysis.running') : t('settings.library.analysis.button')} disabled={running}
            icon={<Icon name="eq" size={14} />} onClick={() => void startAnalysis(false)}
            hint={stats.tagged >= stats.tracks
              ? (p?.curves ? t('settings.library.analysis.allTaggedCurves', { tracks: tracksGen(stats.tracks), curves: p.curves }) : t('settings.library.analysis.allTagged', { tracks: tracksGen(stats.tracks) }))
              : t('settings.library.analysis.partial', { tagged: stats.tagged, tracks: tracksGen(stats.tracks) })} />
          {analyzeFailed && <FailureNotice text={t('common.failure.load', { topic: t('settings.failureTopics.progress') })} retry={() => void retryAnalyzeProgress()} />}
          {/* Only while it runs, and ONE line: loudness and spectrum come from the same decode of each file
              (two counters side by side used to disagree with each other and with the hint above). */}
          {line && (
            <div className="set-scan" data-analyze>
              <div className="set-scan-line mono">
                <span>{line.text}</span>
                {line.phase && <span>{line.phase}</span>}
              </div>
              <div className={`set-bar${line.frac == null ? ' busy' : ''}`} role="progressbar" aria-label={line.text}
                aria-valuemin={0} aria-valuemax={line.total || undefined} aria-valuenow={line.frac == null ? undefined : line.done}>
                <i style={{ width: `${line.frac == null ? 100 : Math.min(100, line.frac * 100)}%` }} />
              </div>
              {line.album && <div className="set-hint mono ellipsis" title={line.album}>{line.album}</div>}
            </div>
          )}
        </Row>
      </Sec>

      <LibraryToolsSection />

      <Sec title={t('settings.library.stats.sec')} kw={t('settings.library.stats.secKw')}>
        <div className="set-stats">
          <Stat n={n(stats.tracks)} l={t('settings.library.stats.tracks', { n: stats.tracks })} />
          <Stat n={n(stats.albums)} l={t('settings.library.stats.albums', { n: stats.albums })} />
          <Stat n={n(stats.artists)} l={t('settings.library.stats.artists', { n: stats.artists })} />
          <Stat n={days ? t('settings.library.stats.daysHours', { d: days, h: Math.floor((stats.dur % 86400) / 3600) }) : formatTotal(stats.dur)} l={t('settings.library.stats.totalDuration')} />
        </div>
        <div className="set-hint mono">{t('settings.library.stats.lossless', { pct: t('common.unit.percent', { v: stats.tracks ? Math.round((stats.lossless / stats.tracks) * 100) : 0 }), tracks: tracksWord(stats.hires) })}</div>
      </Sec>

      <section className="set-sec">
        <Adv id="library.maint">
          <Row id="library.rescanFull" label={t('settings.library.maint.rescanFull.label')} kw={t('settings.library.maint.rescanFull.kw')}>
            <Action label={t('settings.library.maint.rescanFull.label')} hint={t('settings.library.maint.rescanFull.hint')} button={t('settings.library.maint.rescanFull.button')} disabled={busy} onClick={() => void rescanLibrary(true)} />
          </Row>
          <Row id="library.loudnessFull" label={t('settings.library.maint.loudnessFull.label')} kw={t('settings.library.maint.loudnessFull.kw')}>
            <Action label={t('settings.library.maint.loudnessFull.label')} hint={t('settings.library.maint.loudnessFull.hint')} button={t('settings.library.maint.loudnessFull.button')} disabled={running} onClick={() => void startAnalysis(true)} />
          </Row>
          <Row id="library.curves" label={t('settings.library.maint.curves.label')} kw={t('settings.library.maint.curves.kw')}>
            <Action label={t('settings.library.maint.curves.label')} hint={t('settings.library.maint.curves.hint')} button={t('settings.library.maint.curves.button')} disabled={running} onClick={() => void recomputeCurves(false)} />
          </Row>
          <Row id="library.spectraFull" label={t('settings.library.maint.spectraFull.label')} kw={t('settings.library.maint.spectraFull.kw')}>
            <Action label={t('settings.library.maint.spectraFull.label')} hint={t('settings.library.maint.spectraFull.hint')} button={t('settings.library.maint.spectraFull.button')} disabled={running} onClick={() => void recomputeCurves(true)} />
          </Row>
          <Row id="history.clear" label={t('settings.library.maint.clearHistory.label')} kw={t('settings.library.maint.clearHistory.kw')}>
            <Action label={t('settings.library.maint.clearHistory.label')} hint={t('settings.library.maint.clearHistory.hint')} button={t('settings.library.maint.clearHistory.button')} onClick={() => void clearHistory()} />
          </Row>
          <Row id="library.formats" label={t('settings.library.maint.formats.label')} kw={t('settings.library.maint.formats.kw')}>
            <div className="set-formats">
              {stats.formats.map(([codec, count]) => (
                <div key={codec} className="set-format">
                  <span className="mono">{codec}</span>
                  <div className="set-bar"><i style={{ width: `${(count / (stats.formats[0]?.[1] || 1)) * 100}%` }} /></div>
                  <span className="mono muted">{n(count)}</span>
                </div>
              ))}
            </div>
          </Row>
        </Adv>
      </section>
    </>
  );
}

function Stat({ n: value, l }: { n: string; l: string }) {
  return <div className="set-stat"><div className="set-stat-n mono">{value}</div><div className="set-stat-l">{l}</div></div>;
}
