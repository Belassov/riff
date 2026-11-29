import type { Key } from '@/i18n';
import { reportFailure } from './fail';

interface Options<T> {
  topic: Key;
  save(value: T, current: () => boolean): Promise<void>;
  read?: (current: () => boolean) => Promise<T>;
  publish?: (value: T) => void;
}

/** Serialize full settings snapshots, keeping only the newest unsent edit. */
export function settingsWriter<T>({ topic, save, read, publish }: Options<T>) {
  let revision = 0;
  let confirmed: { value: T } | undefined;
  let queued: { value: T; revision: number; onSaved?: () => void } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;

  function drain(): Promise<void> {
    if (active) return active.then(drain);
    if (!queued || timer !== undefined) return Promise.resolve();
    const job = queued;
    queued = undefined;
    const current = () => job.revision === revision;
    active = commit(job.value, current, job.onSaved).finally(() => { active = undefined; });
    return active.then(drain);
  }

  async function commit(value: T, current: () => boolean, onSaved?: () => void) {
    try {
      await save(value, current);
      confirmed = { value };
    } catch (error) {
      if (current() && read) {
        try { confirmed = { value: await read(current) }; }
        catch (readError) { console.warn(topic, readError); }
      }
      if (!current()) { console.warn(topic, error); return; }
      if (confirmed) publish?.(confirmed.value);
      reportFailure(topic, error, () => {
        if (!current()) return;
        publish?.(value);
        return schedule(value, 0, onSaved);
      });
      return;
    }
    if (current()) onSaved?.();
  }

  function clearTimer() {
    clearTimeout(timer);
    timer = undefined;
  }

  async function flush(): Promise<void> {
    clearTimer();
    await drain();
    // Edits can still arrive while the window waits for an in-flight save.
    if (queued) await flush();
  }

  function schedule(value: T, delay = 0, onSaved?: () => void): Promise<void> {
    queued = { value, revision: ++revision, onSaved };
    clearTimer();
    if (!delay) return drain();
    timer = setTimeout(() => { timer = undefined; void drain(); }, delay);
    return Promise.resolve();
  }

  return {
    schedule, flush,
    get revision() { return revision; },
    get busy() { return !!queued || !!active; },
    acknowledge(value: T) { confirmed = { value }; },
  };
}
