import { useT } from '@/i18n';

export function FailureNotice({ text, retry, className = 'set-btns' }: { text: string; retry: () => void; className?: string }) {
  const t = useT();
  return <div className={className} role="alert"><span>{text}</span><button className="btn btn-sm" onClick={retry}>{t('common.action.retry')}</button></div>;
}
