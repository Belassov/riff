/**
 * Option lists of the listening settings — shared by the settings tabs (lazy chunk) and the palette commands /
 * toasts (main chunk), so they live apart from the components.
 */
import type { CrossfeedLevel, ShuffleMode } from '@/api/types';

/** «Перемешивание»: Settings → Звук → Воспроизведение. */
export const SHUFFLE_MODES: Array<[ShuffleMode, string]> = [['random', 'Случайное'], ['smart', 'Умное'], ['albums', 'Альбомами']];
export const shuffleModeLabel = (m: ShuffleMode) => SHUFFLE_MODES.find(([k]) => k === m)?.[1] ?? 'Случайное';
export const SHUFFLE_HINT: Record<ShuffleMode, string> = {
  random: 'Любой порядок.',
  smart: 'Исполнитель не повторяется подряд; давно не игравшие треки — чуть раньше.',
  albums: 'Альбомы в случайном порядке, треки внутри — по порядку.',
};

/** «Crossfeed»: Settings → Наушники. */
export const CROSSFEED: Array<[CrossfeedLevel, string]> = [['off', 'Выкл'], ['light', 'Лёгкий'], ['medium', 'Средний'], ['strong', 'Сильный']];
export const crossfeedLabel = (l: CrossfeedLevel) => CROSSFEED.find(([k]) => k === l)?.[1] ?? 'Выкл';
