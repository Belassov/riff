/**
 * Fullscreen «Сейчас играет» (F11 / `view.nowPlaying` / double-click on the right-panel cover; Esc or F11 exits).
 *
 *   [clock?]                                                  [фон из обложки] [часы] [свернуть]   ← auto-hide
 *   [ big cover (crossfades) ]   KICKER · source
 *                                TITLE (display type, up to 3 lines)
 *                                artist / album · year / tech line
 *                                [ spectrum …………………………… ] [VU]
 *   0:42 [ waveform seekbar with the beat pulse ……………………………………………………… ] 3:36
 *   [shuffle prev PLAY next repeat]  ← auto-hide                              ДАЛЕЕ: next 3
 *
 * Background (a deliberate exception to the "no gradients" rule, this view only; the image button cycles
 * живой → размытая обложка → цвет темы):
 *   - «Живой фон» (npCoverBg + npBgLive, default): LiveBackdrop.tsx — WebGL gradient in the cover's colours that
 *     flows and reacts to the music (npBgReact: off / soft / strong); no WebGL → the still blur below;
 *   - npCoverBg only: a blurred cover thumbnail under a `--bg` wash (text keeps its contrast in both modes);
 *   - off: the theme's `--bg`.
 * Bottom row: transport + volume (popover on narrow windows) on the left, «Далее» on the right.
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
import { useT, type Key } from '@/i18n';
import { artistTitle, formatTech, formatTime } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';
import { openAlbum, openArtist } from '@/actions';
import { addCurrentToPlaylist } from '@/features/listening/actions';
import { Viz } from '@/features/nowplaying/Viz';
import { PlayControls } from '@/features/transport/Controls';
import { TimeText } from '@/features/transport/TimeText';
import { Volume } from '@/features/transport/Volume';
import { volumeBy, volumeText, wheelVolume } from '@/features/transport/volumeStep';
import { Waveform } from '@/features/transport/Waveform';
import { LoveButton } from '@/features/transport/LoveButton';
import '@/features/transport/transport.css';
import { useContextName } from '@/features/nowplaying/contextName';
import { nextNote, type NextNote } from '@/features/nowplaying/upNext';
import { LiveBackdrop } from './LiveBackdrop';
import { STILL_COVER_SIZE, stillCoverRaster } from './stillBackdrop';
import { closeNpFull } from './store';
import './npfull.css';

const IDLE_MS = 3000;
const STATUS = { playing: 'player.status.playing', paused: 'player.status.paused', stopped: 'player.status.stopped' } as const satisfies Record<string, Key>;
const BG_LABEL = { live: 'player.npfull.bgLive', cover: 'player.npfull.bgCover', theme: 'player.npfull.bgTheme' } as const satisfies Record<string, Key>;
const REACT_ORDER = ['off', 'soft', 'strong'] as const;
const REACT_LABEL = { off: 'common.state.off', soft: 'overlays.layout.soft', strong: 'overlays.layout.strong' } as const satisfies Record<(typeof REACT_ORDER)[number], Key>;
const NOTE = { again: 'player.npfull.again', stopAfter: 'player.npfull.stopAfter' } as const satisfies Record<NextNote, Key>;

export function NowPlayingFull() {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const osdRef = useRef<HTMLDivElement>(null);
  const trackId = usePlayer((s) => s.trackId);
  const trk = useLibrary((s) => (trackId != null ? s.tracks.get(trackId) : undefined));
  const coverBg = useSettings((s) => s.npCoverBg);
  const liveBg = useSettings((s) => s.npBgLive);
  const bgReact = useSettings((s) => s.npBgReact);
  const clock = useSettings((s) => s.npClock);
  const narrow = useWindowWidth() < 700;
  // WebGL unavailable / context failed → the still blurred cover instead (for this view's lifetime).
  const [glFailed, setGlFailed] = useState(false);
  const onGlFail = useCallback(() => setGlFailed(true), []);
  const bg = !coverBg ? 'theme' : liveBg ? 'live' : 'cover';

  // Idle → hide cursor + buttons; Esc → exit (when no overlay / menu / dialog is on top).
  useEffect(() => {
    const el = rootRef.current!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sleep = () => { if (usePlayer.getState().status === 'playing' && !useUi.getState().overlay) el.classList.add('idle'); else arm(); };
    const arm = () => { clearTimeout(timer); timer = setTimeout(sleep, IDLE_MS); };
    const wake = () => { el.classList.remove('idle'); arm(); };
    // Volume from anywhere in this view (user request): wheel over the background, ↑ / ↓ keys; a short readout.
    // Steps go through volumeStep.ts (they add up before the engine answers; mute stays, the readout says so).
    let osdTimer: ReturnType<typeof setTimeout> | undefined;
    const showVolume = (v: number) => {
      const osd = osdRef.current; if (!osd) return;
      osd.textContent = volumeText(v);
      osd.classList.add('on'); clearTimeout(osdTimer); osdTimer = setTimeout(() => osd.classList.remove('on'), 1100);
    };
    const nudge = (d: number) => showVolume(volumeBy(d));
    const onKey = (e: KeyboardEvent) => {
      wake();
      if (e.defaultPrevented) return;
      const u = useUi.getState();
      if (u.menu || u.modal || u.overlay) return; // app.escape / the layer's own keys first
      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
        const tgt = e.target as HTMLElement | null;
        if (tgt?.closest('input, textarea, [role="slider"], select')) return; // the volume slider handles its own arrows
        e.preventDefault(); e.stopPropagation();
        nudge(e.key === 'ArrowUp' ? 0.05 : -0.05);
        return;
      }
      if (e.key !== 'Escape') return;
      // the narrow-window volume popover closes first (its own Esc handler runs after this window-capture one)
      if (el.querySelector('.tr-vol-pop')) return;
      e.preventDefault(); e.stopPropagation();
      closeNpFull();
    };
    const onWheel = (e: WheelEvent) => {
      if (!e.deltaY || e.ctrlKey) return;
      // the seekbar (wheel = seek), the volume slider and «Далее» keep their own wheel
      if ((e.target as HTMLElement | null)?.closest('.npf-wave, .tr-vol, .tr-vol-pop, .npf-next')) return;
      e.preventDefault();
      const v = wheelVolume(e); // touchpad slices add up to whole steps
      if (v != null) showVolume(v);
    };
    window.addEventListener('keydown', onKey, true);
    el.addEventListener('wheel', onWheel, { passive: false });
    for (const ev of ['pointermove', 'pointerdown', 'wheel'] as const) el.addEventListener(ev, wake, { passive: true });
    const unPlayer = usePlayer.subscribe((n, p) => { if (n.status !== p.status) wake(); });
    el.focus({ preventScroll: true });
    arm();
    return () => {
      clearTimeout(timer); clearTimeout(osdTimer); unPlayer();
      window.removeEventListener('keydown', onKey, true);
      el.removeEventListener('wheel', onWheel);
      for (const ev of ['pointermove', 'pointerdown', 'wheel'] as const) el.removeEventListener(ev, wake);
    };
  }, []);

  const set = useSettings.getState().set;
  return (
    <div className="npf" ref={rootRef} tabIndex={-1} role="region" aria-label={t('player.npfull.region')}>
      <div ref={osdRef} className="npf-osd mono" aria-live="polite" />
      {bg === 'live' && !glFailed ? (
        <div className="npf-bg live" aria-hidden><LiveBackdrop coverKey={trk?.coverKey ?? null} onFail={onGlFail} /></div>
      ) : bg !== 'theme' && <Backdrop coverKey={trk?.coverKey ?? null} />}
      <div className="npf-top">
        {clock ? <Clock /> : <span />}
        <div className="npf-tools npf-fade">
          <button className={`icon-btn ${coverBg ? 'on' : ''}`} aria-pressed={coverBg} title={t('player.npfull.bgTip', { mode: t(BG_LABEL[bg]) })}
            onClick={() => set(bg === 'live' ? { npBgLive: false } : bg === 'cover' ? { npCoverBg: false } : { npCoverBg: true, npBgLive: true })}><Icon name="image" /></button>
          {bg === 'live' && !glFailed && (
            <button className={`icon-btn ${bgReact !== 'off' ? 'on' : ''}`} aria-pressed={bgReact !== 'off'}
              title={t('player.npfull.reactTip', { mode: t(REACT_LABEL[bgReact]) })}
              onClick={() => set({ npBgReact: REACT_ORDER[(REACT_ORDER.indexOf(bgReact) + 1) % REACT_ORDER.length] })}><Icon name="wave" /></button>
          )}
          <button className={`icon-btn ${clock ? 'on' : ''}`} aria-pressed={clock} title={clock ? t('player.npfull.clockOn') : t('player.npfull.clockOff')} onClick={() => set({ npClock: !clock })}><Icon name="clock" /></button>
          <button className="icon-btn" title={t('player.npfull.collapseTip')} aria-label={t('player.npfull.collapse')} onClick={closeNpFull}><Icon name="shrink" /></button>
        </div>
      </div>

      <div className="npf-stage">
        <BigCover t={trk} />
        <div className="npf-info">
          {trk ? <Meta t={trk} /> : (
            <div className="npf-meta">
              <div className="label npf-kicker">Riff //</div>
              <div className="npf-title">{t('player.mini.nothing')}</div>
              <div className="npf-album">{t('player.npfull.empty')}</div>
            </div>
          )}
          <div className="npf-viz">
            <div className="npf-spectrum"><Viz kind="spectrum" showEmptyBands /></div>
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
          <div className="npf-fade npf-ctl"><PlayControls /><TrackActions /><Volume compact={narrow} /></div>
          <UpNext />
        </div>
      </div>
    </div>
  );
}

/** ♥ and «Добавить в плейлист» for the playing track (user request: both reachable without leaving fullscreen). */
const TrackActions = memo(function TrackActions() {
  const t = useT();
  const id = usePlayer((s) => s.trackId);
  if (id == null || id < 0) return null; // nothing playing / Spotify track (no library row)
  return (
    <div className="npf-acts">
      <LoveButton className="npf-love" />
      <button className="icon-btn" title={t('overlays.menu.addToPlaylist')} aria-label={t('overlays.menu.addToPlaylist')}
        onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); addCurrentToPlaylist({ x: r.left, y: r.top }); }}>
        <Icon name="plus" />
      </button>
    </div>
  );
});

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

