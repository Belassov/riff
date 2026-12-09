/**
 * Transport bar, 78 px (DESIGN_BRIEF §3.7):
 *   [shuffle prev PLAY next repeat] [cover 46?] [title · artist ♥ ……… 1:23 / 3:36 / waveform] [badge] [mute + volume]
 * Title → the playing row, artist → the artist page, ♥ = `player.love` (L).
 * Fast-changing values (time, waveform progress) are written from rAF — this component renders only on
 * track/status/layout changes.
 */
import { memo, useEffect, useRef } from 'react';
import { goToPlaying, openArtist } from '@/actions';
import { runCommand } from '@/commands/registry';
import { Cover } from '@/components/Cover';
import { Icon } from '@/components/Icon';
import { useLayout } from '@/hooks/useLayout';
import { useT } from '@/i18n';
import { HpChip } from '@/features/headphones/HpChip';
import { openNpFull } from '@/features/nowplaying-full/store';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';
import { PlayControls } from './Controls';
import { sleepLeftText, useSleep } from './sleep';
import { openSleepMenu, openTimeMenu } from './timeMenu';
import { FormatBadge } from './FormatBadge';
import { LoveButton } from './LoveButton';
import { PlayerErrorBar } from './PlayerErrorBar';
import { TimeText } from './TimeText';
import { Volume } from './Volume';
import { Waveform } from './Waveform';
import './transport.css';

const SEP = '  ·  ';

export function Transport() {
  const t = useT();
  const L = useLayout();
  const trackId = usePlayer((s) => s.trackId);
  const track = useLibrary((s) => (trackId != null ? s.tracks.get(trackId) : undefined));
  // First run (no tracks, nothing loaded, no Spotify): the controls do nothing → dimmed and out of the tab order.
  const noLocal = useLibrary((s) => s.loaded && s.tracks.size === 0);
  const spotifyOn = useSettings((s) => s.spotifyEnabled);
  const idle = noLocal && trackId == null && !spotifyOn;
  const coverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(coverTimer.current), []);
  const onCoverClick = () => {
    clearTimeout(coverTimer.current);
    coverTimer.current = setTimeout(() => { coverTimer.current = undefined; goToPlaying(); }, 220);
  };
  const onCoverDbl = () => {
    clearTimeout(coverTimer.current);
    coverTimer.current = undefined;
    openNpFull();
  };
  const onTrackMenu = (e: React.MouseEvent) => {
    if (!track) return;
    e.preventDefault();
    useUi.setState({ menu: { kind: 'tracks', trackIds: [track.id], x: e.clientX, y: e.clientY } });
  };
  return (
    <footer className="tr" inert={idle || undefined} data-idle={idle || undefined}>
      <PlayerErrorBar />
      <PlayControls shuffleRepeat={L.showShuffleRepeat} disabled={idle} />
      {L.transportCover && L.width > 600 && track && (
        <button key={track.coverKey ?? `ph:${track.albumId}`} className="tr-cover" title={t('player.transport.coverTip')} onClick={onCoverClick} onDoubleClick={onCoverDbl} onContextMenu={onTrackMenu}>
          <Cover coverKey={track.coverKey} size={46} artist={track.artist} album={track.album} year={track.year} />
        </button>
      )}
      <div className="tr-center">
        <div className="tr-line">
          {track ? (
            // title → go to the playing row; artist → the library's artist page (round 6 #2)
            <div key={track.id} className="tr-title" onContextMenu={onTrackMenu}>
              <button className="tr-name np-link" title={t('player.transport.titleTip')} onClick={goToPlaying}>{track.title}</button>
              {track.artist && <>
                <span className="muted tr-sep">{SEP}</span>
                <button className="muted np-link tr-artist" data-artist-link title={t('player.transport.artistTip', { name: track.artist })} onClick={() => openArtist(track.artist)}>{track.artist}</button>
              </>}
              <LoveButton className="tr-love" size={14} />
            </div>
          ) : (
            <span className="tr-title ellipsis muted">{t('player.mini.nothing')}</span>
          )}
          <StopAfterIndicator />
          <SleepIndicator />
          <HpChip />
        </div>
        <div className="tr-time mono" title={t('player.transport.timeTip')} onContextMenu={(e) => { e.preventDefault(); openTimeMenu(e); }}>
          <TimeText className="tr-pos" /><span className="tr-dur"> / <TimeText kind="duration" /></span>
        </div>
        <Waveform className="tr-wave" />
      </div>
      {L.showBadge && track && <FormatBadge track={track} />}
      <Volume compact={!L.showVolume} />
    </footer>
  );
}

const StopAfterIndicator = memo(function StopAfterIndicator() {
  const t = useT();
  const on = usePlayer((s) => s.stopAfterCurrent);
  if (!on) return null;
  return (
    <button className="tr-stopafter mono" title={t('player.transport.stopAfterTip')} onClick={() => runCommand('player.stopAfter')}>
      <Icon name="timer" size={13} /><span className="tr-stopafter-text">{t('player.transport.stop')}</span>
    </button>
  );
});

/** Sleep-timer chip with a countdown written through a ref once per second (no React renders). */
const SleepIndicator = memo(function SleepIndicator() {
  const t = useT();
  const endsAt = useSleep((s) => s.endsAt);
  const afterAlbum = useSleep((s) => s.afterAlbum);
  const on = endsAt != null || afterAlbum;
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (endsAt == null) return;
    const write = () => { if (ref.current) ref.current.textContent = sleepLeftText(); };
    write();
    const id = setInterval(write, 1000);
    return () => clearInterval(id);
  }, [endsAt]);
  if (!on) return null;
  return (
    <button className="tr-sleep mono" title={afterAlbum ? t('player.sleep.afterAlbumHint') : t('player.transport.sleepTip')} aria-haspopup="menu"
      onClick={(e) => openSleepMenu(e.currentTarget)}>
      <Icon name="moon" size={12} />
      {afterAlbum ? <span className="tr-sleep-left">{t('player.sleep.albumShort')}</span> : <span ref={ref} className="tr-sleep-left" />}
    </button>
  );
});
