/**
 * Language picker: «System default (English)» + every supported language in its own name. Saves
 * `settings.language` (ui.json); main.tsx applies it at once (src/i18n/boot.ts). Used in Settings → System and
 * on the first-run screen (features/library/LibraryEmpty.tsx).
 */
import { useEffect, useState } from 'react';
import { Icon } from '@/components/Icon';
import { LANGS, useT, type Lang } from '@/i18n';
import { systemLanguage } from '@/i18n/boot';
import { useSettings } from '@/store/settings';
import './languageSelect.css';

export function LanguageSelect({ compact }: { compact?: boolean }) {
  const t = useT();
  const value = useSettings((s) => s.language);
  const [sys, setSys] = useState<Lang | null>(null);
  useEffect(() => { void systemLanguage().then(setSys); }, []);
  const sysName = LANGS.find((l) => l.code === sys)?.name;
  return (
    <div className={`field set-select lang-select ${compact ? 'compact' : ''}`}>
      <Icon name="globe" size={15} />
      <select value={value ?? ''} aria-label={t('common.lang.label')} data-lang-select
        onChange={(e) => useSettings.getState().set({ language: e.target.value || null })}>
        <option value="">{sysName ? t('common.lang.systemWith', { name: sysName }) : t('common.lang.system')}</option>
        {LANGS.map((l) => <option key={l.code} value={l.code} lang={l.code}>{l.name}</option>)}
      </select>
      <Icon name="chevronDown" size={14} />
    </div>
  );
}
