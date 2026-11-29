import { useSettings } from '@/store/settings';

/** Keys that represent pages instead of track lists. */
export const isPageKey = (key: string) => key === 'albums' || key === 'search' || key === 'account';

export function selectSpotifyList(key: string) {
  useSettings.getState().set({ view: 'spotify', spotifyList: key });
}
