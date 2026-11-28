/**
 * Fullscreen «Сейчас играет» (F11 / `view.nowPlaying` / double-click on the right-panel cover; Esc or F11 exits).
 *
 *   [clock?]                                                  [фон из обложки] [часы] [свернуть]   ← auto-hide
 *   [ big cover (crossfades) ]   KICKER · source
 *                                TITLE (display type, up to 3 lines)
 *                                artist / album · year / tech line
 *                                [ 72-bar spectrum ……………………… ] [VU]
 *   0:42 [ waveform seekbar with the beat pulse ……………………………………………………… ] 3:36
 *   [shuffle prev PLAY next repeat]  ← auto-hide                              ДАЛЕЕ: next 3
 *
 * Background: the theme's `--bg`; with «Фон из обложки» (settings.npCoverBg, default on — a deliberate exception
 * to the "no gradients" rule, this view only) a blurred cover thumbnail under a `--bg` wash, so text keeps its
 * contrast in both modes. No cover → plain `--bg`.
 * Idle 3 s while playing → cursor and buttons fade out (a DOM class, no React state); any input brings them back.
 * Perf: no per-frame React state — time, waveform, spectrum and VU are the usual rAF/canvas widgets.
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { api } from '@/api';
import type { Track, TrackId } from '@/api/types';
import { Cover } from '@/components/Cover';
import { Icon } from '@/components/Icon';
import { useWindowWidth } from '@/hooks/useLayout';
import { formatTech, formatTime } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';
import { upNextIndices } from '@/features/nowplaying/QueueTab';
import { Viz } from '@/features/nowplaying/Viz';
import { PlayControls } from '@/features/transport/Controls';
import { TimeText } from '@/features/transport/TimeText';
import { Waveform } from '@/features/transport/Waveform';
import '@/features/transport/transport.css';
import { closeNpFull } from './store';
import './npfull.css';

const IDLE_MS = 3000;
/** Spectrum bars in this view (interpolated from the engine's 36 bands). */
const BARS = 72;
const STATUS = { playing: 'Сейчас играет', paused: 'Пауза', stopped: 'Остановлено' } as const;

