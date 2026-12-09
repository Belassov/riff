/** Track properties (overlay 'details', `useUi().detailsTrackId`): fields, tech, ReplayGain, path, raw tags, stats, ♥. */
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { api } from '@/api';
import type { TrackDetails as Details } from '@/api/types';
import { openAlbum, openArtist, toggleLoved } from '@/actions';
import { Cover } from '@/components/Cover';
import { FailureNotice } from '@/components/FailureNotice';
import { Icon } from '@/components/Icon';
import { fmtDate, fmtNum, t as tr, useT } from '@/i18n';
import { formatBadge, formatTech, formatTime } from '@/lib/format';
import { reportFailure } from '@/lib/fail';
import { useLibrary } from '@/store/library';
import { closeOverlay, toast, useUi } from '@/store/ui';
import { CloseButton, OverlayFrame } from './shared';

const DATE_OPTS: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' };
const FRAC2: Intl.NumberFormatOptions = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
const fmtWhen = (ms: number | null | undefined) => (ms ? fmtDate(ms, DATE_OPTS) : '—');
const fmtDb = (v: number | null) => (v === null ? '—' : tr('common.unit.db', { v: `${v > 0 ? '+' : v < 0 ? '−' : ''}${fmtNum(Math.abs(v), FRAC2)}` }));
const fmtPeak = (v: number | null) => (v === null ? '—' : fmtNum(v, { minimumFractionDigits: 3, maximumFractionDigits: 3 }));
const fmtSize = (b: number) => (b >= 1 << 30 ? tr('overlays.details.gb', { v: fmtNum(b / (1 << 30), FRAC2) }) : tr('common.unit.mb', { v: fmtNum(b / (1 << 20), { minimumFractionDigits: 1, maximumFractionDigits: 1 }) }));

async function copy(text: string) {
  try { await navigator.clipboard.writeText(text); toast(tr('overlays.details.pathCopied')); } catch { toast(tr('overlays.details.copyFailed')); }
}

