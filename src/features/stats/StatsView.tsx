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
import { memo, useLayoutEffect, useMemo, useState } from 'react';
import { api } from '@/api';
import type { HistoryStats, StatsEntry, StatsRange } from '@/api/types';
import { openAlbum, playTracks } from '@/actions';
import { Cover } from '@/components/Cover';
import { Icon } from '@/components/Icon';
import { Segment } from '@/features/overlays/shared';
import { fmtDate, fmtNum, t, useT } from '@/i18n';
import { tn } from '@/i18n/nodes';
import type { Key } from '@/i18n';
import { useLibrary } from '@/store/library';
import { latestRequest } from '@/lib/latestRequest';
import { useSettings } from '@/store/settings';
import { toast, useUi } from '@/store/ui';
import { setHistoryEnabled, useHistorySync } from './actions';
import { HistorySyncNotice } from './HistorySyncNotice';
import { counterStats } from './counters';
import { formatListen, heatLevel, heatPeak, hourSpan, peakText, shares, weekdays } from './format';
import './stats.css';

const RANGE_KEYS: StatsRange[] = ['week', 'month', 'year', 'all'];
const RANGE_LABEL = { week: 'stats.range.week', month: 'stats.range.month', year: 'stats.range.year', all: 'stats.range.all' } satisfies Record<StatsRange, Key>;
const RANGE_TEXT = { week: 'stats.rangeText.week', month: 'stats.rangeText.month', year: 'stats.rangeText.year', all: 'stats.rangeText.all' } satisfies Record<StatsRange, Key>;
/** Rows shown per top list (the backend sends up to 10). */
const TOP = 8;

// Survive view switches: the last range and the last answers (shown instantly while a fresh one loads).
let lastRange: StatsRange = 'month';
const cache = new Map<StatsRange, HistoryStats>();

const n = (v: number) => fmtNum(v);

export function StatsView() {
  const t = useT();
  const [range, setRange] = useState<StatsRange>(lastRange);
  const [stats, setStats] = useState<HistoryStats | null>(() => cache.get(lastRange) ?? null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(latestRequest, []);
  const enabled = useSettings((s) => s.historyEnabled);
  const syncFailed = useHistorySync((s) => s.failed);
  const version = useLibrary((s) => s.version);

  useLayoutEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const current = request.start();
      setError(false);
      setLoading(true);
      try {
        const s = await api.historyStats(range);
        if (!current()) return;
        cache.set(range, s);
        setStats(s);
        setLoading(false);
      } catch (e) {
        if (!current()) return;
        console.warn('history stats', e);
        setError(true);
        setLoading(false);
      }
    };
    const hit = cache.get(range); if (hit) setStats(hit);
    void load();
    // a play was recorded / history cleared: other ranges are stale too
    const un = api.on('history:changed', () => {
      cache.clear();
      request.invalidate();
      clearTimeout(timer);
      timer = setTimeout(() => void load(), 300);
    });
    return () => { request.invalidate(); clearTimeout(timer); un(); };
  }, [range, version, attempt, request]);

  const pick = (r: StatsRange) => { if (r !== range) { request.invalidate(); lastRange = r; setRange(r); } };
  const stale = !error && stats != null && stats.range !== range;
  const since = !error && stats?.firstPlayAt ? fmtDate(stats.firstPlayAt, { day: 'numeric', month: 'long', year: 'numeric' }) : null;

  return (
    <div className="st" data-loading={loading || undefined}>
      <div className="st-head">
        <div className="st-head-l">
          <div className="st-head-top">
            <button className="btn btn-sm st-back" onClick={() => useSettings.getState().set({ view: 'playlist' })} title={t('common.action.back')}>
              <Icon name="chevronLeft" size={14} />{t('header.tabs.playlists')}
            </button>
            <span className="label">{t('stats.label')}</span>
          </div>
          <h1 className="h1 st-h1">{t('stats.title')}</h1>
          <div className="st-meta">{since ? t('stats.since', { date: since }) : t('stats.historyTitle')}</div>
        </div>
        <div className="st-range"><Segment label={t('stats.period')} value={range} options={RANGE_KEYS.map((r) => [r, t(RANGE_LABEL[r])] as [StatsRange, string])} onChange={pick} /></div>
      </div>

      <HistorySyncNotice className="st-note" />
      {!enabled && !syncFailed && (
        <div className="st-note">
          <span>{t('stats.disabledNote')}</span>
          <button className="btn btn-sm" onClick={() => setHistoryEnabled(true)}>{t('stats.enable')}</button>
        </div>
      )}
      {stale && <div className="st-meta" role="status">{t('stats.stalePeriod', { period: t(RANGE_LABEL[stats.range]) })}</div>}
      {error ? (
        <div className="st-empty" role="alert">
          <div className="st-empty-t display">{t('stats.loadFailed')}</div>
          <button className="btn btn-sm" onClick={() => setAttempt((n) => n + 1)}>{t('common.action.retry')}</button>
        </div>
      ) : !stats ? <div className="st-empty st-meta" role="status">{t('common.state.loading')}</div> : (
        <div className="st-results" data-stale={stale || undefined} inert={stale}>
          {stats.totalPlays === 0 ? <EmptyHistory enabled={syncFailed ? null : enabled} /> : stats.plays === 0 ? (
            <div className="st-empty">
              <div className="st-empty-t display">{t('stats.nothingInRange')}</div>
              <div className="st-empty-d">{t('stats.pickLonger')}</div>
            </div>
          ) : <Body stats={stats} />}
        </div>
      )}
    </div>
  );
}

