/**
 * Bar on the top edge of the transport, shown while the output device cannot be opened (playerErrors.ts):
 * what is wrong + «Повторить» / «Общий режим» (only when the exclusive mode is on) / «Настройки звука» / ✕.
 * Non-modal: the rest of the app keeps working; it disappears as soon as playback runs again.
 */
import { memo, useEffect } from 'react';
import { Icon } from '@/components/Icon';
import { useT } from '@/i18n';
import { openSettings } from '@/features/overlays/settingsNav';
import { useAudio } from '@/store/audio';
import { dismissDeviceError, retryInSharedMode, retryPlayback, useDeviceError } from './playerErrors';

export const PlayerErrorBar = memo(function PlayerErrorBar() {
  const t = useT();
  const error = useDeviceError((s) => s.error);
  const exclusive = useAudio((s) => s.s?.mode === 'exclusive');
  useEffect(() => { if (error) void useAudio.getState().load(); }, [error]);
  if (!error) return null;
  return (
    <div className="tr-alert" role="alert" data-kind={error.kind}>
      <Icon name="warning" size={15} />
      <span className="tr-alert-text ellipsis" title={error.text}>{error.text}</span>
      <button className="tr-alert-btn" onClick={retryPlayback}>{t('common.action.retry')}</button>
      {exclusive && <button className="tr-alert-btn" title={t('player.errorBar.sharedTip')} onClick={() => void retryInSharedMode()}>{t('player.errorBar.shared')}</button>}
      <button className="tr-alert-btn tr-alert-link" onClick={() => openSettings('sound')}>{t('player.errorBar.soundSettings')}</button>
      <button className="tr-alert-x" title={t('player.errorBar.hide')} aria-label={t('player.errorBar.hide')} onClick={dismissDeviceError}><Icon name="close" size={14} /></button>
    </div>
  );
});
