import { expect, it, vi } from 'vitest';
import { deriveAccent } from './contrast';

it('writes or clears the cover accent target without scheduling JavaScript animation', async () => {
  const { startCoverAccent } = await import('./coverAccent');
  const el = document.documentElement;
  const previousStyle = el.style.cssText;
  const surface = { bg: '#0d0d0d', s1: '#141414', s3: '#262626', tx: '#f3f0ea', mode: 'dark' } as const;
  const raf = vi.fn();
  vi.stubGlobal('requestAnimationFrame', raf);
  try {
    for (const key of ['bg', 's1', 's3', 'tx'] as const) el.style.setProperty(`--${key}`, surface[key]);
    startCoverAccent();
    const { applySeed } = (window as typeof window & { riffAccent: { applySeed(seed: string | null): void } }).riffAccent;
    const seed = '#1ec165';
    const set = deriveAccent(seed, surface)!;
    const props = {
      '--acc': set.acc,
      '--acc-ink': set.accInk,
      '--acc-fg': set.accFg,
      '--acc-gfx': set.acc,
      '--sel': set.sel,
    };

    applySeed(seed);
    for (const [prop, color] of Object.entries(props)) expect(el.style.getPropertyValue(prop), prop).toBe(color);
    expect(el.dataset.accent).toBeDefined();

    applySeed(null);
    for (const prop of Object.keys(props)) expect(el.style.getPropertyValue(prop), prop).toBe('');
    expect(el.dataset.accent).toBeUndefined();
    expect(raf).not.toHaveBeenCalled();
  } finally {
    el.style.cssText = previousStyle;
    delete el.dataset.accent;
    vi.unstubAllGlobals();
  }
});