const BigCover = memo(function BigCover({ t: trk }: { t: Track | undefined }) {
  const t = useT();
  const { cur, prev, done } = useCrossfade(trk, coverId);
  const size = useCoverSize();
  const layer = (x: Track | undefined, cls: string, onEnd?: () => void) => (
    <div key={`${cls}:${coverId(x)}`} className={`npf-cover-layer ${cls}`} onAnimationEnd={onEnd}>
      {x ? <Cover fluid coverKey={x.coverKey} size={size} artist={x.artist} album={x.album} year={x.year} />
        : <div className="npf-cover-empty"><Icon name="music" size={56} /></div>}
    </div>
  );
  return (
    <div className="npf-cover" onDoubleClick={closeNpFull} title={t('player.npfull.coverTip')}>
      {prev !== null && layer(prev, 'out')}
      {layer(cur, 'in', done)}
    </div>
  );
});

/** Blurred cover thumbnail under a `--bg` wash; crossfades with the track. Nothing when there is no cover image. */
const Backdrop = memo(function Backdrop({ coverKey }: { coverKey: string | null }) {
  const { cur, prev, done } = useCrossfade(coverKey, (k) => k ?? '');
  const layer = (k: string | null, cls: string, onEnd?: () => void) => k
    ? <StillCover key={`cover:${k}`} coverKey={k} className={cls} onAnimationEnd={onEnd} />
    : <i key="none" className={cls} onAnimationEnd={onEnd} />;
  return <div className="npf-bg" aria-hidden>{prev !== null && layer(prev, 'out')}{layer(cur, 'in', done)}</div>;
});

