/**
 * Right panel «Сейчас играет» (DESIGN_BRIEF §3.6): cover · title / artist — album / tech line ·
 * spectrum + stereo VU (72 px) · tabs «Очередь · N» / «Эквалайзер» + context action · tab content (scroll).
 */
import { memo } from 'react';
import { goToPlaying, openAlbum, openArtist } from '@/actions';
import { LoveButton } from '@/features/transport/LoveButton';
import { Cover } from '@/components/Cover';
import { Icon } from '@/components/Icon';
import { useT } from '@/i18n';
import { formatTech } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { openOverlay } from '@/store/ui';
import { openNpFull } from '@/features/nowplaying-full/store';
import { EqTab } from './EqTab';
import { QueueTab } from './QueueTab';
import { clearQueue } from './queueActions';
import { Viz } from './Viz';
import './nowplaying.css';

export function RightPanel() {
  const t = useT();
  const tab = useSettings((s) => s.rightTab);
  const showViz = useSettings((s) => s.panels.viz);
  const queueLen = usePlayer((s) => s.queue.length);
  return (
    <div className="np">
      <div className="np-top">
        <NowPlayingInfo />
        {showViz && (
          <div className="np-viz">
            <div className="np-spectrum"><Viz kind="spectrum" /></div>
            <div className="np-vu">
              <div className="np-vu-canvas"><Viz kind="vu" /></div>
              <div className="np-vu-lr mono"><span>L</span><span>R</span></div>
            </div>
          </div>
        )}
      </div>
      <div className="np-tabs" role="tablist" aria-label={t('player.np.panel')}>
        <button role="tab" aria-selected={tab === 'queue'} className={`tab np-tab ${tab === 'queue' ? 'active' : ''}`} onClick={() => useSettings.getState().set({ rightTab: 'queue' })}>
          {t('player.np.queue')}{queueLen ? <span className="mono np-tab-n"> · {queueLen}</span> : null}
        </button>
        <button role="tab" aria-selected={tab === 'eq'} className={`tab np-tab ${tab === 'eq' ? 'active' : ''}`} onClick={() => useSettings.getState().set({ rightTab: 'eq' })}>{t('player.np.eq')}</button>
        {tab === 'queue' ? (
          queueLen > 0 && <button className="np-action" title={t('player.np.clearTip')} onClick={() => void clearQueue()}>{t('player.np.clear')}</button>
        ) : (
          <button className="np-action" onClick={() => openOverlay('eq')}>{t('player.np.expand')}</button>
        )}
      </div>
      <div className="np-body" key={tab}>{tab === 'queue' ? <QueueTab /> : <EqTab />}</div>
    </div>
  );
}

const NowPlayingInfo = memo(function NowPlayingInfo() {
  const tt = useT();
  const showCover = useSettings((s) => s.panels.cover);
  // Thumbnail size in 32px steps: dragging the splitter must not request a new cover URL (and re-render) per pixel.
  const coverSize = useSettings((s) => Math.ceil((s.rightWidth - 32) / 32) * 32);
  const trackId = usePlayer((s) => s.trackId);
  const t = useLibrary((s) => (trackId != null ? s.tracks.get(trackId) : undefined));
  if (!t) {
    return (
      <>
        {showCover && <div className="np-cover np-cover-empty"><Icon name="music" size={36} /></div>}
        <div className="np-meta">
          <div className="np-title ellipsis">{tt('player.mini.nothing')}</div>
          <div className="np-sub">{tt('player.np.startHint')}</div>
        </div>
      </>
    );
  }
  return (
    <>
      {showCover && (
        <button key={t.coverKey ?? `ph:${t.albumId}`} className="np-cover" title={tt('player.transport.coverTip')} onClick={goToPlaying} onDoubleClick={openNpFull}>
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
    </>
  );
});
