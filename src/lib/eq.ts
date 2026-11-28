/** EQ constants shared by UI, mock and (mirrored) Rust engine: crates/riff-engine/src/dsp/eq.rs */
import { fmtNum, t } from '@/i18n';
export const EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;
export const EQ_LABELS = ['31', '62', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'] as const;
/** Band name with the unit: «31 Гц», «1 кГц» (tooltips, aria labels, the EQ modal's axis). */
export const eqFreqLabel = (i: number) => (EQ_FREQS[i] >= 1000 ? t('common.unit.khz', { v: fmtNum(EQ_FREQS[i] / 1000) }) : t('common.unit.hz', { v: fmtNum(EQ_FREQS[i]) }));
export const EQ_MIN = -12;
export const EQ_MAX = 12;
export const EQ_STEP = 0.5;

export const EQ_PRESETS: Record<string, number[]> = {
  Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  Rock: [4, 3, 1, -1, -2, -1, 1, 3, 4, 4],
  'Heavy Scoop': [5, 4, 2, -1, -3, -3, -1, 2, 4, 5],
  'Bass Boost': [7, 6, 4, 2, 0, 0, 0, 0, 0, 0],
  Vocal: [-2, -1, 0, 2, 4, 4, 3, 1, 0, -1],
  Electronic: [5, 4, 1, 0, -2, 1, 0, 2, 4, 5],
  'Late Night': [2, 2, 1, 0, -1, -1, -2, -3, -4, -5],
};

/** Design rule: warn when max boost + preamp > 6 dB. */
export const isClipping = (bands: number[], preamp: number) => Math.max(...bands) + preamp > 6;