function StillCover({ coverKey, className, onAnimationEnd }: { coverKey: string; className: string; onAnimationEnd?: () => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    const src = api.coverUrl(coverKey, STILL_COVER_SIZE);
    if (!canvas || !ctx || !src) return;

    const image = new Image();
    image.decoding = 'async';
    let w = 0, h = 0;
    let loaded = false;
    const draw = () => {
      if (!loaded || !w || !h) return;
      const { width, height, blur, sx, sy, sw, sh } = stillCoverRaster(w, h, image.naturalWidth, image.naturalHeight);
      canvas.width = width;
      canvas.height = height;
      ctx.filter = `blur(${blur}px) saturate(1.2)`;
      ctx.drawImage(image, sx, sy, sw, sh, 0, 0, width, height);
      canvas.dataset.loaded = '';
    };
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (w === width && h === height) return;
      w = width;
      h = height;
      draw();
    });
    observer.observe(canvas);
    image.onload = () => {
      loaded = image.naturalWidth > 0 && image.naturalHeight > 0;
      draw();
    };
    image.src = src;
    return () => { observer.disconnect(); image.onload = null; };
  }, [coverKey]);

  return <canvas ref={ref} width={1} height={1} className={`npf-still ${className}`} onAnimationEnd={onAnimationEnd} />;
}

