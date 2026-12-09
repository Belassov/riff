/**
 * Small menus of the transport's time area (so the timer and the time mode are not palette-only):
 *   right-click the time readout → «Длительность / Осталось», «Стоп после текущего», «Таймер сна ▸»
 *   click the sleep chip          → extend / restart / switch off
 * Both are 'custom' context menus (keyboard works like in any other menu).
 */
import { runCommand } from '@/commands/registry';
import { t } from '@/i18n';
import { usePlayer } from '@/store/player';
import { useUi, type MenuItem } from '@/store/ui';
import { cancelSleep, extendSleep, hasPlayingAlbum, promptCustomSleep, sleepLeftText, SLEEP_PRESETS, startSleep, startSleepAfterAlbum, useSleep } from './sleep';
import { isRemaining, toggleRemaining } from './timeMode';

const presets = (): MenuItem[] => [
  ...SLEEP_PRESETS.map((m): MenuItem => ({ label: t('common.unit.min', { v: String(m) }), run: () => startSleep(m) })),
  { label: t('player.sleep.customMenu'), run: () => void promptCustomSleep() },
  ...(hasPlayingAlbum() ? [{ label: t('player.sleep.afterAlbum'), mark: useSleep.getState().afterAlbum ? '✓' : undefined, run: () => startSleepAfterAlbum() }] : []),
];

function sleepItems(): MenuItem[] {
  const { endsAt, afterAlbum } = useSleep.getState();
  if (endsAt == null && !afterAlbum) return presets();
  return [
    ...(endsAt != null ? [{ label: t('player.timeMenu.extend', { m: '15' }), run: () => extendSleep(15) }] : []),
    { label: t('player.timeMenu.off'), tone: 'accent', run: () => cancelSleep() },
    { t: 'sep' },
    { t: 'label', label: t('player.timeMenu.restartIn') },
    ...presets(),
  ];
}

/** Anchor a menu to an element: it opens above when there is no room below (the transport sits at the bottom). */
const at = (el: Element) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top - 6) }; };

export function openTimeMenu(e: { clientX: number; clientY: number; currentTarget: Element }) {
  const rem = isRemaining(), stopAfter = usePlayer.getState().stopAfterCurrent;
  const { endsAt, afterAlbum } = useSleep.getState();
  const sleepHint = afterAlbum ? t('player.sleep.albumShort') : endsAt != null ? sleepLeftText() : undefined;
  const pos = e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : at(e.currentTarget);
  useUi.setState({ menu: {
    kind: 'custom', ...pos, title: t('player.timeMenu.time'),
    items: [
      { label: t('player.timeMenu.duration'), mark: rem ? undefined : '✓', run: () => { if (rem) toggleRemaining(); } },
      { label: t('player.timeMenu.remaining'), mark: rem ? '✓' : undefined, run: () => { if (!rem) toggleRemaining(); } },
      { t: 'sep' },
      { label: t('player.timeMenu.stopAfter'), mark: stopAfter ? '✓' : undefined, hint: 'Ctrl Shift S', run: () => runCommand('player.stopAfter') },
      { label: t('player.timeMenu.sleep'), hint: sleepHint, sub: sleepItems() },
    ],
  } });
}

export function openSleepMenu(anchor: Element) {
  const { afterAlbum } = useSleep.getState();
  const title = afterAlbum ? t('player.sleep.afterAlbum') : t('player.timeMenu.sleepLeft', { left: sleepLeftText() });
  useUi.setState({ menu: { kind: 'custom', ...at(anchor), title, items: sleepItems() } });
}