export function TrackDetails() {
  const t0 = useT();
  const id = useUi((s) => s.detailsTrackId);
  const track = useLibrary((s) => (id !== null ? s.tracks.get(id) : undefined));
  const [details, setDetails] = useState<Details | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useLayoutEffect(() => {
    setDetails(null);
    setFailed(false);
    if (id === null) return;
    let live = true;
    void api.getTrackDetails(id).then((d) => { if (live) setDetails(d); }, (e) => {
      if (!live) return;
      setFailed(true);
      reportFailure('overlays.details.loadTopic', e, undefined, 'load');
    });
    return () => { live = false; };
  }, [id, attempt]);
  useEffect(() => { if (id === null || (useLibrary.getState().loaded && !track)) closeOverlay(); }, [id, track]);
  if (!track) return null;
  const t = track;
  const spotify = t.id < 0;
  const tags = details ? Object.entries(details.tags).sort((a, b) => a[0].localeCompare(b[0])) : [];

  return (
    <OverlayFrame align="center" width={760} className="det" label={t0('overlays.details.label')}>
      <div className="ov-head">
        <div className="ov-title display">{t0('overlays.details.title')}</div>
        <div className="ov-head-actions">
          {!spotify && (
            <button className={`btn btn-sm ${t.loved ? 'det-loved' : ''}`} aria-pressed={t.loved} onClick={() => void toggleLoved(t.id)}>
              <Icon name={t.loved ? 'heartFill' : 'heart'} size={14} />{t.loved ? t0('overlays.details.loved') : t0('overlays.details.love')}
            </button>
          )}
          <CloseButton />
        </div>
      </div>
      <div className="det-body">
        <div className="det-top">
          <Cover coverKey={t.coverKey} size={168} artist={t.albumArtist || t.artist} album={t.album} year={t.year} />
          <div className="det-main">
            <div className="label">{t.trackNo ? t0('overlays.details.trackN', { n: String(t.trackNo) }) : t0('overlays.details.track')}{t.discNo && t.discNo > 1 ? ` · ${t0('overlays.details.disc', { n: String(t.discNo) })}` : ''} · {formatTime(t.duration)}</div>
            <h2 className="det-title display" data-autofocus tabIndex={-1}>{t.title}</h2>
            <div className="det-sub">
              {t.artist && (!spotify
                ? <button className="det-link" onClick={() => { closeOverlay(); openArtist(t.artist); }}>{t.artist}</button>
                : <span>{t.artist}</span>)}
              {t.artist && t.album && ' — '}
              {t.album && (!spotify && t.albumId > 0
                ? <button className="det-link" onClick={() => { closeOverlay(); openAlbum(t.albumId); }}>{t.album}</button>
                : <span>{t.album}</span>)}
              {t.year ? ` · ${t.year}` : ''}
            </div>
            <div className="det-badges">
              <span className="badge">{formatBadge(t)}</span>
              {t.missing && <span className="det-missing mono"><Icon name="warning" size={12} />{t0('overlays.details.fileMissing')}</span>}
            </div>
            <div className="mono muted det-tech">{formatTech(t)}{t.bitrate ? ` · ${t0('common.unit.kbps', { v: String(t.bitrate) })}` : ''}</div>
          </div>
        </div>

        <div className="det-cols">
          <Block title={t0('overlays.details.tags')}>
            <Row k={t0('overlays.details.artist')} v={t.artist} />
            <Row k={t0('overlays.details.albumArtist')} v={t.albumArtist || '—'} />
            <Row k={t0('overlays.details.album')} v={t.album} />
            <Row k={t0('overlays.details.year')} v={t.year ?? '—'} mono />
            <Row k={t0('overlays.details.genre')} v={t.genre || '—'} />
            <Row k={t0('overlays.details.trackDisc')} v={`${t.trackNo ?? '—'} / ${t.discNo ?? '—'}`} mono />
          </Block>
          <Block title={t0('overlays.details.sound')}>
            <Row k={t0('overlays.details.codec')} v={t.codec} mono />
            <Row k={t0('overlays.details.sampleRate')} v={t.sampleRate ? t0('common.unit.hz', { v: fmtNum(t.sampleRate) }) : '—'} mono />
            <Row k={t0('overlays.details.bitDepth')} v={t.bitDepth ? t0('common.unit.bit', { v: String(t.bitDepth) }) : '—'} mono />
            <Row k={t0('overlays.details.channels')} v={t.channels} mono />
            <Row k={t0('overlays.details.bitrate')} v={t.bitrate ? t0('common.unit.kbps', { v: String(t.bitrate) }) : '—'} mono />
            <Row k={t0('overlays.details.duration')} v={formatTime(t.duration)} mono />
            {t.cueStart !== undefined && <Row k="CUE" v={`${formatTime(t.cueStart)} – ${formatTime(t.cueEnd ?? t.cueStart + t.duration)}`} mono />}
          </Block>
          <Block title="ReplayGain">
            <Row k={t0('overlays.details.rgTrack')} v={fmtDb(t.rgTrackGain)} mono />
            <Row k={t0('overlays.details.rgTrackPeak')} v={fmtPeak(t.rgTrackPeak)} mono />
            <Row k={t0('overlays.details.album')} v={fmtDb(t.rgAlbumGain)} mono />
            <Row k={t0('overlays.details.rgAlbumPeak')} v={fmtPeak(t.rgAlbumPeak)} mono />
          </Block>
          <Block title={t0('overlays.details.stats')}>
            <Row k={t0('overlays.details.plays')} v={t.playCount} mono />
            <Row k={t0('overlays.details.lastPlayed')} v={fmtWhen(t.lastPlayed)} mono />
            <Row k={t0('overlays.details.added')} v={fmtWhen(t.addedAt)} mono />
            {details && <Row k={t0('overlays.details.modified')} v={fmtWhen(details.modifiedAt)} mono />}
            {details && <Row k={t0('overlays.details.size')} v={fmtSize(details.fileSize)} mono />}
          </Block>
        </div>

        {!spotify && (
          <Block title={t0('overlays.details.file')}>
            <div className="det-path mono">{t.path}</div>
            <div className="set-btns">
              <button className="btn btn-sm" onClick={() => void api.revealInExplorer(t.path).catch(() => {})}><Icon name="folder" size={14} />{t0('overlays.details.reveal')}</button>
              <button className="btn btn-sm" onClick={() => void copy(t.path)}>{t0('overlays.details.copyPath')}</button>
            </div>
          </Block>
        )}

        {!spotify && (
          <Block title={`${t0('overlays.details.allTags')}${details ? ` · ${tags.length}` : ''}`}>
            {failed ? <FailureNotice text={t0('common.failure.load', { topic: t0('overlays.details.loadTopic') })} retry={() => setAttempt((n) => n + 1)} />
              : !details ? <div className="muted">{t0('common.state.loading')}</div> : !tags.length ? <div className="muted">{t0('overlays.details.noTags')}</div> : (
              <table className="det-tags">
                <tbody>
                  {tags.map(([k, vs]) => <tr key={k}><td className="mono">{k}</td><td>{vs.join(' · ') || '—'}</td></tr>)}
                </tbody>
              </table>
            )}
          </Block>
        )}
      </div>
    </OverlayFrame>
  );
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return <section className="det-block"><div className="label">{title}</div>{children}</section>;
}
function Row({ k, v, mono }: { k: string; v: ReactNode; mono?: boolean }) {
  return <div className="det-row"><span className="muted">{k}</span><span className={`ellipsis ${mono ? 'mono' : ''}`} style={{ userSelect: 'text' }}>{v}</span></div>;
}
