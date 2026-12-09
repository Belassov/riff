import { t, type Key } from '@/i18n';
import { toast } from '@/store/ui';

/** Show a localized failure, keeping diagnostic detail in the console. */
export function reportFailure(topic: Key, error: unknown, retry?: () => void | Promise<unknown>, kind: 'save' | 'load' | 'run' = 'save') {
  console.warn(topic, error);
  toast(t(`common.failure.${kind}`, { topic: t(topic) }), retry && {
    label: t('common.action.retry'),
    run: () => { void Promise.resolve().then(retry).catch((err) => reportFailure(topic, err, retry, kind)); },
  }, undefined, true);
}