/**
 * No history rows at all. Two cases: a new library (nothing was ever played → a plain invitation), or the play
 * counters are older than the history — the upgrade to 0.2, or a cleared history. Then the page is not blank: it
 * says where the history starts and shows what the counters know (totals + tops; listened time is an estimate).
 */
function EmptyHistory({ enabled }: { enabled: boolean | null }) {
  const t = useT();
  const version = useLibrary((s) => s.version), statsVersion = useLibrary((s) => s.statsVersion);
  const c = useMemo(() => { const l = useLibrary.getState(); return counterStats(l.tracks.values(), l.albums, TOP); }, [version, statsVersion]);
  const rule = t('stats.empty.rule');
  if (!c.plays) {
    return (
      <div className="st-empty" data-history="none">
        <div className="st-empty-t display">{t('stats.empty.title')}</div>
        {enabled !== null && <div className="st-empty-d">{t(enabled ? 'stats.empty.descOn' : 'stats.empty.descOff', { rule })}</div>}
      </div>
    );
  }
  return (
    <>
      <div className="st-start" data-history="counters">
        <div className="st-start-t display">{t('stats.start.title')}</div>
        {enabled !== null && <div className="st-start-d">{t(enabled ? 'stats.start.descOn' : 'stats.start.descOff', { rule })}</div>}
      </div>
      <div className="st-tiles st-tiles-5">
        <Tile n={n(c.plays)} l={t('stats.word.plays', { n: c.plays })} title={t('stats.tile.countersHint')} />
        <Tile n={`≈ ${formatListen(c.seconds)}`} l={t('stats.tile.listened')} title={t('stats.tile.estimateHint')} />
        <Tile n={n(c.tracks)} l={t('stats.word.tracks', { n: c.tracks })} />
        <Tile n={n(c.artists)} l={t('stats.word.artists', { n: c.artists })} />
        <Tile n={n(c.albums)} l={t('stats.word.albums', { n: c.albums })} />
      </div>
      <div className="st-cols">
        <TopList kind="artist" title={t('stats.top.artists')} items={c.topArtists} approx />
        <TopList kind="album" title={t('stats.top.albums')} items={c.topAlbums} approx />
        <TopList kind="track" title={t('stats.top.tracks')} items={c.topTracks} approx />
      </div>
    </>
  );
}

