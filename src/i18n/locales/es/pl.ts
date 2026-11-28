import { p } from '../../types';
import type { Plural } from '../../types';

/** Spanish plurals: `one` + `other`; CLDR also asks for `many` (millions) — same text as `other`. */
export const pl = (one: string, other: string): Plural => p({ one, many: other, other });
