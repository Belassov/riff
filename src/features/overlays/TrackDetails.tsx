/** Track properties (overlay 'details', `useUi().detailsTrackId`): fields, tech, ReplayGain, path, raw tags, stats, ♥. */
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '@/api';
import type { TrackDetails as Details } from '@/api/types';
import { openAlbum } from '@/actions';
import { Cover } from '@/components/Cover';
import { Icon } from '@/components/Icon';
import { formatBadge, formatTech, formatTime } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { closeOverlay, toast, useUi } from '@/store/ui';
import { CloseButton, OverlayFrame } from './shared';

const dt = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const fmtDate = (ms: number | null | undefined) => (ms ? dt.format(new Date(ms)) : '—');
const fmtDb = (v: number | null) => (v === null ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(2)} дБ`);
const fmtPeak = (v: number | null) => (v === null ? '—' : v.toFixed(6));
const fmtSize = (b: number) => (b >= 1 << 30 ? `${(b / (1 << 30)).toFixed(2)} ГБ` : `${(b / (1 << 20)).toFixed(1)} МБ`);

async function copy(text: string) {
  try { await navigator.clipboard.writeText(text); toast('Путь скопирован'); } catch { toast('Не удалось скопировать'); }
}

export function TrackDetails() {
  const id = useUi((s) => s.detailsTrackId);
  const track = useLibrary((s) => (id !== null ? s.tracks.get(id) : undefined));
  const [details, setDetails] = useState<Details | null>(null);
  useEffect(() => {
    setDetails(null); if (id === null) return;
    let live = true;
    void api.getTrackDetails(id).then((d) => live && setDetails(d)).catch(() => undefined);
    return () => { live = false; };
  }, [id]);
  useEffect(() => { if (id === null || (useLibrary.getState().loaded && !track)) closeOverlay(); }, [id, track]);
  if (!track) return null;
  const t = track;
  const tags = details ? Object.entries(details.tags).sort((a, b) => a[0].localeCompare(b[0])) : [];

  return (
    <OverlayFrame align="center" width={760} className="det" label="Свойства трека">
      <div className="ov-head">
        <div className="ov-title display">Свойства</div>
        <div className="ov-head-actions">
          <button className={`btn btn-sm ${t.loved ? 'det-loved' : ''}`} aria-pressed={t.loved} onClick={() => void api.setLoved(t.id, !t.loved)}>
            <Icon name={t.loved ? 'heartFill' : 'heart'} size={14} />{t.loved ? 'Любимое' : 'В любимые'}
          </button>
          <CloseButton />
        </div>
      </div>
      <div className="det-body">
        <div className="det-top">
          <Cover coverKey={t.coverKey} size={168} artist={t.albumArtist || t.artist} album={t.album} year={t.year} />
          <div className="det-main">
            <div className="label">{t.trackNo ? `Трек ${t.trackNo}` : 'Трек'}{t.discNo && t.discNo > 1 ? ` · диск ${t.discNo}` : ''} · {formatTime(t.duration)}</div>
            <h2 className="det-title display" data-autofocus tabIndex={-1}>{t.title}</h2>
            <div className="det-sub">{t.artist} — <button className="det-link" onClick={() => { closeOverlay(); openAlbum(t.albumId); }}>{t.album}</button>{t.year ? ` · ${t.year}` : ''}</div>
            <div className="det-badges">
              <span className="badge">{formatBadge(t)}</span>
              {t.missing && <span className="det-missing mono"><Icon name="warning" size={12} />файл не найден</span>}
            </div>
            <div className="mono muted det-tech">{formatTech(t)}{t.bitrate ? ` · ${t.bitrate} кбит/с` : ''}</div>
          </div>
        </div>

        <div className="det-cols">
          <Block title="Теги">
            <Row k="Исполнитель" v={t.artist} />
            <Row k="Исп. альбома" v={t.albumArtist || '—'} />
            <Row k="Альбом" v={t.album} />
            <Row k="Год" v={t.year ?? '—'} mono />
            <Row k="Жанр" v={t.genre || '—'} />
            <Row k="Трек / диск" v={`${t.trackNo ?? '—'} / ${t.discNo ?? '—'}`} mono />
          </Block>
          <Block title="Звук">
            <Row k="Кодек" v={t.codec} mono />
            <Row k="Частота" v={t.sampleRate ? `${t.sampleRate.toLocaleString('ru-RU')} Гц` : '—'} mono />
            <Row k="Разрядность" v={t.bitDepth ? `${t.bitDepth} бит` : '—'} mono />
            <Row k="Каналы" v={t.channels} mono />
            <Row k="Битрейт" v={t.bitrate ? `${t.bitrate} кбит/с` : '—'} mono />
            <Row k="Длительность" v={formatTime(t.duration)} mono />
            {t.cueStart !== undefined && <Row k="CUE" v={`${formatTime(t.cueStart)} – ${formatTime(t.cueEnd ?? t.cueStart + t.duration)}`} mono />}
          </Block>
          <Block title="ReplayGain">
            <Row k="Трек" v={fmtDb(t.rgTrackGain)} mono />
            <Row k="Пик трека" v={fmtPeak(t.rgTrackPeak)} mono />
            <Row k="Альбом" v={fmtDb(t.rgAlbumGain)} mono />
            <Row k="Пик альбома" v={fmtPeak(t.rgAlbumPeak)} mono />
          </Block>
          <Block title="Статистика">
            <Row k="Прослушиваний" v={t.playCount} mono />
            <Row k="Последнее" v={fmtDate(t.lastPlayed)} />
            <Row k="Добавлен" v={fmtDate(t.addedAt)} />
            {details && <Row k="Изменён" v={fmtDate(details.modifiedAt)} />}
            {details && <Row k="Размер" v={fmtSize(details.fileSize)} mono />}
          </Block>
        </div>

        <Block title="Файл">
          <div className="det-path mono">{t.path}</div>
          <div className="set-btns">
            <button className="btn btn-sm" onClick={() => void api.revealInExplorer(t.path)}><Icon name="folder" size={14} />Показать в Проводнике</button>
            <button className="btn btn-sm" onClick={() => void copy(t.path)}>Копировать путь</button>
          </div>
        </Block>

        <Block title={`Все теги${details ? ` · ${tags.length}` : ''}`}>
          {!details ? <div className="muted">Загрузка…</div> : !tags.length ? <div className="muted">Тегов нет</div> : (
            <table className="det-tags">
              <tbody>
                {tags.map(([k, vs]) => <tr key={k}><td className="mono">{k}</td><td>{vs.join(' · ') || '—'}</td></tr>)}
              </tbody>
            </table>
          )}
        </Block>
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