export function NowPlayingFull() {
  const rootRef = useRef<HTMLDivElement>(null);
  const trackId = usePlayer((s) => s.trackId);
  const t = useLibrary((s) => (trackId != null ? s.tracks.get(trackId) : undefined));
  const coverBg = useSettings((s) => s.npCoverBg);
  const clock = useSettings((s) => s.npClock);

  // Idle → hide cursor + buttons; Esc → exit (when no overlay / menu / dialog is on top).
  useEffect(() => {
    const el = rootRef.current!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sleep = () => { if (usePlayer.getState().status === 'playing' && !useUi.getState().overlay) el.classList.add('idle'); else arm(); };
    const arm = () => { clearTimeout(timer); timer = setTimeout(sleep, IDLE_MS); };
    const wake = () => { el.classList.remove('idle'); arm(); };
    const onKey = (e: KeyboardEvent) => {
      wake();
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const u = useUi.getState();
      if (u.menu || u.modal || u.overlay) return; // app.escape closes that layer first
      e.preventDefault(); e.stopPropagation();
      closeNpFull();
    };
    window.addEventListener('keydown', onKey, true);
    for (const ev of ['pointermove', 'pointerdown', 'wheel'] as const) el.addEventListener(ev, wake, { passive: true });
    const unPlayer = usePlayer.subscribe((n, p) => { if (n.status !== p.status) wake(); });
    el.focus({ preventScroll: true });
    arm();
    return () => {
      clearTimeout(timer); unPlayer();
      window.removeEventListener('keydown', onKey, true);
      for (const ev of ['pointermove', 'pointerdown', 'wheel'] as const) el.removeEventListener(ev, wake);
    };
  }, []);

  const set = useSettings.getState().set;
  return (
    <div className="npf" ref={rootRef} tabIndex={-1} role="region" aria-label="Сейчас играет — на весь экран">
      {coverBg && <Backdrop coverKey={t?.coverKey ?? null} />}
      <div className="npf-top">
        {clock ? <Clock /> : <span />}
        <div className="npf-tools npf-fade">
          <button className={`icon-btn ${coverBg ? 'on' : ''}`} aria-pressed={coverBg} title={coverBg ? 'Фон из обложки: вкл' : 'Фон из обложки: выкл'} onClick={() => set({ npCoverBg: !coverBg })}><Icon name="image" /></button>
          <button className={`icon-btn ${clock ? 'on' : ''}`} aria-pressed={clock} title={clock ? 'Часы: вкл' : 'Часы: выкл'} onClick={() => set({ npClock: !clock })}><Icon name="clock" /></button>
          <button className="icon-btn" title="Свернуть (Esc, F11)" aria-label="Свернуть" onClick={closeNpFull}><Icon name="shrink" /></button>
        </div>
      </div>

      <div className="npf-stage">
        <BigCover t={t} />
        <div className="npf-info">
          {t ? <Meta t={t} /> : (
            <div className="npf-meta">
              <div className="label npf-kicker">Riff //</div>
              <div className="npf-title">Ничего не играет</div>
              <div className="npf-album">Выберите трек в плейлисте — Esc вернёт в обычный вид.</div>
            </div>
          )}
          <div className="npf-viz">
            <div className="npf-spectrum"><Viz kind="spectrum" bars={BARS} /></div>
            <div className="npf-vu">
              <div className="npf-vu-canvas"><Viz kind="vu" /></div>
              <div className="npf-vu-lr mono"><span>L</span><span>R</span></div>
            </div>
          </div>
        </div>
      </div>

      <div className="npf-bottom">
        <div className="npf-seek">
          <TimeText className="npf-time npf-pos mono" />
          <Waveform className="npf-wave" />
          <span className="npf-time mono"><TimeText kind="duration" /></span>
        </div>
        <div className="npf-row">
          <div className="npf-fade"><PlayControls /></div>
          <UpNext />
        </div>
      </div>
    </div>
  );
}

/** Keeps the previous value mounted for one crossfade (`done` is called by the entering layer's animationend). */
function useCrossfade<T>(value: T, keyOf: (v: T) => string) {
  const [st, setSt] = useState<{ cur: T; prev: T | null }>({ cur: value, prev: null });
  if (keyOf(st.cur) !== keyOf(value)) setSt({ cur: value, prev: st.cur });
  else if (st.cur !== value) setSt({ cur: value, prev: st.prev }); // same key, fresher object
  const done = useCallback(() => setSt((s) => (s.prev === null ? s : { cur: s.cur, prev: null })), []);
  // Fallback when no animationend arrives (hidden tab, animation removed).
  useEffect(() => { if (st.prev === null) return; const id = setTimeout(done, 600); return () => clearTimeout(id); }, [st.prev, done]);
  return { cur: st.cur, prev: st.prev, done };
}

const coverId = (t: Track | undefined) => (t ? t.coverKey ?? `ph:${t.albumId}` : 'none');

/** Cover size bucket for the thumbnail request (CSS decides the real size: min(40vw, 58vh, 560px)). */
function useCoverSize() {
  const w = useWindowWidth();
  const px = Math.min(w * 0.72, window.innerHeight * 0.6, 560);
  return Math.max(160, Math.ceil(px / 80) * 80);
}

const BigCover = memo(function BigCover({ t }: { t: Track | undefined }) {
  const { cur, prev, done } = useCrossfade(t, coverId);
  const size = useCoverSize();
  const layer = (x: Track | undefined, cls: string, onEnd?: () => void) => (
    <div key={`${cls}:${coverId(x)}`} className={`npf-cover-layer ${cls}`} onAnimationEnd={onEnd}>
      {x ? <Cover fluid coverKey={x.coverKey} size={size} artist={x.artist} album={x.album} year={x.year} />
        : <div className="npf-cover-empty"><Icon name="music" size={56} /></div>}
    </div>
  );
  return (
    <div className="npf-cover" onDoubleClick={closeNpFull} title="Двойной клик — свернуть">
      {prev !== null && layer(prev, 'out')}
      {layer(cur, 'in', done)}
    </div>
  );
});

