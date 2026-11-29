import { api } from '@/api';
import { leaveNpFull } from '@/features/nowplaying-full/store';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';

/** Logical pixels for the native window and the browser preview. */
export const MINI_SIZES = {
  card: { width: 400, height: 330 },
  strip: { width: 420, height: 88 },
} as const;

let nativeChange = Promise.resolve();
function applyMiniWindow(on: boolean) {
  const size = MINI_SIZES[useSettings.getState().miniVariant];
  const apply = () => api.setMiniMode(on, on ? size : undefined);
  // Finish a pending resize before restoring the main window or applying another size.
  nativeChange = nativeChange.then(apply, apply);
  return nativeChange;
}

export async function toggleMini() {
  const on = !useUi.getState().mini;
  // The native window remembers its full size on entry. Leave fullscreen before taking that snapshot.
  if (on) await leaveNpFull();
  useUi.setState({ mini: on });
  await applyMiniWindow(on);
}

useSettings.subscribe((next, prev) => {
  if (next.miniVariant !== prev.miniVariant && useUi.getState().mini) void applyMiniWindow(true);
});
