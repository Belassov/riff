/**
 * Vitest setup: unit tests run with the Russian dictionary active (the original UI language — the existing tests
 * assert Russian texts). A test that needs another language calls `setActive(code, dict)` itself.
 */
import { setActive } from './index';
import ru from './locales/ru';
import type { Tree } from './types';

setActive('ru', ru as unknown as Tree);
