/** Commands owned by the now-playing panel (queue tab, compact EQ). */
import { registerCommands, type Command } from '@/commands/registry';
import { t } from '@/i18n';
import { EQ_PRESETS } from '@/lib/eq';
import { useEq } from '@/store/eq';
import { toast } from '@/store/ui';
import { useSettings } from '@/store/settings';
import { resetEq } from './eqActions';
import { usePlayer } from '@/store/player';
import { shuffleQueue } from './queueActions';
import { canShuffleQueue } from './reorder';

/** Make sure the store mirrors the backend before mutating (first use may happen before any EQ UI mounted). */
async function withEq(fn: () => void) { const s = useEq.getState(); if (!s.loaded) await s.load(); fn(); }

registerCommands([
  { id: 'queue.shuffle', title: () => t('player.queue.shuffle'), group: 'playback', keywords: () => t('player.np.cmd.shuffleQueueKw'), enabled: () => canShuffleQueue(usePlayer.getState().queue), run: shuffleQueue },
  {
    id: 'eq.toggle', title: () => t('player.np.cmd.eqToggle'), group: 'sound', keywords: () => t('player.np.cmd.eqToggleKw'),
    run: () => withEq(() => { useEq.getState().toggle(); toast(useEq.getState().eq.enabled ? t('player.np.eqOn') : t('player.np.eqOff')); }),
  },
  { id: 'eq.reset', title: () => t('player.np.cmd.eqReset'), group: 'sound', keywords: () => t('player.np.cmd.eqResetKw'), run: () => withEq(resetEq) },
  ...Object.keys(EQ_PRESETS).map((name): Command => ({
    id: `eq.preset.${name}`, title: () => t('player.np.cmd.eqPreset', { name }), group: 'sound', noHotkeys: true, paletteSub: true, keywords: () => t('player.np.cmd.eqPresetKw'),
    run: () => withEq(() => { useEq.getState().applyPreset(name); toast(t('player.np.eqToast', { name })); }),
  })),
  { id: 'view.rightQueue', title: () => t('player.np.cmd.rightQueue'), group: 'view', keywords: () => t('player.np.cmd.rightQueueKw'), run: () => useSettings.getState().set({ rightTab: 'queue' }) },
  { id: 'view.rightEq', title: () => t('player.np.cmd.rightEq'), group: 'view', keywords: () => t('player.np.cmd.rightEqKw'), run: () => useSettings.getState().set({ rightTab: 'eq' }) },
]);
