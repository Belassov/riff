/**
 * Vector icon set (24×24, 2px stroke, round caps; transport icons filled) — ported 1:1 from the design prototype.
 * Add an icon: add an entry to ICONS. `fill: true` = filled shape, otherwise stroked.
 */
import { memo, type CSSProperties } from 'react';

interface IconDef { d?: string; fill?: boolean; body?: React.ReactNode; sw?: number }

const ICONS = {
  play: { fill: true, d: 'M7.5 4.5v15l12.5-7.5z' },
  playSmall: { fill: true, d: 'M7 4.5v15l13-7.5z' },
  pause: { fill: true, body: <><rect x="6" y="4.5" width="4" height="15" /><rect x="14" y="4.5" width="4" height="15" /></> },
  prev: { fill: true, body: <><path d="M19 5v14L9 12z" /><rect x="5" y="5" width="2.6" height="14" /></> },
  next: { fill: true, body: <><path d="M5 5v14l10-7z" /><rect x="16.4" y="5" width="2.6" height="14" /></> },
  shuffle: { d: 'M3 7h3.5c2 0 3.2 1 4.3 2.6l2.4 4.8c1.1 1.6 2.3 2.6 4.3 2.6H21M3 17h3.5c1.4 0 2.4-.5 3.3-1.4M14.2 8.4c.9-.9 1.9-1.4 3.3-1.4H21M18 4l3 3-3 3M18 14l3 3-3 3' },
  repeat: { d: 'M4 11V9a3 3 0 0 1 3-3h12M16 3l3 3-3 3M20 13v2a3 3 0 0 1-3 3H5M8 21l-3-3 3-3' },
  plus: { d: 'M12 5v14M5 12h14', sw: 2.4 },
  more: { fill: true, body: <><circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" /></> },
  search: { body: <><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></> },
  eq: { body: <><path d="M6 4v16M12 4v16M18 4v16" /><rect x="3.5" y="13" width="5" height="3" fill="currentColor" strokeWidth={0} /><rect x="9.5" y="7" width="5" height="3" fill="currentColor" strokeWidth={0} /><rect x="15.5" y="11" width="5" height="3" fill="currentColor" strokeWidth={0} /></> },
  layout: { body: <><rect x="3" y="4" width="18" height="16" rx="1" /><path d="M9 4v16M9 11h12" /></> },
  mini: { body: <><rect x="3" y="5" width="18" height="14" rx="1" /><rect x="12" y="12" width="6" height="4" fill="currentColor" strokeWidth={0} /></> },
  expand: { d: 'M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7' },
  sun: { d: 'M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4', body: <circle cx="12" cy="12" r="4" /> },
  moon: { d: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z' },
  filter: { d: 'M4 6h16M7 12h10M10 18h4' },
  close: { d: 'M6 6l12 12M18 6L6 18' },
  chevronDown: { d: 'M6 9l6 6 6-6' },
  globe: { d: 'M3.5 12h17M12 3.5c2.3 2.4 3.4 5.2 3.4 8.5s-1.1 6.1-3.4 8.5M12 3.5c-2.3 2.4-3.4 5.2-3.4 8.5s1.1 6.1 3.4 8.5', body: <circle cx="12" cy="12" r="8.5" /> },
  chevronLeft: { d: 'M15 5l-7 7 7 7', sw: 2.2 },
  chevronRight: { d: 'M9 5l7 7-7 7', sw: 2.2 },
  volHigh: { body: <><path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z" fill="currentColor" /><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11" /></> },
  volLow: { body: <><path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z" fill="currentColor" /><path d="M15.5 9a4 4 0 0 1 0 6" /></> },
  volMute: { body: <><path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z" fill="currentColor" /><path d="M16 9.5l5 5M21 9.5l-5 5" /></> },
  check: { d: 'M5 12.5l4.5 4.5L19 7.5' },
  warning: { d: 'M12 4l9 16H3zM12 10v4M12 17v.5' },
  keyboard: { body: <><rect x="2.5" y="6" width="19" height="12" rx="1.5" /><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10" /></> },
  heart: { d: 'M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z' },
  heartFill: { fill: true, d: 'M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z' },
  folder: { d: 'M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v8.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z' },
  settings: { body: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></> },
  music: { body: <><path d="M9 18V5l11-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="17" cy="16" r="3" /></> },
  target: { body: <><circle cx="12" cy="12" r="7.5" /><circle cx="12" cy="12" r="2.5" fill="currentColor" strokeWidth={0} /></> },
  timer: { body: <><circle cx="12" cy="13" r="7.5" /><path d="M12 9v4l2.5 2M9.5 2.5h5" /></> },
  undo: { d: 'M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11' },
  refresh: { d: 'M20 11a8 8 0 0 0-14.5-4.7L3 9M3 4.5V9h4.5M4 13a8 8 0 0 0 14.5 4.7L21 15M21 19.5V15h-4.5' },
  wave: { d: 'M3 12h3l2.2-6 3.6 12 2.4-7 1.8 3H21' },
  clock: { body: <><circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" /></> },
  image: { body: <><rect x="3.5" y="5" width="17" height="14" rx="1.5" /><path d="M3.5 16l4.5-4.5 4 4 3-3 5.5 5.5" /><circle cx="9" cy="9.5" r="1.4" fill="currentColor" strokeWidth={0} /></> },
  marker: { d: 'M4 20h7M13.5 5.5l5 5M8 16l-1.5-1.5 9-9a1.5 1.5 0 0 1 2 0l1 1a1.5 1.5 0 0 1 0 2l-9 9z' },
  shrink: { d: 'M20 10h-6V4M4 14h6v6M14 10l7-7M10 14l-7 7' },
  sparkle: { d: 'M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9L12 17.5l-1.9-5.1L5 10.5l5.1-1.9zM18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z' },
  headphones: { body: <><path d="M4 15v-3a8 8 0 0 1 16 0v3" /><rect x="3.5" y="14" width="4.5" height="6.5" rx="1.5" /><rect x="16" y="14" width="4.5" height="6.5" rx="1.5" /></> },
} satisfies Record<string, IconDef>;

export type IconName = keyof typeof ICONS;

export const Icon = memo(function Icon({ name, size = 18, style, className }: { name: IconName; size?: number; style?: CSSProperties; className?: string }) {
  const def: IconDef = ICONS[name];
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden className={className} style={{ flex: 'none', ...style }}
      fill={def.fill ? 'currentColor' : 'none'} stroke={def.fill ? undefined : 'currentColor'}
      strokeWidth={def.fill ? undefined : def.sw ?? 2} strokeLinecap="round" strokeLinejoin="round">
      {def.d && <path d={def.d} />}
      {def.body}
    </svg>
  );
});
