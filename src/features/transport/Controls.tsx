/** Transport buttons shared by the main transport bar and the mini player. */
import { memo } from 'react';
import { api } from '@/api';
import type { ShuffleMode } from '@/api/types';
import { cycleRepeat, togglePlay } from '@/actions';
import { Icon } from '@/components/Icon';
import { setShuffleMode } from '@/features/listening/actions';
import { shuffleModeLabel } from '@/features/listening/labels';
import { t as tr, useT, type Key } from '@/i18n';
import { useAudio } from '@/store/audio';
import { usePlayer } from '@/store/player';
import { useUi, type MenuItem } from '@/store/ui';

const REPEAT_TITLE = { off: 'player.controls.repeatOff', all: 'player.controls.repeatAll', one: 'player.controls.repeatOne' } as const satisfies Record<string, Key>;
const SHUFFLE_MODES: ShuffleMode[] = ['random', 'smart', 'albums'];

async function openShuffleMenu(x: number, y: number) {
  const st = useAudio.getState();
  if (!st.s) await st.load();
  const cur = useAudio.getState().s?.shuffleMode ?? 'random';
  const items: MenuItem[] = SHUFFLE_MODES.map((m) => ({
    label: shuffleModeLabel(m),
    mark: cur === m ? '✓' : undefined,
    run: () => { void setShuffleMode(m); },
  }));
  useUi.setState({ menu: { kind: 'custom', x, y, title: tr('settings.sound.playback.shuffle.label'), items } });
}

export const PlayControls = memo(function PlayControls({ variant = 'main', shuffleRepeat = true, disabled }: { variant?: 'main' | 'mini'; shuffleRepeat?: boolean; disabled?: boolean }) {
  const t = useT();
  const playing = usePlayer((s) => s.status === 'playing');
  const shuffle = usePlayer((s) => s.shuffle);
  const repeat = usePlayer((s) => s.repeat);
  const mini = variant === 'mini';
  return (
    <div className={`tr-controls ${mini ? 'mini' : ''}`}>
      {shuffleRepeat && (
        <button disabled={disabled} className={`icon-btn tr-btn ${shuffle ? 'on' : ''}`} title={shuffle ? t('player.controls.shuffleOn') : t('player.controls.shuffleOff')} aria-pressed={shuffle}
          onClick={() => void api.setShuffle(!shuffle)}
          onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); void openShuffleMenu(e.clientX, e.clientY); }}>
          <Icon name="shuffle" />
        </button>
      )}
      <button disabled={disabled} className="icon-btn tr-btn tr-skip" title={t('player.controls.prev')} onClick={() => void api.prev()}><Icon name="prev" size={20} /></button>
      <button disabled={disabled} className={`tr-play ${playing ? 'is-playing' : ''}`} title={t('player.controls.playPauseTip')} aria-label={playing ? t('player.controls.pause') : t('player.controls.play')} onClick={() => void togglePlay()}>
        {/* both glyphs stay mounted: crossfade + rotate/scale morph (transport.css) */}
        <span className="tr-pp" aria-hidden><Icon name="play" size={20} className="tr-pp-play" /><Icon name="pause" size={20} className="tr-pp-pause" /></span>
      </button>
      <button disabled={disabled} className="icon-btn tr-btn tr-skip" title={t('player.controls.next')} onClick={() => void api.next()}><Icon name="next" size={20} /></button>
      {shuffleRepeat && (
        <button disabled={disabled} className={`icon-btn tr-btn tr-repeat ${repeat !== 'off' ? 'on' : ''}`} title={t(REPEAT_TITLE[repeat])} aria-pressed={repeat !== 'off'} onClick={() => void cycleRepeat()}>
          <Icon name="repeat" />
          {repeat === 'one' && <span className="tr-repeat-one mono">1</span>}
        </button>
      )}
    </div>
  );
});
