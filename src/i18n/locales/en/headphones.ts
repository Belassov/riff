/** Namespace `headphones` — see src/i18n/TRANSLATING.md. */
import { p } from '../../types';

export const headphones = {
  failureTopics: { settings: 'headphone settings', bypass: 'headphone A/B', profile: 'headphone profile' },
  /** «250 Ohm» → «250 Ом» (HpChip `hpName`). */
  ohm: 'Ohm',
  sec: { title: 'Headphone correction', kw: 'headphones frequency response eq autoeq' },
  suggest: {
    text: 'Profile preselected. Correction evens your headphones out to the Harman target curve: tames harshness in the treble and boom in the bass.',
  },
  noProfile: 'No profile selected — find your headphones below or import a file.',
  enabled: { label: 'Headphone correction', kw: 'on off enable disable profile autoeq', hint: 'Evens out the frequency response of your headphones' },
  strength: { label: 'Correction strength', kw: 'strength percent amount' },
  bass: { label: 'Keep bass', kw: 'bass low frequencies', hint: '100% leaves the headphones’ bass as it is' },
  crossfeed: {
    secKw: 'crossfeed bs2b stereo soundstage headphones',
    rowKw: 'off light medium strong',
    hint: 'Like with speakers: each ear hears a little of the other channel. Loudness and the center of the stage do not change.',
  },
  card: {
    meta: p({ one: '{source} · {n} filter · headroom {head}', other: '{source} · {n} filters · headroom {head}' }),
    hide: 'Hide',
    filters: 'Filters',
  },
  ab: {
    unknown: 'A/B state could not be confirmed',
    title: 'Compare with and without correction (Ctrl B). Hold to compare while pressed',
    unavailable: 'A/B is available when correction is on',
    b: 'B — without correction',
    a: 'A — with correction',
    hint: 'Click to switch, hold to compare while pressed · {key}',
  },
  graph: {
    aria: 'Frequency response: headphones, target and correction',
    headphones: 'Headphones',
    target: 'Target',
    correction: 'Correction',
    after: 'With correction',
    noMeasurement: 'No measurement for this profile — only the correction curve is shown',
  },
  search: {
    sec: 'Other headphones',
    secKw: 'profile autoeq model',
    rowLabel: 'Find or import a profile',
    rowKw: 'search import file parametric eq apo oratory1990',
    placeholder: 'Headphone model, e.g. HD 600',
    aria: 'Search AutoEQ profiles',
    import: 'Import file…',
    importTitle: 'ParametricEQ.txt from AutoEQ or an Equalizer APO config',
    hint: 'The AutoEQ database: about 8,800 models; the list is downloaded from GitHub on the first search.',
    results: 'Profiles found',
    none: 'Nothing found',
    loading: 'loading…',
    cached: 'saved',
  },
  toast: {
    profile: 'Profile: {name} ({source})',
    imported: 'Profile: {name} (imported)',
    off: 'Headphone correction is off',
    abOff: 'A/B: without correction',
    abOn: 'A/B: correction {name}',
    on: 'Headphone correction: {name}',
  },
  chip: { title: 'A/B: headphone correction is temporarily off — click or press Ctrl B to bring it back' },
  cmd: {
    ab: 'Headphone correction: compare A/B',
    abKw: 'headphones autoeq correction compare bypass dt 770',
    toggle: 'Headphone correction on/off',
    toggleKw: 'headphones autoeq correction dt 770 profile',
    settings: 'Settings: headphones (correction, crossfeed)',
    settingsKw: 'headphones autoeq profile oratory1990 dt 770 parametric crossfeed',
  },
};
