/**
 * Mini player (DESIGN_BRIEF §3.11): a self-contained 400×330 card. In Tauri the backend turns the window into a
 * frameless always-on-top 400×330 window and the card fills it; in the browser the card is centered on the
 * dotted background at the same size.
 *
 *   [cover 104 poster] [state kicker / title (2 lines) / artist / album · year / format ……… ♥]     (⤢ on hover)
 *   [36-band spectrum ………………………………………………………………………… | L/R VU]
 *   [waveform seek]  0:42 ……………………… 3:36
 *   [shuffle  prev  PLAY  next  repeat]
 *   Далее: …
 *
 * Window drag: pointer-down on any passive part (not buttons / sliders / waveform) starts a native window
 * drag (`startDragging`), double-click on a passive part returns to the full window.
 * Volume: the mini player has no slider — the mouse wheel anywhere over the card changes the volume by 5 %,
 * and the kicker line shows «Громкость 72 %» for a second.
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { isTauri } from '@/api';
import { runCommand } from '@/commands/registry';
import { Cover } from '@/components/Cover';
import { Icon } from '@/components/Icon';
import { useT, type Key } from '@/i18n';
import { artistTitle, formatBadge } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { PlayControls } from '@/features/transport/Controls';
import { TimeText } from '@/features/transport/TimeText';
import { Waveform } from '@/features/transport/Waveform';
import { LoveButton } from '@/features/transport/LoveButton';
import { Viz } from '@/features/nowplaying/Viz';
import { headFromQueue, nextNote, type NextNote } from '@/features/nowplaying/upNext';
import { wheelVolume } from '@/features/transport/volumeStep';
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

  // Wheel over the card = volume ±5 % (non-passive listener: the stage must not scroll); brief readout in the kicker.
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

  return (
    <div className={`mini-stage ${isTauri ? 'tauri' : ''}`}>
      <div className="mini-wrap">
        <div ref={cardRef} className="mini-card surface" onMouseDown={onMouseDown} title={isTauri ? undefined : t('player.mini.cardTip')}>
          <button className="icon-btn mini-expand" title={t('player.mini.expandTip')} aria-label={t('player.mini.expand')} onClick={expand}>
            <Icon name="expand" size={15} />
          </button>
          <div className="mini-head">
            <div className="mini-cover">
              <Cover coverKey={trk?.coverKey ?? null} size={104} artist={trk?.artist} album={trk?.album ?? 'Riff'} year={trk?.year} />
            </div>
            <div className="mini-meta">
              <div className={`label mini-kicker ${status === 'playing' || volShown != null ? 'on' : ''}`} aria-live="polite">{volShown != null ? t(muted ? 'player.volume.labelMuted' : 'player.mini.volume', { v: t('common.unit.percent', { v: String(volShown) }) }) : trk ? t(STATUS[status]) : 'Riff //'}</div>
              <div className="mini-title" title={trk?.title}>{trk?.title ?? t('player.mini.nothing')}</div>
              <div className="mini-artist ellipsis">{trk?.artist ?? t('player.mini.pick')}</div>
              {trk && <div className="mini-album ellipsis">{trk.album}{trk.year ? ` · ${trk.year}` : ''}</div>}
              {trk && (
                <div className="mini-fmt-row">
                  <span className="mini-fmt mono ellipsis">{formatBadge(trk)}</span>
                  <LoveButton className="mini-love" size={14} />
                </div>
              )}
            </div>
          </div>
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
        </div>
        {!isTauri && <div className="mini-hint mono">{t('player.mini.hint')}</div>}
      </div>
    </div>
  );
}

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
