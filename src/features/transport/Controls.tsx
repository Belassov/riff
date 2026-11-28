/** Transport buttons shared by the main transport bar and the mini player. */
import { memo } from 'react';
import { api } from '@/api';
import { cycleRepeat, togglePlay } from '@/actions';
import { Icon } from '@/components/Icon';
import { usePlayer } from '@/store/player';

const REPEAT_TITLE = { off: 'Повтор: выкл (R)', all: 'Повтор: плейлист (R)', one: 'Повтор: трек (R)' } as const;

export const PlayControls = memo(function PlayControls({ variant = 'main', shuffleRepeat = true }: { variant?: 'main' | 'mini'; shuffleRepeat?: boolean }) {
  const playing = usePlayer((s) => s.status === 'playing');
  const shuffle = usePlayer((s) => s.shuffle);
  const repeat = usePlayer((s) => s.repeat);
  const mini = variant === 'mini';
  return (
    <div className={`tr-controls ${mini ? 'mini' : ''}`}>
      {shuffleRepeat && (
        <button className={`icon-btn tr-btn ${shuffle ? 'on' : ''}`} title={shuffle ? 'Перемешивание: вкл (S)' : 'Перемешивание: выкл (S)'} aria-pressed={shuffle} onClick={() => void api.setShuffle(!shuffle)}>
          <Icon name="shuffle" />
        </button>
      )}
      <button className="icon-btn tr-btn tr-skip" title="Предыдущий (Ctrl ←)" onClick={() => void api.prev()}><Icon name="prev" size={20} /></button>
      <button className={`tr-play ${playing ? 'is-playing' : ''}`} title="Воспроизведение / пауза (Пробел)" aria-label={playing ? 'Пауза' : 'Воспроизведение'} onClick={() => void togglePlay()}>
        {/* both glyphs stay mounted: crossfade + rotate/scale morph (transport.css) */}
        <span className="tr-pp" aria-hidden><Icon name="play" size={20} className="tr-pp-play" /><Icon name="pause" size={20} className="tr-pp-pause" /></span>
      </button>
      <button className="icon-btn tr-btn tr-skip" title="Следующий (Ctrl →)" onClick={() => void api.next()}><Icon name="next" size={20} /></button>
      {shuffleRepeat && (
        <button className={`icon-btn tr-btn tr-repeat ${repeat !== 'off' ? 'on' : ''}`} title={REPEAT_TITLE[repeat]} aria-pressed={repeat !== 'off'} onClick={() => void cycleRepeat()}>
          <Icon name="repeat" />
          {repeat === 'one' && <span className="tr-repeat-one mono">1</span>}
        </button>
      )}
    </div>
  );
});