const Meta = memo(function Meta({ t: trk }: { t: Track }) {
  const t = useT();
  const status = usePlayer((s) => s.status);
  const source = useContextName();
  return (
    <div className="npf-meta" key={trk.id}>
      <div className={`label npf-kicker ${status === 'playing' ? 'on' : ''}`}>{t(STATUS[status])}{source ? ` · ${source}` : ''}</div>
      <div className="npf-title" title={trk.title}>{trk.title}</div>
      {/* artist → artist page, album → album page; leaving fullscreen on the way (round 6 #2) */}
      {trk.artist ? (
        <button className="npf-artist np-link" data-artist-link title={t('player.transport.artistTip', { name: trk.artist })}
          onClick={() => { closeNpFull(); openArtist(trk.artist); }}>{trk.artist}</button>
      ) : <div className="npf-artist" />}
      <div className="npf-album npf-album-line">
        {trk.albumId > 0 && trk.album ? (
          <button className="np-link npf-album-link" data-album-link title={t('player.transport.albumTip', { name: trk.album })}
            onClick={() => { closeNpFull(); openAlbum(trk.albumId); }}>{trk.album}</button>
        ) : <span className="ellipsis">{trk.album}</span>}
        {trk.year ? <span className="npf-year"> · {trk.year}</span> : null}
      </div>
      <div className="npf-tech mono ellipsis">{formatTech(trk)}</div>
    </div>
  );
});

/** «Далее»: the next three tracks — the user queue first, then the play context. */
const UpNext = memo(function UpNext() {
  const t = useT();
  // `upNext` is the engine's promise (queue first, then the real play order — shuffle included).
  // Stop-after-current / repeat-one: the promise is not what happens at the end of this track → a note instead.
  const note = usePlayer(nextNote);
  const ids = usePlayer(useShallow((s): TrackId[] => (nextNote(s) ? [] : (s.upNext ?? []).slice(0, 3))));
  if (!ids.length && !note) return <span />;
  return (
    <div className="npf-next">
      <div className="label npf-next-label">{t('player.mini.next')}</div>
      {ids.map((id, i) => <NextRow key={`${i}:${id}`} id={id} />)}
      {note && <div className="npf-next-row npf-next-note">{t(NOTE[note])}</div>}
    </div>
  );
});

const NextRow = memo(function NextRow({ id }: { id: TrackId }) {
  const t = useLibrary((s) => s.tracks.get(id));
  return (
    <div className="npf-next-row">
      <span className="ellipsis">{t ? <><b>{t.title || artistTitle(t)}</b>{t.artist ? ` — ${t.artist}` : ''}</> : '—'}</span>
      <span className="mono">{t ? formatTime(t.duration) : ''}</span>
    </div>
  );
});

/** HH:MM written through a ref (no React renders); ticks on the minute boundary. */
const Clock = memo(function Clock() {
  const t = useT();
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
  return <span ref={ref} className="npf-clock mono" aria-label={t('player.npfull.time')} />;
});
