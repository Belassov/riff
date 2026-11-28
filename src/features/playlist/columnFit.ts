/**
 * Which optional playlist columns fit the open table's width. A column that is switched on but does not fit is
 * hidden by the table (PlaylistView `useWidthFlags`); the columns menu, the «Оформление» drawer and the filter-hit
 * hint (rows.tsx) say so instead of pretending it is on screen. Both flags are true while no playlist table is mounted.
 */
import { create } from 'zustand';

/** List width (px) a column needs to be shown. */
export const COLUMN_MIN_WIDTH = { album: 720, year: 560 } as const;

export const useColumnFit = create<{ album: boolean; year: boolean }>(() => ({ album: true, year: true }));

export const fitsFor = (w: number) => ({ album: w >= COLUMN_MIN_WIDTH.album, year: w >= COLUMN_MIN_WIDTH.year });
