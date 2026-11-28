/**
 * Transport bar, 78 px (DESIGN_BRIEF §3.7):
 *   [shuffle prev PLAY next repeat] [cover 46?] [title · artist ……… 1:23 / 3:36 / waveform] [badge] [mute + volume]
 * Fast-changing values (time, waveform progress) are written from rAF — this component renders only on
 * track/status/layout changes.
 */
import { memo } from 'react';
import { goToPlaying } from '@/actions';
import { runCommand } from '@/commands/registry';
import { Cover } from '@/components/Cover';
import { Icon } from '@/components/Icon';
import { useLayout } from '@/hooks/useLayout';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { PlayControls } from './Controls';
import { FormatBadge } from './FormatBadge';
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
      <PlayControls shuffleRepeat={L.showShuffleRepeat} />
      {L.transportCover && track && (
        <button className="tr-cover" title="Перейти к играющему (Ctrl J)" onClick={goToPlaying}>
          <Cover coverKey={track.coverKey} size={46} artist={track.artist} album={track.album} year={track.year} />
        </button>
      )}
      <div className="tr-center">
        <div className="tr-line">
          {track ? (
            <button className="tr-title ellipsis" title="Перейти к играющему (Ctrl J)" onClick={goToPlaying}>
              <span className="tr-name">{track.title}</span><span className="muted">{SEP}{track.artist}</span>
            </button>
          ) : (
            <span className="tr-title ellipsis muted">Ничего не играет</span>
          )}
          <StopAfterIndicator />
          <div className="tr-time mono"><TimeText className="tr-pos" /> / <TimeText kind="duration" /></div>
        </div>
        <Waveform className="tr-wave" />
      </div>
      {L.showBadge && track && <FormatBadge track={track} />}
      {L.showVolume && <Volume />}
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
