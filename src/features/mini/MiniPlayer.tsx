/**
 * Mini player (DESIGN_BRIEF §3.11): 400 px card. In Tauri the backend resizes the window to the card
 * (title bar = drag region); in the browser the card is centered on the dotted background.
 */
import { memo } from 'react';
import { isTauri } from '@/api';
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
import { upNextIndices } from '@/features/nowplaying/QueueTab';
import '@/features/transport/transport.css';
import './mini.css';

export function MiniPlayer() {
  const trackId = usePlayer((s) => s.trackId);
  const t = useLibrary((s) => (trackId != null ? s.tracks.get(trackId) : undefined));
  return (
    <div className={`mini-stage ${isTauri ? 'tauri' : ''}`}>
      <div className="mini-wrap">
        <div className="mini-card surface">
          <div className="mini-bar" data-tauri-drag-region>
            <span className="mini-mark display" data-tauri-drag-region>RIFF<span className="mini-slash"> //</span></span>
            <button className="icon-btn mini-expand" title="Развернуть (Ctrl M)" onClick={() => runCommand('view.mini')}><Icon name="expand" size={15} /></button>
          </div>
          <div className="mini-body">
            <div className="mini-head">
              <div className="mini-cover">
                <Cover coverKey={t?.coverKey ?? null} size={64} artist={t?.artist} album={t?.album ?? 'Riff'} year={t?.year} />
              </div>
              <div className="mini-meta">
                <div className="mini-title ellipsis">{t?.title ?? 'Ничего не играет'}</div>
                <div className="mini-sub ellipsis">{t ? `${t.artist} — ${t.album}` : '—'}</div>
                <div className="mini-vu"><Viz kind="vuh" /></div>
              </div>
            </div>
            <Waveform className="mini-wave" />
            <div className="mini-times mono">
              <TimeText />
              <span>{t ? formatBadge(t) : ''}</span>
              <TimeText kind="duration" />
            </div>
            <PlayControls variant="mini" />
          </div>
          <UpNext />
        </div>
        {!isTauri && <div className="mini-hint mono">Мини-плеер поверх окон · кнопка ⤢ возвращает полный вид</div>}
      </div>
    </div>
  );
}

const UpNext = memo(function UpNext() {
  const nextId = usePlayer((s) => {
    if (s.queue.length) return s.queue[0];
    if (s.shuffle) return null;
    const i = upNextIndices(s, 1)[0];
    return i != null ? s.context!.trackIds[i] : null;
  });
  const shuffle = usePlayer((s) => s.shuffle && !s.queue.length);
  const t = useLibrary((s) => (nextId != null ? s.tracks.get(nextId) : undefined));
  return (
    <div className="mini-next ellipsis">
      Далее: <span className="mini-next-name">{t ? `${t.artist} — ${t.title}` : shuffle ? 'случайный трек' : '—'}</span>
    </div>
  );
});
