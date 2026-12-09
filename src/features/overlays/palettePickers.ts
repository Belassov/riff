/**
 * Two-step command pickers for Ctrl+K (Palette): one clean entry per setting/enum instead of dozens
 * of flat «Style: X», «EQ: Y», «Sleep: N» rows. Selecting a picker switches the palette into a
 * filtered option list with active checkmarks; Esc / Backspace on an empty input steps back.
 */
import type { CrossfeedLevel, ShuffleMode } from '@/api/types';
import type { Command } from '@/commands/registry';
import type { IconName } from '@/components/Icon';
import { getLang, inEnglish, lower, t } from '@/i18n';
import { SearchIndex } from '@/lib/searchIndex';
import { STYLES } from '@/lib/styles';
import type { SortKey } from '@/lib/search';
import { ALBUM_SORTS, CARD_SIZES, setAlbumSort, setCardSize } from '@/features/library/albumSort';
import { setCrossfeed, setShuffleMode } from '@/features/listening/actions';
import { crossfeedLabel, shuffleModeLabel } from '@/features/listening/labels';
import { sorter } from '@/features/playlist/trackList';
import { cancelSleep, hasPlayingAlbum, promptCustomSleep, SLEEP_PRESETS, startSleep, startSleepAfterAlbum, useSleep } from '@/features/transport/sleep';
import { patchAudio, useAudio } from '@/store/audio';
import { allEqPresetNames, ensureEqLoaded, presetLabel, useEq } from '@/store/eq';
import { ensureHeadphonesLoaded, useHeadphones } from '@/store/headphones';
import { MINI_VARIANTS, PANEL_COVERS, useSettings } from '@/store/settings';
import { openOverlay, toast, useUi } from '@/store/ui';

export interface PickerOption {
  key: string;
  label: string;
  secondary?: string;
  active?: boolean;
  /** Keep the picker open after choosing (e.g. toggling mode before picking a device). */
  keepOpen?: boolean;
  run: () => void | Promise<void>;
}

export interface PalettePicker {
  id: string;
  group: Command['group'];
  icon: IconName;
  title: () => string;
  keywords: () => string;
  english: () => string;
  enabled?: () => boolean;
  onOpen?: () => void;
  options: () => PickerOption[];
}

const SHUFFLE_MODES: ShuffleMode[] = ['random', 'smart', 'albums'];
const CROSSFEED_LEVELS: CrossfeedLevel[] = ['off', 'light', 'medium', 'strong'];
const PL_SORTS: Array<[SortKey, () => string]> = [
  ['artist', () => t('playlist.table.colArtist')],
  ['title', () => t('playlist.table.colTitle')],
  ['album', () => t('playlist.table.colAlbum')],
  ['year', () => t('playlist.table.colYear')],
  ['dur', () => t('playlist.table.colTime')],
];