/** Blurred cover thumbnail under a `--bg` wash; crossfades with the track. Nothing when there is no cover image. */
const Backdrop = memo(function Backdrop({ coverKey }: { coverKey: string | null }) {
  const { cur, prev, done } = useCrossfade(coverKey, (k) => k ?? '');
  const [failed, setFailed] = useState<string | null>(null);
  const img = (k: string | null, cls: string, onEnd?: () => void) => {
    const src = k && k !== failed ? api.coverUrl(k, 96) : '';
    return src ? <img key={`${cls}:${k}`} className={cls} src={src} alt="" decoding="async" draggable={false} onError={() => setFailed(k)} onAnimationEnd={onEnd} />
      : <i key={`${cls}:none`} className={cls} onAnimationEnd={onEnd} />;
  };
  return <div className="npf-bg" aria-hidden>{prev !== null && img(prev, 'out')}{img(cur, 'in', done)}</div>;
});

const Meta = memo(function Meta({ t }: { t: Track }) {
  const status = usePlayer((s) => s.status);
  const source = usePlayer((s) => s.context?.sourceName ?? null);
  return (
    <div className="npf-meta" key={t.id}>
      <div className={`label npf-kicker ${status === 'playing' ? 'on' : ''}`}>{STATUS[status]}{source ? ` · ${source}` : ''}</div>
      <div className="npf-title" title={t.title}>{t.title}</div>
      <div className="npf-artist ellipsis" title={t.artist}>{t.artist}</div>
      <div className="npf-album ellipsis" title={t.album}>{t.album}{t.year ? ` · ${t.year}` : ''}</div>
      <div className="npf-tech mono ellipsis">{formatTech(t)}</div>
    </div>
  );
});

/** «Далее»: the next three tracks — the user queue first, then the play context. */
const UpNext = memo(function UpNext() {
  const ids = usePlayer(useShallow((s): TrackId[] => {
    const out = s.queue.slice(0, 3);
    if (out.length < 3 && !s.shuffle && s.repeat !== 'one' && s.context) {
      for (const i of upNextIndices(s, 3 - out.length)) out.push(s.context.trackIds[i]);
    }
    return out;
  }));
  const note = usePlayer((s) => (s.trackId == null ? null : s.repeat === 'one' ? 'этот трек сыграет снова' : s.shuffle && s.queue.length < 3 ? 'дальше — случайный трек' : null));
  if (!ids.length && !note) return <span />;
  return (
    <div className="npf-next">
      <div className="label npf-next-label">Далее</div>
      {ids.map((id, i) => <NextRow key={`${i}:${id}`} id={id} />)}
      {note && <div className="npf-next-row npf-next-note">{note}</div>}
    </div>
  );
});

const NextRow = memo(function NextRow({ id }: { id: TrackId }) {
  const t = useLibrary((s) => s.tracks.get(id));
  return (
    <div className="npf-next-row">
      <span className="ellipsis">{t ? <><b>{t.title}</b> — {t.artist}</> : '—'}</span>
      <span className="mono">{t ? formatTime(t.duration) : ''}</span>
    </div>
  );
});

/** HH:MM written through a ref (no React renders); ticks on the minute boundary. */
const Clock = memo(function Clock() {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let id: ReturnType<typeof setTimeout>;
    const write = () => {
      const d = new Date();
      if (ref.current) ref.current.textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      id = setTimeout(write, 60_000 - (d.getSeconds() * 1000 + d.getMilliseconds()) + 20);
    };
    write();
    return () => clearTimeout(id);
  }, []);
  return <span ref={ref} className="npf-clock mono" aria-label="Текущее время" />;
});
