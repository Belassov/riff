/**
 * Transport bar, 78 px (DESIGN_BRIEF §3.7):
 *   [shuffle prev PLAY next repeat] [cover 46?] [title · artist ……… 1:23 / 3:36 / waveform] [badge] [mute + volume]
 * Fast-changing values (time, waveform progress) are written from rAF — this component renders only on
 * track/status/layout changes.
 */
import { memo, useEffect, useRef } from 'react';
import { goToPlaying } from '@/actions';
import { runCommand } from '@/commands/registry';
import { Cover } from '@/components/Cover';
import { Icon } from '@/components/Icon';
import { useLayout } from '@/hooks/useLayout';
import { HpChip } from '@/features/headphones/HpChip';
import { openNpFull } from '@/features/nowplaying-full/store';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { PlayControls } from './Controls';
import { sleepLeftText, useSleep } from './sleep';
import { openSleepMenu, openTimeMenu } from './timeMenu';
import { FormatBadge } from './FormatBadge';
import { PlayerErrorBar } from './PlayerErrorBar';
import { TimeText } from './TimeText';
import { Volume } from './Volume';
import { Waveform } from './Waveform';
import './transport.css';

const SEP = '  ·  ';

export function Transport() {
  const L = useLayout();
  const trackId = usePlayer((s) => s.trackId);
  const track = useLibrary((s) => (trackId != null ? s.tracks.get(trackId) : undefined));
  return (
    <footer className="tr">
      <PlayerErrorBar />
      <PlayControls shuffleRepeat={L.showShuffleRepeat} />
      {L.transportCover && track && (
        <button key={track.coverKey ?? `ph:${track.albumId}`} className="tr-cover" title="Перейти к играющему (Ctrl J) · двойной клик — на весь экран (F11)" onClick={goToPlaying} onDoubleClick={openNpFull}>
          <Cover coverKey={track.coverKey} size={46} artist={track.artist} album={track.album} year={track.year} />
        </button>
      )}
      <div className="tr-center">
        <div className="tr-line">
          {track ? (
            <button key={track.id} className="tr-title ellipsis" title="Перейти к играющему (Ctrl J)" onClick={goToPlaying}>
              <span className="tr-name">{track.title}</span><span className="muted">{SEP}{track.artist}</span>
            </button>
          ) : (
            <span className="tr-title ellipsis muted">Ничего не играет</span>
          )}
          <StopAfterIndicator />
          <SleepIndicator />
          <HpChip />
          <div className="tr-time mono" title="Правый клик — время, стоп после текущего, таймер сна" onContextMenu={(e) => { e.preventDefault(); openTimeMenu(e); }}>
            <TimeText className="tr-pos" /><span className="tr-dur"> / <TimeText kind="duration" /></span>
          </div>
        </div>
        <Waveform className="tr-wave" />
      </div>
      {L.showBadge && track && <FormatBadge track={track} />}
      <Volume compact={!L.showVolume} />
    </footer>
  );
}

const StopAfterIndicator = memo(function StopAfterIndicator() {
  const on = usePlayer((s) => s.stopAfterCurrent);
  if (!on) return null;
  return (
    <button className="tr-stopafter mono" title="Остановлюсь после этого трека — нажмите, чтобы отменить (Ctrl Shift S)" onClick={() => runCommand('player.stopAfter')}>
      <Icon name="timer" size={13} /><span className="tr-stopafter-text">СТОП</span>
    </button>
  );
});

/** Sleep-timer chip with a countdown written through a ref once per second (no React renders). */
const SleepIndicator = memo(function SleepIndicator() {
  const on = useSleep((s) => s.endsAt != null);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!on) return;
    const write = () => { if (ref.current) ref.current.textContent = sleepLeftText(); };
    write();
    const id = setInterval(write, 1000);
    return () => clearInterval(id);
  }, [on]);
  if (!on) return null;
  return (
    <button className="tr-sleep mono" title="Таймер сна: пауза с плавным затуханием — нажмите, чтобы продлить или выключить" aria-haspopup="menu"
      onClick={(e) => openSleepMenu(e.currentTarget)}>
      <Icon name="moon" size={12} /><span ref={ref} className="tr-sleep-left" />
    </button>
  );
});