export const PALETTE_PICKERS: readonly PalettePicker[] = [
  {
    id: 'style',
    group: 'view',
    icon: 'layout',
    title: () => t('overlays.palette.picker.style'),
    keywords: () => t('overlays.palette.picker.styleKw'),
    english: () => inEnglish(() => `${t('overlays.palette.picker.style')} ${t('overlays.palette.picker.styleKw')}`),
    options: () => {
      const cur = useSettings.getState().style;
      return STYLES.map((st) => ({
        key: st.id,
        label: st.name,
        secondary: st.description,
        active: cur === st.id,
        run: () => useSettings.getState().set({ style: st.id }),
      }));
    },
  },
  {
    id: 'eqPreset',
    group: 'sound',
    icon: 'eq',
    title: () => t('overlays.palette.picker.eqPreset'),
    keywords: () => t('overlays.palette.picker.eqPresetKw'),
    english: () => inEnglish(() => `${t('overlays.palette.picker.eqPreset')} ${t('overlays.palette.picker.eqPresetKw')}`),
    onOpen: () => { void ensureEqLoaded(); },
    options: () => {
      const eq = useEq.getState().eq;
      return allEqPresetNames().map((name) => ({
        key: name,
        label: presetLabel(name),
        active: eq.enabled && eq.preset === name,
        run: async () => {
          await ensureEqLoaded();
          useEq.getState().applyPreset(name);
          toast(t('player.np.eqToast', { name: presetLabel(name) }));
        },
      }));
    },
  },
  {
    id: 'sleep',
    group: 'playback',
    icon: 'timer',
    title: () => t('overlays.palette.picker.sleep'),
    keywords: () => t('overlays.palette.picker.sleepKw'),
    english: () => inEnglish(() => `${t('overlays.palette.picker.sleep')} ${t('overlays.palette.picker.sleepKw')}`),
    options: () => {
      const { endsAt, minutes, afterAlbum } = useSleep.getState();
      const opts: PickerOption[] = [];
      if (endsAt != null || afterAlbum) {
        opts.push({ key: 'off', label: t('player.cmd.sleepOff'), run: () => cancelSleep() });
      }
      if (hasPlayingAlbum() || afterAlbum) {
        opts.push({ key: 'album', label: t('player.sleep.afterAlbum'), active: afterAlbum, run: () => startSleepAfterAlbum() });
      }
      for (const m of SLEEP_PRESETS) {
        opts.push({
          key: `m${m}`,
          label: t('common.unit.min', { v: String(m) }),
          active: endsAt != null && minutes === m,
          run: () => startSleep(m),
        });
      }
      opts.push({ key: 'custom', label: t('player.sleep.customMenu'), run: () => void promptCustomSleep() });
      return opts;
    },
  },
  {
    id: 'outputDevice',
    group: 'sound',
    icon: 'volHigh',
    title: () => t('overlays.palette.picker.outputDevice'),
    keywords: () => t('overlays.palette.picker.outputDeviceKw'),
    english: () => inEnglish(() => `${t('overlays.palette.picker.outputDevice')} ${t('overlays.palette.picker.outputDeviceKw')}`),
    onOpen: () => { const a = useAudio.getState(); void a.load(); void a.loadDevices(); },
    options: () => {
      const { s, devices, deviceList } = useAudio.getState();
      const def = devices?.find((d) => d.isDefault);
      const opts: PickerOption[] = [{
        key: 'default',
        label: def ? t('settings.sound.output.defaultNamed', { name: def.name }) : t('settings.sound.output.defaultName'),
        secondary: t('settings.sound.output.device.label'),
        active: !s?.deviceId,
        run: () => patchAudio({ deviceId: null }),
      }];
      for (const d of devices ?? []) {
        opts.push({
          key: `d:${d.id}`,
          label: d.name,
          secondary: d.isDefault ? t('settings.sound.output.defaultName') : undefined,
          active: s?.deviceId === d.id,
          run: () => patchAudio({ deviceId: d.id }),
        });
      }
      if (deviceList === 'loading' && !devices?.length) {
        opts.push({ key: 'loading', label: t('common.state.loading'), run: () => {} });
      }
      opts.push(
        {
          key: 'mode:shared',
          label: t('settings.sound.output.shared'),
          secondary: t('settings.sound.output.mode.label'),
          active: (s?.mode ?? 'shared') === 'shared',
          run: () => patchAudio({ mode: 'shared' }),
        },
        {
          key: 'mode:exclusive',
          label: t('settings.sound.output.exclusive'),
          secondary: t('settings.sound.output.mode.label'),
          active: s?.mode === 'exclusive',
          run: () => patchAudio({ mode: 'exclusive' }),
        },
      );
      return opts;
    },
  },
  {
    id: 'playlistSort',
    group: 'playlist',
    icon: 'music',
    title: () => t('overlays.palette.picker.playlistSort'),
    keywords: () => t('overlays.palette.picker.playlistSortKw'),
    english: () => inEnglish(() => `${t('overlays.palette.picker.playlistSort')} ${t('overlays.palette.picker.playlistSortKw')}`),
    enabled: () => useSettings.getState().view === 'playlist' && !!sorter.current,
    options: () => {
      const pid = useUi.getState().activePlaylistId;
      const cur = useSettings.getState().sorts[pid];
      return [
        ...PL_SORTS.map(([key, label]): PickerOption => ({
          key,
          label: label(),
          secondary: cur?.key === key ? (cur.dir === 1 ? '↑' : '↓') : undefined,
          active: cur?.key === key,
          run: () => { sorter.current?.(key); },
        })),
        {
          key: 'none',
          label: t('playlist.cmd.sortNone'),
          active: !cur?.key,
          run: () => { sorter.current?.(null); toast(t('playlist.cmd.sortNoneToast')); },
        },
      ];
    },
  },
  {
    id: 'albumSort',
    group: 'library',
    icon: 'folder',
    title: () => t('overlays.palette.picker.albumSort'),
    keywords: () => t('overlays.palette.picker.albumSortKw'),
    english: () => inEnglish(() => `${t('overlays.palette.picker.albumSort')} ${t('overlays.palette.picker.albumSortKw')}`),
    options: () => {
      const cur = useSettings.getState().albumSort;
      return ALBUM_SORTS.map(([k, l]) => ({
        key: k,
        label: t(l),
        active: cur === k,
        run: () => setAlbumSort(k),
      }));
    },
  },
  {
    id: 'cardSize',
    group: 'view',
    icon: 'layout',
    title: () => t('overlays.palette.picker.cardSize'),
    keywords: () => t('overlays.palette.picker.cardSizeKw'),
    english: () => inEnglish(() => `${t('overlays.palette.picker.cardSize')} ${t('overlays.palette.picker.cardSizeKw')}`),
    options: () => {
      const cur = useSettings.getState().albumCardSize;
      return CARD_SIZES.map(([k, l]) => ({
        key: k,
        label: t(l),
        active: cur === k,
        run: () => setCardSize(k),
      }));
    },
  },
  {
    id: 'shuffleMode',
    group: 'playback',
    icon: 'shuffle',
    title: () => t('overlays.palette.picker.shuffleMode'),
    keywords: () => t('overlays.palette.picker.shuffleModeKw'),
    english: () => inEnglish(() => `${t('overlays.palette.picker.shuffleMode')} ${t('overlays.palette.picker.shuffleModeKw')}`),
    onOpen: () => { void useAudio.getState().load(); },
    options: () => {
      const cur = useAudio.getState().s?.shuffleMode ?? 'random';
      return SHUFFLE_MODES.map((mode) => ({
        key: mode,
        label: shuffleModeLabel(mode),
        active: cur === mode,
        run: () => setShuffleMode(mode),
      }));
    },
  },
  {
    id: 'crossfeed',
    group: 'sound',
    icon: 'eq',
    title: () => t('overlays.palette.picker.crossfeed'),
    keywords: () => t('overlays.palette.picker.crossfeedKw'),
    english: () => inEnglish(() => `${t('overlays.palette.picker.crossfeed')} ${t('overlays.palette.picker.crossfeedKw')}`),
    onOpen: () => { ensureHeadphonesLoaded(); },
    options: () => {
      const cur = useHeadphones.getState().s?.crossfeed ?? 'off';
      return CROSSFEED_LEVELS.map((level) => ({
        key: level,
        label: crossfeedLabel(level),
        active: cur === level,
        run: () => setCrossfeed(level),
      }));
    },
  },
  {
    id: 'panelCover',
    group: 'view',
    icon: 'layout',
    title: () => t('overlays.palette.picker.panelCover'),
    keywords: () => t('settings.elsewhere.panelCover.kw'),
    english: () => inEnglish(() => `${t('overlays.palette.picker.panelCover')} ${t('settings.elsewhere.panelCover.kw')}`),
    options: () => {
      const cur = useSettings.getState().panels.cover;
      return PANEL_COVERS.map((cover) => ({
        key: cover,
        label: t(`overlays.layout.coverSize.${cover}`),
        active: cur === cover,
        run: () => {
          const s = useSettings.getState();
          s.set({ panels: { ...s.panels, cover } });
          toast(t('overlays.cmd.panelCover', { size: lower(t(`overlays.layout.coverSize.${cover}`)) }), {
            label: t('common.action.configure'),
            run: () => openOverlay('layout'),
          });
        },
      }));
    },
  },
  {
    id: 'miniVariant',
    group: 'view',
    icon: 'mini',
    title: () => t('overlays.palette.picker.miniVariant'),
    keywords: () => t('settings.elsewhere.miniVariant.kw'),
    english: () => inEnglish(() => `${t('overlays.palette.picker.miniVariant')} ${t('settings.elsewhere.miniVariant.kw')}`),
    options: () => {
      const cur = useSettings.getState().miniVariant;
      return MINI_VARIANTS.map((miniVariant) => ({
        key: miniVariant,
        label: t(`overlays.layout.miniVariant.${miniVariant}`),
        active: cur === miniVariant,
        run: () => {
          useSettings.getState().set({ miniVariant });
          if (!useUi.getState().mini) {
            toast(t('overlays.cmd.miniVariant', { variant: lower(t(`overlays.layout.miniVariant.${miniVariant}`)) }), {
              label: t('common.action.configure'),
              run: () => openOverlay('layout'),
            });
          }
        },
      }));
    },
  },
];

let cache: { lang: string; index: SearchIndex<PalettePicker> } | null = null;

export function pickerIndex() {
  const lang = getLang();
  if (!cache || cache.lang !== lang) {
    cache = {
      lang,
      index: new SearchIndex(
        [...PALETTE_PICKERS],
        (p) => [p.title(), p.keywords(), p.english()],
        [1, 0.75, 0.65],
      ),
    };
  }
  return cache.index;
}

export const getPicker = (id: string) => PALETTE_PICKERS.find((p) => p.id === id);
