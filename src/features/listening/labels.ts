/**
 * Option lists of the listening settings — shared by the settings tabs (lazy chunk) and the palette commands /
 * toasts (main chunk), so they live apart from the components. Functions: the texts follow the UI language.
 */
import type { CrossfeedLevel, ShuffleMode } from '@/api/types';
import { t } from '@/i18n';

/** «Перемешивание»: Settings → Звук → Воспроизведение. */
export const shuffleModes = (): Array<[ShuffleMode, string]> => [
  ['random', t('listening.shuffle.random')], ['smart', t('listening.shuffle.smart')], ['albums', t('listening.shuffle.albums')],
];
export const shuffleModeLabel = (m: ShuffleMode) => shuffleModes().find(([k]) => k === m)?.[1] ?? t('listening.shuffle.random');
export const shuffleHint = (m: ShuffleMode): string => t(m === 'smart' ? 'listening.shuffle.hintSmart' : m === 'albums' ? 'listening.shuffle.hintAlbums' : 'listening.shuffle.hintRandom');

/** «Crossfeed»: Settings → Наушники. */
export const crossfeedOptions = (): Array<[CrossfeedLevel, string]> => [
  ['off', t('listening.crossfeed.off')], ['light', t('listening.crossfeed.light')], ['medium', t('listening.crossfeed.medium')], ['strong', t('listening.crossfeed.strong')],
];
export const crossfeedLabel = (l: CrossfeedLevel) => crossfeedOptions().find(([k]) => k === l)?.[1] ?? t('listening.crossfeed.off');
