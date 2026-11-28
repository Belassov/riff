/** Commands: fullscreen «Сейчас играет» and its options, «Акцент из обложки». */
import { registerCommands } from '@/commands/registry';
import { lower, t, type Key } from '@/i18n';
import { useSettings } from '@/store/settings';
import { toast, useUi } from '@/store/ui';
import { toggleNpFull, useNpFull } from './store';

const flip = (key: 'npCoverBg' | 'npClock' | 'npBgLive' | 'accentFromCover', label: Key) => () => {
  const s = useSettings.getState(); const on = !s[key];
  s.set({ [key]: on });
  toast(t('player.npfull.cmd.flipped', { label: t(label), state: lower(t(on ? 'common.state.on' : 'common.state.off')) }));
};

registerCommands([
  {
    id: 'view.nowPlaying', title: () => t('player.npfull.cmd.fullscreen'), group: 'view', keys: ['F11'], global: true,
    keywords: () => t('player.npfull.cmd.fullscreenKw'),
    enabled: () => !useUi.getState().mini || useNpFull.getState().open, run: toggleNpFull,
  },
  { id: 'view.npCoverBg', title: () => t('player.npfull.cmd.coverBg'), group: 'view', keywords: () => t('player.npfull.cmd.coverBgKw'), run: flip('npCoverBg', 'player.npfull.label.coverBg') },
  { id: 'view.npBgLive', title: () => t('player.npfull.cmd.bgLive'), group: 'view', keywords: () => t('player.npfull.cmd.bgLiveKw'), run: flip('npBgLive', 'player.npfull.label.bgLive') },
  { id: 'view.npClock', title: () => t('player.npfull.cmd.clock'), group: 'view', keywords: () => t('player.npfull.cmd.clockKw'), run: flip('npClock', 'player.npfull.label.clock') },
  { id: 'view.accentFromCover', title: () => t('player.npfull.cmd.accent'), group: 'view', keywords: () => t('player.npfull.cmd.accentKw'), run: flip('accentFromCover', 'player.npfull.label.accent') },
]);
