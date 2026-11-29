import { FailureNotice } from '@/components/FailureNotice';
import { useT } from '@/i18n';
import { retryHistorySync, useHistorySync } from './actions';

export function HistorySyncNotice({ className }: { className?: string }) {
  const t = useT();
  const failed = useHistorySync((s) => s.failed);
  return failed ? <FailureNotice className={className} text={t('common.failure.save', { topic: t('stats.historyTopic') })} retry={retryHistorySync} /> : null;
}
