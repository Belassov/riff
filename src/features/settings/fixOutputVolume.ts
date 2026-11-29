import { api } from '@/api';
import { t } from '@/i18n';
import { reportFailure } from '@/lib/fail';
import { usePlayer } from '@/store/player';
import { askConfirm } from '@/store/ui';

export async function fixOutputVolume() {
  const { volume, muted } = usePlayer.getState();
  const raise = volume < 1;
  if (raise && !(await askConfirm(
    t('settings.sound.status.volumeConfirmTitle'),
    t('settings.sound.status.volumeConfirmBody'),
    t('settings.sound.status.volumeConfirmOk'),
    true, { focusCancel: true },
  ))) return;

  try {
    // If muted, keep it muted until the confirmed level is applied.
    if (raise && usePlayer.getState().volume < 1) await api.setVolume(1);
    if (muted && usePlayer.getState().muted) await api.setMuted(false);
  } catch (e) {
    reportFailure('settings.sound.status.volumeTopic', e, fixOutputVolume);
  }
}
