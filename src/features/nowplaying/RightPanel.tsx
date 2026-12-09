/**
 * Right panel «Сейчас играет» (DESIGN_BRIEF §3.6): cover · title / artist — album / tech line ·
 * spectrum + stereo VU (72 px) · queue count and duration / equalizer tabs · tab content (scroll).
 */
import { memo, useEffect, useMemo, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { goToPlaying, openAlbum, openArtist } from '@/actions';
import { LoveButton } from '@/features/transport/LoveButton';
import { Cover } from '@/components/Cover';
import { Icon } from '@/components/Icon';
import { useT } from '@/i18n';
import { formatTech } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { openOverlay, useUi } from '@/store/ui';
import { openNpFull } from '@/features/nowplaying-full/store';
import { EqTab } from './EqTab';
import { QueueTab } from './QueueTab';
import { clearQueue, shuffleQueue } from './queueActions';
import { canShuffleQueue } from './reorder';
import { queueSummary } from './queueSummary';
import { Viz } from './Viz';
import './nowplaying.css';

export function RightPanel() {
  const t = useT();
  const tab = useSettings((s) => s.rightTab);
  const showViz = useSettings((s) => s.panels.viz);
  const queue = usePlayer(useShallow((s) => s.queue));
  const version = useLibrary((s) => s.version);
  const summary = useMemo(() => queueSummary(queue, useLibrary.getState().tracks), [queue, version, t]);
  return (
    <div className="np">
      <div className="np-top">
        <NowPlayingInfo />
        {showViz && <PanelMeters />}
      </div>
      <div className="np-header">
        <div className="np-tabs" role="tablist" aria-label={t('player.np.panel')}>
          <button role="tab" aria-selected={tab === 'queue'} className={`tab np-tab ${tab === 'queue' ? 'active' : ''}`} onClick={() => useSettings.getState().set({ rightTab: 'queue' })}>
            {t('player.np.queue')}{summary && <span className="mono np-tab-n"> {summary}</span>}
          </button>
          <button role="tab" aria-selected={tab === 'eq'} className={`tab np-tab ${tab === 'eq' ? 'active' : ''}`} onClick={() => useSettings.getState().set({ rightTab: 'eq' })}>{t('player.np.eq')}</button>
        </div>
        {tab === 'queue' ? queue.length > 0 && (
          <div className="np-actions">
            <button className="np-action" title={t('player.queue.shuffle')} aria-label={t('player.queue.shuffle')} disabled={!canShuffleQueue(queue)} onClick={() => void shuffleQueue()}><Icon name="shuffle" size={16} /></button>
            <button className="np-action" title={t('player.np.clearTip')} onClick={() => void clearQueue()}>{t('player.np.clear')}</button>
          </div>
        ) : <button className="np-action" onClick={() => openOverlay('eq')}>{t('player.np.expand')}</button>}
      </div>
      <div className="np-body" key={tab}>{tab === 'queue' ? <QueueTab queue={queue} /> : <EqTab />}</div>
    </div>
  );
}

const PanelMeters = memo(function PanelMeters() {
  const t = useT();
  const status = usePlayer((s) => s.status);
  return (
    <div className="np-viz">
      {status === 'playing' ? <>
        <div className="np-spectrum"><Viz kind="spectrum" /></div>
        <div className="np-vu">
          <div className="np-vu-canvas"><Viz kind="vu" /></div>
          <div className="np-vu-lr mono"><span>L</span><span>R</span></div>
        </div>
      </> : <div className="np-spectrum np-viz-rest label">{t(status === 'paused' ? 'player.status.paused' : 'player.status.stopped')}</div>}
    </div>
  );
});

const NowPlayingInfo = memo(function NowPlayingInfo() {
  const tt = useT();
  const cover = useSettings((s) => s.panels.cover);
  // Quantize the large placeholder and thumbnail size while the splitter is dragged.
  const coverSize = useSettings((s) => s.panels.cover === 'big' ? Math.floor((s.rightWidth - 32) / 16) * 16 : 96);
  const trackId = usePlayer((s) => s.trackId);
  const t = useLibrary((s) => (trackId != null ? s.tracks.get(trackId) : undefined));
  const clickTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(clickTimer.current), []);
  if (!t) {
    return (
      <div className="np-info" data-cover={cover}>
        {cover !== 'off' && <div className="np-cover np-cover-empty"><Icon name="music" size={36} /></div>}
        <div className="np-meta">
          <div className="np-title ellipsis">{tt('player.mini.nothing')}</div>
          <div className="np-sub">{tt('player.np.startHint')}</div>
        </div>
      </div>
    );
  }
  const onCoverClick = () => {
    clearTimeout(clickTimer.current);
    clickTimer.current = setTimeout(() => { clickTimer.current = undefined; goToPlaying(); }, 220);
  };
  const onCoverDbl = () => {
    clearTimeout(clickTimer.current);
    clickTimer.current = undefined;
    openNpFull();
  };
  const onTrackMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    useUi.setState({ menu: { kind: 'tracks', trackIds: [t.id], x: e.clientX, y: e.clientY } });
  };
  return (
    <div className="np-info" data-cover={cover} onContextMenu={onTrackMenu}>
      {cover !== 'off' && (
        <button key={t.coverKey ?? `ph:${t.albumId}`} className="np-cover" title={tt('player.transport.coverTip')} onClick={onCoverClick} onDoubleClick={onCoverDbl}>
          <Cover fluid coverKey={t.coverKey} size={coverSize} artist={t.artist} album={t.album} year={t.year} />
        </button>
      )}
      <div className="np-meta" key={t.id}>
        <div className="np-title-line">
          <div className="np-title ellipsis" title={t.title}>{t.title}</div>
          <LoveButton className="np-love" size={16} />
        </div>
        {/* artist → artist page, album → album page (round 6 #2) */}
        <div className="np-sub np-sub-links">
          {t.artist &&<button className="np-link np-sub-artist" data-artist-link title={tt('player.transport.artistTip', { name: t.artist })} onClick={() => openArtist(t.artist)}>{t.artist}</button>}
          {t.artist && t.album && <span className="np-sub-sep"> — </span>}
          {t.album && (t.albumId > 0
            ? <button className="np-link np-sub-album" data-album-link title={tt('player.transport.albumTip', { name: t.album })} onClick={() => openAlbum(t.albumId)}>{t.album}</button>
            : <span className="ellipsis">{t.album}</span>)}
        </div>
        <div className="np-tech mono ellipsis">{formatTech(t)}</div>
      </div>
    </div>
  );
});
