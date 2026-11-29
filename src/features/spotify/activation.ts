import { setSpotifyEnabled } from '@/api';
import { useSettings } from '@/store/settings';

type Runtime = typeof import('./runtime');
let runtime: Runtime | undefined;
let ready: Promise<Runtime | undefined> = Promise.resolve(undefined);

export const spotifyLoggedIn = () => !!runtime?.useSpotify.getState().status?.loggedIn;
export const loadSpotifyPalette = () => import('./palette').then((m) => ({ default: m.SpotifyPaletteSource }));

/** Run a command once the adapter and the backend are ready for the current enable cycle. */
export function withSpotify(run: (spotify: Runtime) => void | Promise<void>): Promise<void> {
  const enabling = ready;
  return enabling.then((spotify) => {
    if (spotify && enabling === ready) return run(spotify);
  });
}

/** Called once after loading settings. Serialize toggles so the backend ends up with the latest value. */
export function startSpotify() {
  let reporting = Promise.resolve();
  const sync = (on: boolean) => {
    reporting = reporting.then(() => setSpotifyEnabled(on)).catch(() => {});
    if (!on) {
      ready = Promise.resolve(undefined);
      runtime?.resetSpotifyStatus();
      return;
    }
    const enabling = Promise.all([reporting, import('./runtime')]).then(([, spotify]) => {
      if (enabling !== ready) return;
      runtime = spotify;
      spotify.initSpotify();
      return spotify;
    }).catch(() => undefined);
    ready = enabling;
  };
  useSettings.subscribe((next, prev) => {
    if (next.spotifyEnabled !== prev.spotifyEnabled) sync(next.spotifyEnabled);
  });
  sync(useSettings.getState().spotifyEnabled);
}
