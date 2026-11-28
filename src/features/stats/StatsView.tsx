/**
 * «Статистика» — listening statistics page (main-area view, settings.view = 'stats'; no header tab:
 * opened from the palette command `view.stats`, the sidebar footer link or Settings → Библиотека).
 *
 * Data: `api.historyStats(range)` — SQL aggregates computed and cached in the backend; this page
 * only renders them (pure CSS charts: bars are scaled <i>, the heat strip is a CSS grid). It
 * re-fetches on `history:changed` (a play was recorded / history cleared) and when the library
 * changes. Nothing here updates per frame.
 * Clicks: artist → library filtered by the artist, album → album page, track → plays the top list.
 */
import { memo, useEffect, useState } from 'react';
import { api } from '@/api';
import type { HistoryStats, StatsEntry, StatsRange } from '@/api/types';
import { openAlbum, playTracks } from '@/actions';
import { Cover } from '@/components/Cover';
import { Segment } from '@/features/overlays/shared';
import { plural } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { useSettings } from '@/store/settings';
import { toast, useUi } from '@/store/ui';
import { setHistoryEnabled } from './actions';
import { formatListen, heatLevel, heatPeak, hourSpan, peakText, shares, WEEKDAYS } from './format';
import './stats.css';

const RANGES: Array<[StatsRange, string]> = [['week', '7 дней'], ['month', '30 дней'], ['year', 'Год'], ['all', 'Всё время']];
const RANGE_TEXT: Record<StatsRange, string> = { week: 'за последние 7 дней', month: 'за последние 30 дней', year: 'за последний год', all: 'за всё время' };
/** Rows shown per top list (the backend sends up to 10). */
const TOP = 8;

// Survive view switches: the last range and the last answers (shown instantly while a fresh one loads).
let lastRange: StatsRange = 'month';
const cache = new Map<StatsRange, HistoryStats>();

const n = (v: number) => v.toLocaleString('ru-RU');

export function StatsView() {
  const [range, setRange] = useState<StatsRange>(lastRange);
  const [stats, setStats] = useState<HistoryStats | null>(() => cache.get(lastRange) ?? null);
  const [error, setError] = useState<string | null>(null);
  const enabled = useSettings((s) => s.historyEnabled);
  const version = useLibrary((s) => s.version);

  useEffect(() => {
    let live = true; let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => api.historyStats(range).then(
      (s) => { if (!live) return; cache.set(range, s); setStats(s); setError(null); },
      (e) => { if (live) setError(String(e)); },
    );
    const hit = cache.get(range); if (hit) setStats(hit);
    void load();
    // a play was recorded / history cleared: other ranges are stale too
    const un = api.on('history:changed', () => { cache.clear(); clearTimeout(timer); timer = setTimeout(() => void load(), 300); });
    return () => { live = false; clearTimeout(timer); un(); };
  }, [range, version]);

  const pick = (r: StatsRange) => { lastRange = r; setRange(r); };
  const loading = !stats || stats.range !== range;
  const since = stats?.firstPlayAt ? new Date(stats.firstPlayAt).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }) : null;

  return (
    <div className="st" data-loading={loading || undefined}>
      <div className="st-head">
        <div className="st-head-l">
          <span className="label">Прослушивания</span>
          <h1 className="h1 st-h1">Статистика</h1>
          <div className="st-meta">{since ? `История ведётся с ${since}` : 'История прослушиваний'}</div>
        </div>
        <div className="st-range"><Segment label="Период" value={range} options={RANGES} onChange={pick} /></div>
      </div>

      {!enabled && (
        <div className="st-note">
          <span>История выключена — новые прослушивания не записываются.</span>
          <button className="btn btn-sm" onClick={() => setHistoryEnabled(true)}>Включить</button>
        </div>
      )}
      {error && !stats && <div className="st-empty"><div className="st-empty-t display">Не удалось загрузить статистику</div><div className="st-empty-d mono">{error}</div></div>}
      {stats && (stats.totalPlays === 0 ? <EmptyHistory enabled={enabled} /> : stats.plays === 0 ? (
        <div className="st-empty">
          <div className="st-empty-t display">{stats.range === range ? 'За этот период ничего не слушали' : 'Загрузка…'}</div>
          <div className="st-empty-d">Выберите период побольше — история есть.</div>
        </div>
      ) : <Body stats={stats} />)}
    </div>
  );
}

function EmptyHistory({ enabled }: { enabled: boolean }) {
  return (
    <div className="st-empty">
      <div className="st-empty-t display">Истории пока нет</div>
      <div className="st-empty-d">
        Riff записывает прослушивание, когда трек прозвучал хотя бы наполовину (или дольше четырёх минут).
        {enabled ? ' Послушайте что-нибудь — здесь появятся топы, время и привычки.' : ' Сейчас история выключена.'}
      </div>
    </div>
  );
}