const Body = memo(function Body({ stats }: { stats: HistoryStats }) {
  const t = useT();
  return (
    <>
      <div className="st-tiles">
        <Tile n={formatListen(stats.seconds)} l={t('stats.tile.listened')} />
        <Tile n={n(stats.plays)} l={t('stats.word.plays', { n: stats.plays })} />
        <Tile n={n(stats.tracks)} l={t('stats.word.tracks', { n: stats.tracks })} />
        <Tile n={n(stats.artists)} l={t('stats.word.artists', { n: stats.artists })} />
        <Tile n={n(stats.albums)} l={t('stats.word.albums', { n: stats.albums })} />
        <Tile n={n(stats.streak)} l={t('stats.word.streak', { n: stats.streak })} sub={stats.bestStreak > stats.streak ? t('stats.tile.best', { n: stats.bestStreak }) : stats.streak > 1 ? t('stats.tile.isBest') : undefined}
          title={t('stats.tile.streakHint')} />
      </div>

      <div className="st-cols">
        <TopList kind="artist" title={t('stats.top.artists')} items={stats.topArtists} />
        <TopList kind="album" title={t('stats.top.albums')} items={stats.topAlbums} />
        <TopList kind="track" title={t('stats.top.tracks')} items={stats.topTracks} />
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
      <div className="st-tile-l">{l}</div>
      {sub && <div className="st-tile-l st-tile-sub">{sub}</div>}
    </div>
  );
}

type Kind = 'artist' | 'album' | 'track';

function openEntry(kind: Kind, e: StatsEntry, all: StatsEntry[]) {
  const lib = useLibrary.getState();
  if (kind === 'track') {
    const ids = all.map((x) => x.trackId).filter((id): id is number => id != null && !!lib.tracks.get(id) && !lib.tracks.get(id)!.missing);
    const at = e.trackId != null ? ids.indexOf(e.trackId) : -1;
    if (at < 0) { toast(t('stats.toast.trackMissing')); return; }
    void playTracks(ids, at, 'stats', t('stats.topTracksContext'));
    return;
  }
  if (kind === 'artist' && lib.artists.some((a) => a.name === e.title)) {
    useSettings.getState().set({ view: 'library' });
    useUi.setState({ library: { artist: e.title, albumId: null } });
    return;
  }
  if (e.albumId != null && lib.albums.has(e.albumId)) openAlbum(e.albumId);
  else toast(kind === 'artist' ? t('stats.toast.artistGone') : t('stats.toast.albumGone'));
}

const HINT = { artist: 'stats.hint.artist', album: 'stats.hint.album', track: 'stats.hint.track' } satisfies Record<Kind, Key>;

/** `approx`: the times are estimates from play counters (no history yet) → shown with «≈». */
const TopList = memo(function TopList({ kind, title, items, approx }: { kind: Kind; title: string; items: StatsEntry[]; approx?: boolean }) {
  const t = useT();
  const time = (sec: number) => (approx ? `≈ ${formatListen(sec)}` : formatListen(sec));
  const rows = items.slice(0, TOP);
  const max = rows[0]?.plays || 1;
  return (
    <section className="st-sec">
      <div className="label">{title}</div>
      <div className="st-list">
        {rows.map((e, i) => (
          <button key={`${e.title}\u001f${e.subtitle}\u001f${e.trackId ?? e.albumId ?? i}`} className="st-row" title={t(HINT[kind])}
            onClick={() => openEntry(kind, e, rows)}
            onContextMenu={(ev) => {
              if (kind === 'track' && e.trackId != null) { ev.preventDefault(); useUi.setState({ menu: { kind: 'tracks', trackIds: [e.trackId], x: ev.clientX, y: ev.clientY } }); }
              else if (kind === 'album' && e.albumId != null && useLibrary.getState().albums.has(e.albumId)) { ev.preventDefault(); useUi.setState({ menu: { kind: 'album', albumId: e.albumId, x: ev.clientX, y: ev.clientY } }); }
              else if (kind === 'artist' && useLibrary.getState().artists.some((a) => a.name === e.title)) { ev.preventDefault(); useUi.setState({ menu: { kind: 'artist', artist: e.title, x: ev.clientX, y: ev.clientY } }); }
            }}>
            <span className="st-rank mono">{i + 1}</span>
            <Cover className="st-cover" coverKey={e.coverKey} size={36} album={kind === 'artist' ? '' : kind === 'album' ? e.title : e.subtitle} artist={kind === 'artist' ? e.title : e.subtitle} />
            <span className="st-text">
              <span className="st-title ellipsis">{e.title || '—'}</span>
              {kind !== 'artist' && <span className="st-subtitle ellipsis">{e.subtitle}</span>}
              <span className="st-track" aria-hidden><i className="st-bar" style={{ transform: `scaleX(${Math.max(0.02, e.plays / max)})` }} /></span>
            </span>
            <span className="st-num mono">
              <span>{n(e.plays)}</span>
              <span className="st-num-t">{'· '}{time(e.seconds)}</span>
            </span>
          </button>
        ))}
      </div>
    </section>
  );
});

const HOURS = Array.from({ length: 24 }, (_, h) => h);

const Heat = memo(function Heat({ heat }: { heat: number[] }) {
  const t = useT();
  const days = weekdays();
  const max = Math.max(0, ...heat);
  const peak = heatPeak(heat);
  return (
    <section className="st-sec">
      <div className="label">{t('stats.heat.title')}</div>
      <div className="st-heat" role="img" aria-label={peak ? t('stats.heat.peak', { peak: peakText(peak) }) : t('stats.heat.none')}>
        {days.map((d, di) => (
          <div key={d} className="st-heat-row">
            <span className="st-heat-day mono">{d}</span>
            {HOURS.map((h) => {
              const v = heat[di * 24 + h] ?? 0;
              return <i key={h} className="st-cell" style={v > 0 ? { opacity: heatLevel(v, max) } : undefined} data-on={v > 0 || undefined} title={v > 0 ? t('stats.heat.cell', { day: d, span: hourSpan(h), time: formatListen(v) }) : undefined} />;
            })}
          </div>
        ))}
        <div className="st-heat-row st-heat-axis mono" aria-hidden>
          <span className="st-heat-day" />
          {HOURS.map((h) => <span key={h}>{h % 6 === 0 ? String(h).padStart(2, '0') : ''}</span>)}
        </div>
      </div>
      {peak && <div className="st-hint">{tn(t('stats.heat.peak', { peak: '{peak}' }), { peak: <span className="st-strong">{peakText(peak)}</span> })}</div>}
    </section>
  );
});

const Quality = memo(function Quality({ stats }: { stats: HistoryStats }) {
  const t = useT();
  const pct = (v: number) => t('common.unit.percent', { v: String(v) });
  const [hi, ll, ly] = shares([stats.hiresSeconds, stats.losslessSeconds, stats.lossySeconds]);
  const codecs = stats.codecs.slice(0, 5);
  const top = codecs[0]?.seconds || 1;
  return (
    <section className="st-sec">
      <div className="label">{t('stats.quality.title')}</div>
      <div className="st-q" role="img" aria-label={`Hi-Res ${pct(hi)}, lossless ${pct(ll)}, lossy ${pct(ly)}`}>
        {hi > 0 && <i className="st-q-hi" style={{ flexGrow: hi }} />}
        {ll > 0 && <i className="st-q-ll" style={{ flexGrow: ll }} />}
        {ly > 0 && <i className="st-q-ly" style={{ flexGrow: ly }} />}
      </div>
      <div className="st-legend mono">
        <span><i className="st-dot st-q-hi" />Hi-Res {pct(hi)}</span>
        <span><i className="st-dot st-q-ll" />Lossless {pct(ll)}</span>
        <span><i className="st-dot st-q-ly" />Lossy {pct(ly)}</span>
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
  const t = useT();
  const parts = [
    t('common.count.tracks', { n: stats.newTracks }),
    t('common.count.albums', { n: stats.newAlbums }),
    t('common.count.artists', { n: stats.newArtists }),
  ];
  const range = t(RANGE_TEXT[stats.range]);
  return (
    <section className="st-sec">
      <div className="label">{t('stats.fresh.title')}</div>
      {stats.newTracks === 0 ? <div className="st-hint">{t('stats.fresh.none', { range })}</div> : (
        <>
          <div className="st-hint">{tn(t('stats.fresh.first', { range }), { parts: <span className="st-strong mono">{parts.join(' · ')}</span> })}</div>
          {stats.newAlbumList.length > 0 && (
            <div className="st-fresh">
              {stats.newAlbumList.map((e) => (
                <button key={e.albumId ?? e.title} className="st-fresh-item" title={`${e.title} — ${e.subtitle}`} onClick={() => openEntry('album', e, [])}
                  onContextMenu={(ev) => { if (e.albumId != null && useLibrary.getState().albums.has(e.albumId)) { ev.preventDefault(); useUi.setState({ menu: { kind: 'album', albumId: e.albumId, x: ev.clientX, y: ev.clientY } }); } }}>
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
