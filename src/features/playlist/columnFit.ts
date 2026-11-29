/**
 * Optional playlist columns that fit the main pane. The appearance drawer uses the same width
 * as the table even when the user opens it from Statistics or the Library.
 */
import { create } from 'zustand';

/** List width (px) a column needs to be shown. */
export const COLUMN_MIN_WIDTH = { album: 720, year: 560 } as const;

export const useColumnFit = create<{ album: boolean; year: boolean }>(() => ({ album: true, year: true }));

export const fitsFor = (w: number) => ({ album: w >= COLUMN_MIN_WIDTH.album, year: w >= COLUMN_MIN_WIDTH.year });

/** Callback ref on the main pane. Only crossing a column breakpoint notifies subscribers. */
export function observeColumnFit(pane: HTMLElement | null) {
  if (!pane) return;
  const apply = (width: number) => {
    const fit = fitsFor(width), prev = useColumnFit.getState();
    if (fit.album !== prev.album || fit.year !== prev.year) useColumnFit.setState(fit);
  };
  apply(pane.clientWidth);
  const observer = new ResizeObserver(([entry]) => apply(entry.contentRect.width));
  observer.observe(pane);
  return () => observer.disconnect();
}
