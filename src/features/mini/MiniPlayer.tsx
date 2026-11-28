/**
 * Mini player (DESIGN_BRIEF §3.11): a self-contained 400×330 card. In Tauri the backend turns the window into a
 * frameless always-on-top 400×330 window and the card fills it; in the browser the card is centered on the
 * dotted background at the same size.
 *
 *   [cover 104 poster] [state kicker / title (2 lines) / artist / album · year / format]     (⤢ on hover)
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
import { api, isTauri } from '@/api';
import { runCommand } from '@/commands/registry';
import { Cover } from '@/components/Cover';
import { Icon } from '@/components/Icon';
import { formatBadge } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { PlayControls } from '@/features/transport/Controls';
import { TimeText } from '@/features/transport/TimeText';
import { Waveform } from '@/features/transport/Waveform';
import { Viz } from '@/features/nowplaying/Viz';
import { upNextIndices } from '@/features/nowplaying/upNext';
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

const STATUS = { playing: 'Сейчас играет', paused: 'Пауза', stopped: 'Остановлено' } as const;

export function MiniPlayer() {
  const trackId = usePlayer((s) => s.trackId);
  const status = usePlayer((s) => s.status);
  const t = useLibrary((s) => (trackId != null ? s.tracks.get(trackId) : undefined));

  // Wheel over the card = volume ±5 % (non-passive listener: the stage must not scroll); brief readout in the kicker.
  const cardRef = useRef<HTMLDivElement>(null);
  const [volShown, setVolShown] = useState<number | null>(null);
  useEffect(() => {
    const el = cardRef.current; if (!el) return;
    let hide: ReturnType<typeof setTimeout> | undefined;
    const onWheel = (e: WheelEvent) => {
      if (!e.deltaY || e.ctrlKey) return;
      e.preventDefault();
      const v = Math.max(0, Math.min(1, Math.round((usePlayer.getState().volume + (e.deltaY < 0 ? 0.05 : -0.05)) * 100) / 100));
      void api.setVolume(v);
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
        <div ref={cardRef} className="mini-card surface" onMouseDown={onMouseDown} title={isTauri ? undefined : 'Двойной клик — полный вид · колесо — громкость'}>
          <button className="icon-btn mini-expand" title="Полный вид (Ctrl M) · двойной клик по плееру" aria-label="Полный вид" onClick={expand}>
            <Icon name="expand" size={15} />
          </button>
          <div className="mini-head">
            <div className="mini-cover">
              <Cover coverKey={t?.coverKey ?? null} size={104} artist={t?.artist} album={t?.album ?? 'Riff'} year={t?.year} />
            </div>
            <div className="mini-meta">
              <div className={`label mini-kicker ${status === 'playing' || volShown != null ? 'on' : ''}`} aria-live="polite">{volShown != null ? `Громкость ${volShown} %` : t ? STATUS[status] : 'Riff //'}</div>
              <div className="mini-title" title={t?.title}>{t?.title ?? 'Ничего не играет'}</div>
              <div className="mini-artist ellipsis">{t?.artist ?? 'Выберите трек в полном виде'}</div>
              {t && <div className="mini-album ellipsis">{t.album}{t.year ? ` · ${t.year}` : ''}</div>}
              {t && <div className="mini-fmt mono">{formatBadge(t)}</div>}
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
        {!isTauri && <div className="mini-hint mono">Мини-плеер 400×330 поверх окон · перетаскивание за любое место · двойной клик или ⤢ — полный вид</div>}
      </div>
    </div>
  );
}

const UpNext = memo(function UpNext() {
  const nextId = usePlayer((s) => {
    if (s.queue.length) return s.queue[0];
    if (s.shuffle || s.repeat === 'one') return null;
    const i = upNextIndices(s, 1)[0];
    return i != null ? s.context!.trackIds[i] : null;
  });
  const note = usePlayer((s) => (s.queue.length ? null : s.repeat === 'one' ? 'этот же трек (повтор)' : s.shuffle ? 'случайный трек' : null));
  const fromQueue = usePlayer((s) => s.queue.length > 0);
  const t = useLibrary((s) => (nextId != null ? s.tracks.get(nextId) : undefined));
  return (
    <div className="mini-next ellipsis">
      <span className="label mini-next-label">{fromQueue ? 'Очередь' : 'Далее'}</span>
      <span className="mini-next-name">{t ? `${t.artist} — ${t.title}` : note ?? '—'}</span>
    </div>
  );
});
