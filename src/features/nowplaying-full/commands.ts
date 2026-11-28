/** Commands: fullscreen «Сейчас играет» and its options, «Акцент из обложки». */
import { registerCommands } from '@/commands/registry';
import { useSettings } from '@/store/settings';
import { toast, useUi } from '@/store/ui';
import { toggleNpFull, useNpFull } from './store';

const flip = (key: 'npCoverBg' | 'npClock' | 'accentFromCover', label: string) => () => {
  const s = useSettings.getState(); const on = !s[key];
  s.set({ [key]: on });
  toast(`${label}: ${on ? 'вкл' : 'выкл'}`);
};

registerCommands([
  {
    id: 'view.nowPlaying', title: 'Сейчас играет — на весь экран', group: 'Вид', keys: ['F11'], global: true,
    keywords: 'fullscreen полный экран обложка now playing иммерсивный',
    enabled: () => !useUi.getState().mini || useNpFull.getState().open, run: toggleNpFull,
  },
  { id: 'view.npCoverBg', title: 'Полный экран: фон из обложки вкл/выкл', group: 'Вид', keywords: 'fullscreen размытие blur обложка фон', run: flip('npCoverBg', 'Фон из обложки') },
  { id: 'view.npClock', title: 'Полный экран: часы вкл/выкл', group: 'Вид', keywords: 'fullscreen время clock', run: flip('npClock', 'Часы на полном экране') },
  { id: 'view.accentFromCover', title: 'Акцент из обложки вкл/выкл', group: 'Вид', keywords: 'цвет тема обложка accent cover динамический', run: flip('accentFromCover', 'Акцент из обложки') },
]);
