/**
 * Mock data for the headphone-correction UI (browser dev only): the bundled DT 770 PRO profile
 * (AutoEQ, oratory1990 — same numbers as crates/riff-engine/src/dsp/profiles/) and a tiny fake
 * AutoEQ index for the search box.
 */
import type { HeadphoneProfile, HeadphoneSearchResult, PeqFilter } from './types';

const pk = (freqHz: number, gainDb: number, q: number): PeqFilter => ({ kind: 'peaking', freqHz, gainDb, q });

export const MOCK_DT770: HeadphoneProfile = {
  id: 'bundled:dt770pro_oratory1990',
  name: 'Beyerdynamic DT 770 PRO',
  source: 'oratory1990',
  eq: {
    preampDb: -5.1,
    filters: [
      { kind: 'lowShelf', freqHz: 105, gainDb: -3.0, q: 0.7 }, pk(6430, -4.2, 0.97), pk(3684, 6.8, 2.88), pk(213, 3.5, 2.46),
      pk(139, -3.9, 4.92), { kind: 'highShelf', freqHz: 10000, gainDb: -5.4, q: 0.7 }, pk(93, 3.5, 3.0), pk(9561, 2.3, 1.86),
      pk(45, -1.3, 1.74), pk(119, -2.1, 5.83),
    ],
  },
  curve: {
    freqs: [20,23,25,29,32,36,41,46,52,59,66,74,84,94,106,120,135,152,172,193,218,245,277,312,351,396,446,503,566,638,719,810,913,1029,1159,1306,1472,1659,1869,2106,2373,2674,3013,3395,3826,4311,4858,5474,6168,6950,7832,8825,9944,11205,12626,14228,16032,18065,19956],
    raw: [5.5,5.9,6.3,6.6,6.8,6.9,6.9,6.7,6.2,5.4,4.2,2.6,1.0,-0.6,0.6,2.6,2.4,0.6,-2.2,-5.0,-6.0,-4.9,-3.7,-2.8,-2.3,-2.0,-1.8,-1.7,-1.6,-1.4,-1.1,-0.8,-0.2,-0.0,-0.1,0.4,1.1,1.9,3.1,5.0,6.5,6.8,6.0,3.2,0.0,5.3,7.3,7.6,8.3,7.0,6.4,1.6,-3.1,-0.5,-0.2,-4.5,-7.3,-6.8,-10.2],
    target: [3.1,3.3,3.3,3.2,3.1,3.0,2.9,2.7,2.4,2.2,1.8,1.4,1.0,0.6,-0.0,-0.6,-1.2,-1.7,-2.1,-2.6,-2.8,-2.8,-2.6,-2.3,-2.1,-1.9,-1.8,-1.6,-1.4,-1.2,-1.0,-0.9,-0.8,-0.7,-0.3,0.3,1.2,2.3,3.7,5.1,6.3,7.1,7.6,7.8,7.6,7.0,6.0,5.0,4.1,3.1,1.9,0.5,-1.4,-3.5,-6.0,-8.0,-9.9,-14.7,-23.7],
  },
};

const R = (id: string, name: string, source: string, form = 'over-ear', rig: string | null = null): HeadphoneSearchResult =>
  ({ id, name, source, rig, form, cached: false });

export const MOCK_INDEX: HeadphoneSearchResult[] = [
  R('oratory1990/over-ear/Beyerdynamic%20DT%20770%20Pro', 'Beyerdynamic DT 770 Pro', 'oratory1990'),
  R('crinacle/GRAS%2043AG-7%20over-ear/Beyerdynamic%20DT%20770%20Pro%20(250%20Ohm)', 'Beyerdynamic DT 770 Pro (250 Ohm)', 'crinacle', 'over-ear', 'GRAS 43AG-7'),
  R('Innerfidelity/over-ear/Beyerdynamic%20DT%20770%20Pro%20(600%20Ohm)', 'Beyerdynamic DT 770 Pro (600 Ohm)', 'Innerfidelity'),
  R('oratory1990/over-ear/Beyerdynamic%20DT%20990%20Pro', 'Beyerdynamic DT 990 Pro', 'oratory1990'),
  R('oratory1990/over-ear/Beyerdynamic%20DT%201990%20Pro', 'Beyerdynamic DT 1990 Pro', 'oratory1990'),
  R('oratory1990/over-ear/Sennheiser%20HD%20600', 'Sennheiser HD 600', 'oratory1990'),
  R('oratory1990/over-ear/Sennheiser%20HD%20650', 'Sennheiser HD 650', 'oratory1990'),
  R('oratory1990/over-ear/Sennheiser%20HD%20800%20S', 'Sennheiser HD 800 S', 'oratory1990'),
  R('oratory1990/over-ear/Sony%20WH-1000XM4', 'Sony WH-1000XM4', 'oratory1990'),
  R('oratory1990/over-ear/AKG%20K371', 'AKG K371', 'oratory1990'),
  R('oratory1990/over-ear/Audio-Technica%20ATH-M50x', 'Audio-Technica ATH-M50x', 'oratory1990'),
  R('oratory1990/over-ear/HIFIMAN%20Sundara', 'HIFIMAN Sundara', 'oratory1990'),
  R('crinacle/711%20in-ear/Moondrop%20Blessing%202', 'Moondrop Blessing 2', 'crinacle', 'in-ear', '711'),
  R('crinacle/711%20in-ear/Truthear%20Hexa', 'Truthear Hexa', 'crinacle', 'in-ear', '711'),
  R('oratory1990/in-ear/Apple%20AirPods%20Pro%202', 'Apple AirPods Pro 2', 'oratory1990', 'in-ear'),
];
