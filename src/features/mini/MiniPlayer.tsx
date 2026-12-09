/**
 * Mini player (DESIGN_BRIEF §3.11): an always-on-top card with meters and a waveform, or a compact strip.
 * Both support native window dragging from passive areas, double-click to expand, and wheel volume.
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { api, isTauri } from '@/api';
import { cycleRepeat } from '@/actions';
import { runCommand } from '@/commands/registry';
import { Cover } from '@/components/Cover';
import { Icon } from '@/components/Icon';
import { useT, type Key } from '@/i18n';
import { addTick } from '@/lib/canvas';
import { artistTitle, formatBadge } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { getPosition, usePlayer } from '@/store/player';
import { MINI_VARIANTS, useSettings } from '@/store/settings';
import { useUi, type MenuItem } from '@/store/ui';
import { PlayControls } from '@/features/transport/Controls';
import { TimeText } from '@/features/transport/TimeText';
import { Waveform } from '@/features/transport/Waveform';
import { LoveButton } from '@/features/transport/LoveButton';
import { Viz } from '@/features/nowplaying/Viz';
import { headFromQueue, nextNote, type NextNote } from '@/features/nowplaying/upNext';
import { wheelVolume } from '@/features/transport/volumeStep';
import { MINI_SIZES } from './window';
import '@/features/transport/transport.css';
import './mini.css';

/** Elements that keep their own pointer behaviour (no window drag from them). */
const INTERACTIVE = 'button, a, input, select, textarea, [role="slider"], .wf, [data-no-drag]';

const expand = () => runCommand('view.mini');

let winMod: Promise<typeof import('@tauri-apps/api/window')> | null = null;
const startWindowDrag = () => {
  winMod ??= import('@tauri-apps/api/window');
  void winMod.then((m) => m.getCurrentWindow().startDragging()).catch(() => { /* not in Tauri / no permission */ });
};

const STATUS = { playing: 'player.status.playing', paused: 'player.status.paused', stopped: 'player.status.stopped' } as const satisfies Record<string, Key>;
const NOTE = { again: 'player.mini.sameTrack', stopAfter: 'player.mini.stopAfter' } as const satisfies Record<NextNote, Key>;

export function MiniPlayer() {
  const t = useT();
  const trackId = usePlayer((s) => s.trackId);
  const status = usePlayer((s) => s.status);
  const trk = useLibrary((s) => (trackId != null ? s.tracks.get(trackId) : undefined));
  const muted = usePlayer((s) => s.muted);
  const variant = useSettings((s) => s.miniVariant);
  const strip = variant === 'strip';
  const size = MINI_SIZES[variant];

  // Keep the wheel on volume across layouts, including over the progress line.
  const cardRef = useRef<HTMLDivElement>(null);
  const [volShown, setVolShown] = useState<number | null>(null);
  useEffect(() => {
    const el = cardRef.current; if (!el) return;
    let hide: ReturnType<typeof setTimeout> | undefined;
    const onWheel = (e: WheelEvent) => {
      if (!e.deltaY || e.ctrlKey) return;
      e.preventDefault();
      // volumeStep.ts: steps add up before the engine answers, touchpad slices make whole steps
      const v = wheelVolume(e); if (v == null) return;
      setVolShown(Math.round(v * 100));
      clearTimeout(hide); hide = setTimeout(() => setVolShown(null), 1100);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => { el.removeEventListener('wheel', onWheel); clearTimeout(hide); };
  }, []);

  // mousedown (not pointerdown) carries the click count: 2nd press of a double-click → expand instead of a drag.
  const onMouseDown = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0 || (e.target as Element).closest(INTERACTIVE)) return;
    if (e.detail >= 2) { e.preventDefault(); expand(); return; }
    if (isTauri) { e.preventDefault(); startWindowDrag(); }
  }, []);

  const onContextMenu = useCallback((e: React.MouseEvent) => {
    if ((e.target as Element).closest('button')) return;
    e.preventDefault();
    const ps = usePlayer.getState();
    const curVar = useSettings.getState().miniVariant;
    const items: MenuItem[] = [
      ...MINI_VARIANTS.map((v): MenuItem => ({
        label: t(`overlays.layout.miniVariant.${v}`),
        mark: curVar === v ? '✓' : undefined,
        run: () => useSettings.getState().set({ miniVariant: v }),
      })),
      { t: 'sep' },
      { label: t('overlays.menu.shuffle'), mark: ps.shuffle ? '✓' : undefined, run: () => void api.setShuffle(!ps.shuffle) },
      { label: t(ps.repeat === 'off' ? 'player.controls.repeatOff' : ps.repeat === 'all' ? 'player.controls.repeatAll' : 'player.controls.repeatOne'), run: () => void cycleRepeat() },
      { label: t('player.timeMenu.stopAfter'), mark: ps.stopAfterCurrent ? '✓' : undefined, run: () => void api.setStopAfterCurrent(!ps.stopAfterCurrent) },
      { t: 'sep' },
      { label: t('player.mini.expand'), hint: 'Ctrl M', run: expand },
    ];
    useUi.setState({ menu: { kind: 'custom', x: e.clientX, y: e.clientY, title: t('overlays.layout.miniPlayer'), items } });
  }, [t]);

  const volumeLabel = volShown == null ? null : t(muted ? 'player.volume.labelMuted' : 'player.mini.volume', { v: t('common.unit.percent', { v: String(volShown) }) });
  const artistLine = strip && volumeLabel ? volumeLabel : trk?.artist ?? t('player.mini.pick');

  return (
    <div className={`mini-stage ${isTauri ? 'tauri' : ''}`}>
      <div className="mini-wrap" style={isTauri ? undefined : { width: size.width }}>
        <div ref={cardRef} className={`mini-card surface${strip ? ' mini-strip' : ''}`} style={isTauri ? undefined : { height: size.height }}
          onMouseDown={onMouseDown} onContextMenu={onContextMenu} title={t('player.mini.cardTip')}>
          <button className="icon-btn mini-expand" title={t('player.mini.expandTip')} aria-label={t('player.mini.expand')} onClick={expand}>
            <Icon name="expand" size={15} />
          </button>
          <div className="mini-head">
            <div className="mini-cover">
              <Cover coverKey={trk?.coverKey ?? null} size={strip ? 64 : 104} artist={trk?.artist} album={trk?.album ?? 'Riff'} year={trk?.year} />
            </div>
            <div className="mini-meta">
              {!strip && <div className={`label mini-kicker ${status === 'playing' || volumeLabel ? 'on' : ''}`} aria-live="polite">{volumeLabel ?? (trk ? t(STATUS[status]) : 'Riff //')}</div>}
              <div className="mini-title-row">
                <div className="mini-title" title={trk?.title}>{trk?.title ?? t('player.mini.nothing')}</div>
                <LoveButton className="mini-love" size={16} />
              </div>
              <div className="mini-artist ellipsis" title={artistLine} aria-live={strip ? 'polite' : undefined}>{artistLine}</div>
              {!strip && trk && <div className="mini-album ellipsis">{trk.album}{trk.year ? ` · ${trk.year}` : ''}</div>}
              {!strip && trk && <span className="mini-fmt mono ellipsis">{formatBadge(trk)}</span>}
            </div>
          </div>
          {strip ? <>
            <PlayControls variant="mini" shuffleRepeat={false} />
            <StripProgress />
          </> : <>
            <div className="mini-viz">
              <div className="mini-spec"><Viz kind="spectrum" /></div>
              <div className="mini-vu"><Viz kind="vu" /></div>
            </div>
            <div className="mini-seek">
              <Waveform className="mini-wave" compact />
              <div className="mini-times mono"><TimeText className="mini-pos" /><TimeText kind="duration" /></div>
            </div>
            <PlayControls variant="mini" />
            <UpNext />
          </>}
        </div>
        {!isTauri && <div className="mini-hint mono">{t(strip ? 'player.mini.cardTip' : 'player.mini.hint')}</div>}
      </div>
    </div>
  );
}