const Body = memo(function Body({ stats }: { stats: HistoryStats }) {
  return (
    <>
      <div className="st-tiles">
        <Tile n={formatListen(stats.seconds)} l="прослушано" />
        <Tile n={n(stats.plays)} l={plural(stats.plays, ['прослушивание', 'прослушивания', 'прослушиваний'])} />
        <Tile n={n(stats.tracks)} l={plural(stats.tracks, ['трек', 'трека', 'треков'])} />
        <Tile n={n(stats.artists)} l={plural(stats.artists, ['исполнитель', 'исполнителя', 'исполнителей'])} />
        <Tile n={n(stats.albums)} l={plural(stats.albums, ['альбом', 'альбома', 'альбомов'])} />
        <Tile n={n(stats.streak)} l={`${plural(stats.streak, ['день', 'дня', 'дней'])} подряд`} sub={stats.bestStreak > stats.streak ? `рекорд ${n(stats.bestStreak)}` : stats.streak > 1 ? 'это рекорд' : undefined}
          title="Сколько дней подряд (до сегодня или вчера) звучала музыка" />
      </div>

      <div className="st-cols">
        <TopList kind="artist" title="Исполнители" items={stats.topArtists} />
        <TopList kind="album" title="Альбомы" items={stats.topAlbums} />
        <TopList kind="track" title="Треки" items={stats.topTracks} />
      </div>

      <div className="st-cols st-cols-2">
        <Heat heat={stats.heat} />
        <Quality stats={stats} />
      </div>

      {stats.range !== 'all' && <Fresh stats={stats} />}
    </>
  );
});

function Tile({ n: num, l, sub, title }: { n: string; l: string; sub?: string; title?: string }) {
  return (
    <div className="st-tile" title={title}>
      <div className="st-tile-n mono">{num}</div>
      <div className="st-tile-l">{l}{sub && <span className="st-tile-sub mono"> · {sub}</span>}</div>
    </div>
  );
}

type Kind = 'artist' | 'album' | 'track';

function openEntry(kind: Kind, e: StatsEntry, all: StatsEntry[]) {
  const lib = useLibrary.getState();
  if (kind === 'track') {
    const ids = all.map((x) => x.trackId).filter((id): id is number => id != null && !!lib.tracks.get(id) && !lib.tracks.get(id)!.missing);
    const at = e.trackId != null ? ids.indexOf(e.trackId) : -1;
    if (at < 0) { toast('Файл этого трека не найден'); return; }
    void playTracks(ids, at, 'stats', 'Топ треков');
    return;
  }
  if (kind === 'artist' && lib.artists.some((a) => a.name === e.title)) {
    useSettings.getState().set({ view: 'library' });
    useUi.setState({ library: { artist: e.title, albumId: null } });
    return;
  }
  if (e.albumId != null && lib.albums.has(e.albumId)) openAlbum(e.albumId);
  else toast(kind === 'artist' ? 'Этого исполнителя сейчас нет в библиотеке' : 'Этого альбома сейчас нет в библиотеке');
}

const HINT: Record<Kind, string> = { artist: 'Открыть исполнителя в библиотеке', album: 'Открыть альбом', track: 'Слушать топ с этого трека' };

const TopList = memo(function TopList({ kind, title, items }: { kind: Kind; title: string; items: StatsEntry[] }) {
  const rows = items.slice(0, TOP);
  const max = rows[0]?.plays || 1;
  return (
    <section className="st-sec">
      <div className="label">{title}</div>
      <div className="st-list">
        {rows.map((e, i) => (
          <button key={`${e.title}\u001f${e.subtitle}\u001f${e.trackId ?? e.albumId ?? i}`} className="st-row" title={HINT[kind]}
            onClick={() => openEntry(kind, e, rows)}
            onContextMenu={(ev) => {
              if (kind === 'track' && e.trackId != null) { ev.preventDefault(); useUi.setState({ menu: { kind: 'tracks', trackIds: [e.trackId], x: ev.clientX, y: ev.clientY } }); }
              else if (kind === 'album' && e.albumId != null && useLibrary.getState().albums.has(e.albumId)) { ev.preventDefault(); useUi.setState({ menu: { kind: 'album', albumId: e.albumId, x: ev.clientX, y: ev.clientY } }); }
            }}>
            <span className="st-rank mono">{i + 1}</span>
            <Cover className="st-cover" coverKey={e.coverKey} size={36} album={kind === 'artist' ? '' : kind === 'album' ? e.title : e.subtitle} artist={kind === 'artist' ? e.title : e.subtitle} />
            <span className="st-text">
              <span className="st-title ellipsis">{e.title || '—'}</span>
              <span className="st-subtitle ellipsis">{kind === 'artist' ? formatListen(e.seconds) : e.subtitle}</span>
            </span>
            <span className="st-num mono">
              <span>{n(e.plays)}</span>
              {kind !== 'artist' && <span className="st-num-t">{formatListen(e.seconds)}</span>}
            </span>
            <i className="st-bar" style={{ transform: `scaleX(${Math.max(0.02, e.plays / max)})` }} aria-hidden />
          </button>
        ))}
      </div>
    </section>
  );
});

