/**
 * Bar on the top edge of the transport, shown while the output device cannot be opened (playerErrors.ts):
 * what is wrong + «Повторить» / «Общий режим» (only when the exclusive mode is on) / «Настройки звука» / ✕.
 * Non-modal: the rest of the app keeps working; it disappears as soon as playback runs again.
 */
import { memo, useEffect } from 'react';
import { Icon } from '@/components/Icon';
import { openSettings } from '@/features/overlays/settingsNav';
import { useAudio } from '@/store/audio';
import { dismissDeviceError, retryInSharedMode, retryPlayback, useDeviceError } from './playerErrors';

export const PlayerErrorBar = memo(function PlayerErrorBar() {
  const error = useDeviceError((s) => s.error);
  const exclusive = useAudio((s) => s.s?.mode === 'exclusive');
  useEffect(() => { if (error) void useAudio.getState().load(); }, [error]);
  if (!error) return null;
  return (
    <div className="tr-alert" role="alert" data-kind={error.kind}>
      <Icon name="warning" size={15} />
      <span className="tr-alert-text ellipsis" title={error.text}>{error.text}</span>
      <button className="tr-alert-btn" onClick={retryPlayback}>Повторить</button>
      {exclusive && <button className="tr-alert-btn" title="Переключить вывод в общий режим (через микшер Windows) и повторить" onClick={() => void retryInSharedMode()}>Общий режим</button>}
      <button className="tr-alert-btn tr-alert-link" onClick={() => openSettings('sound')}>Настройки звука</button>
      <button className="tr-alert-x" title="Скрыть" aria-label="Скрыть" onClick={dismissDeviceError}><Icon name="close" size={14} /></button>
    </div>
  );
});