const StripProgress = memo(function StripProgress() {
  const t = useT();
  const wrapRef = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLProgressElement>(null);
  const dragging = useRef(false);
  useEffect(() => {
    const bar = ref.current!;
    let stop: (() => void) | undefined;
    const draw = () => {
      if (dragging.current) return;
      const { duration } = usePlayer.getState();
      // A thousand steps keep changes under half a pixel across the strip.
      const value = duration > 0 ? Math.round(1000 * getPosition() / duration) : 0;
      if (bar.value !== value) bar.value = value;
    };
    const sync = () => {
      draw();
      const s = usePlayer.getState();
      if (s.status === 'playing' && !s.loading && s.duration > 0) stop ??= addTick(draw);
      else { stop?.(); stop = undefined; }
    };
    sync();
    const unsubscribe = usePlayer.subscribe(sync);
    return () => { unsubscribe(); stop?.(); };
  }, []);
  const fracAt = (clientX: number) => {
    const r = wrapRef.current!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width)));
  };
  const seekAt = (clientX: number, commit: boolean) => {
    const { duration } = usePlayer.getState();
    if (duration <= 0) return;
    const f = fracAt(clientX);
    if (ref.current) ref.current.value = Math.round(1000 * f);
    if (commit) void api.seek(f * duration);
  };
  return (
    <div ref={wrapRef} className="mini-prog-wrap" data-no-drag role="slider" aria-label={t('player.mini.progress')}
      onPointerDown={(e) => {
        if (e.button !== 0 || usePlayer.getState().duration <= 0) return;
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        dragging.current = true;
        seekAt(e.clientX, false);
      }}
      onPointerMove={(e) => { if (dragging.current) seekAt(e.clientX, false); }}
      onPointerUp={(e) => { if (!dragging.current) return; dragging.current = false; seekAt(e.clientX, true); }}
      onLostPointerCapture={() => { dragging.current = false; }}>
      <progress className="mini-progress" ref={ref} value={0} max={1000} aria-hidden />
    </div>
  );
});

const UpNext = memo(function UpNext() {
  const t = useT();
  // the engine's promise (`upNext`: queue first, then the real play order — shuffle too); stop-after-current and
  // repeat-one decide the end of this track before the queue does (engine `compute_next`) → their note instead
  const note = usePlayer(nextNote);
  const nextId = usePlayer((s) => (nextNote(s) ? null : s.upNext[0] ?? null));
  const fromQueue = usePlayer((s) => !nextNote(s) && headFromQueue(s));
  const trk = useLibrary((s) => (nextId != null ? s.tracks.get(nextId) : undefined));
  return (
    <div className="mini-next ellipsis">
      <span className="label mini-next-label">{fromQueue ? t('player.mini.queue') : t('player.mini.next')}</span>
      <span className="mini-next-name">{note ? t(NOTE[note]) : trk ? artistTitle(trk) : '—'}</span>
    </div>
  );
});