const HOURS = Array.from({ length: 24 }, (_, h) => h);

const Heat = memo(function Heat({ heat }: { heat: number[] }) {
  const max = Math.max(0, ...heat);
  const peak = heatPeak(heat);
  return (
    <section className="st-sec">
      <div className="label">Когда слушаю</div>
      <div className="st-heat" role="img" aria-label={peak ? `Больше всего музыки: ${peakText(peak)}` : 'Нет данных'}>
        {WEEKDAYS.map((d, di) => (
          <div key={d} className="st-heat-row">
            <span className="st-heat-day mono">{d}</span>
            {HOURS.map((h) => {
              const v = heat[di * 24 + h] ?? 0;
              return <i key={h} className="st-cell" style={v > 0 ? { opacity: heatLevel(v, max) } : undefined} data-on={v > 0 || undefined} title={v > 0 ? `${d}, ${hourSpan(h)} — ${formatListen(v)}` : undefined} />;
            })}
          </div>
        ))}
        <div className="st-heat-row st-heat-axis mono" aria-hidden>
          <span className="st-heat-day" />
          {HOURS.map((h) => <span key={h}>{h % 6 === 0 ? String(h).padStart(2, '0') : ''}</span>)}
        </div>
      </div>
      {peak && <div className="st-hint">Больше всего музыки: <span className="st-strong">{peakText(peak)}</span></div>}
    </section>
  );
});

const Quality = memo(function Quality({ stats }: { stats: HistoryStats }) {
  const [hi, ll, ly] = shares([stats.hiresSeconds, stats.losslessSeconds, stats.lossySeconds]);
  const codecs = stats.codecs.slice(0, 5);
  const top = codecs[0]?.seconds || 1;
  return (
    <section className="st-sec">
      <div className="label">Качество звука</div>
      <div className="st-q" role="img" aria-label={`Hi-Res ${hi}%, lossless ${ll}%, lossy ${ly}%`}>
        {hi > 0 && <i className="st-q-hi" style={{ flexGrow: hi }} />}
        {ll > 0 && <i className="st-q-ll" style={{ flexGrow: ll }} />}
        {ly > 0 && <i className="st-q-ly" style={{ flexGrow: ly }} />}
      </div>
      <div className="st-legend mono">
        <span><i className="st-dot st-q-hi" />Hi-Res {hi}%</span>
        <span><i className="st-dot st-q-ll" />Lossless {ll}%</span>
        <span><i className="st-dot st-q-ly" />Lossy {ly}%</span>
      </div>
      <div className="st-codecs">
        {codecs.map((c) => (
          <div key={c.codec} className="st-codec">
            <span className="mono">{c.codec}</span>
            <div className="st-codec-bar"><i style={{ transform: `scaleX(${Math.max(0.01, c.seconds / top)})` }} /></div>
            <span className="mono muted">{formatListen(c.seconds)}</span>
          </div>
        ))}
      </div>
    </section>
  );
});

const Fresh = memo(function Fresh({ stats }: { stats: HistoryStats }) {
  const parts = [
    `${n(stats.newTracks)} ${plural(stats.newTracks, ['трек', 'трека', 'треков'])}`,
    `${n(stats.newAlbums)} ${plural(stats.newAlbums, ['альбом', 'альбома', 'альбомов'])}`,
    `${n(stats.newArtists)} ${plural(stats.newArtists, ['исполнитель', 'исполнителя', 'исполнителей'])}`,
  ];
  return (
    <section className="st-sec">
      <div className="label">Новое за период</div>
      {stats.newTracks === 0 ? <div className="st-hint">Ничего нового — {RANGE_TEXT[stats.range]} звучало только знакомое.</div> : (
        <>
          <div className="st-hint">Впервые прозвучало {RANGE_TEXT[stats.range]}: <span className="st-strong mono">{parts.join(' · ')}</span></div>
          {stats.newAlbumList.length > 0 && (
            <div className="st-fresh">
              {stats.newAlbumList.map((e) => (
                <button key={e.albumId ?? e.title} className="st-fresh-item" title={`${e.title} — ${e.subtitle}`} onClick={() => openEntry('album', e, [])}>
                  <Cover className="st-fresh-cover" coverKey={e.coverKey} size={96} album={e.title} artist={e.subtitle} fluid />
                  <span className="st-title ellipsis">{e.title}</span>
                  <span className="st-subtitle ellipsis">{e.subtitle}</span>
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
});
