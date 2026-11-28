/**
 * Ref-counted control of the backend's 60 Hz viz stream: on only while at least one viz widget is mounted
 * AND the document is visible (minimized / hidden window → off to save CPU).
 */
import { useEffect } from 'react';
import { api } from '@/api';

let consumers = 0;
let enabled = false;
let queued = false;

/** Deferred to a microtask so unmount+mount in one React commit (e.g. mini ↔ full) doesn't flap the stream. */
function sync() {
  if (queued) return;
  queued = true;
  queueMicrotask(apply);
}
function apply() {
  queued = false;
  const want = consumers > 0 && document.visibilityState === 'visible';
  if (want === enabled) return;
  enabled = want;
  void api.setVizEnabled(want);
}

if (typeof document !== 'undefined') document.addEventListener('visibilitychange', sync);

/** Keep the viz stream on while `active` (component mounted & visible). */
export function useVizStream(active: boolean) {
  useEffect(() => {
    if (!active) return;
    consumers++; sync();
    return () => { consumers--; sync(); };
  }, [active]);
}
