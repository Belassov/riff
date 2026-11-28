/** Format badge «FLAC 24/96» with an output-path tooltip (device, WASAPI mode, rate, bit-perfect). Click → track details. */
import { memo } from 'react';
import type { OutputInfo, Track } from '@/api/types';
import { Icon } from '@/components/Icon';
import { t, useT } from '@/i18n';
import { formatBadge, khzNum } from '@/lib/format';
import { ruName } from '@/features/headphones/HpChip';
import { hpActive, useHeadphones } from '@/store/headphones';
import { usePlayer } from '@/store/player';
import { useUi } from '@/store/ui';

const khz = (sr: number) => t('common.unit.khz', { v: khzNum(sr) });

export function outputLines(o: OutputInfo): Array<[string, string]> {
  return [
    [t('player.badge.device'), o.deviceName],
    [t('player.badge.mode'), o.mode === 'exclusive' ? t('player.badge.exclusive') : t('player.badge.shared')],
    [t('player.badge.output'), `${khz(o.sampleRate)} · ${t('common.unit.bit', { v: String(o.bitDepth) })}`],
  ];
}

export const FormatBadge = memo(function FormatBadge({ track }: { track: Track }) {
  const t = useT();
  const output = usePlayer((s) => s.output);
  const hp = useHeadphones((s) => (hpActive(s) ? s.s!.profile!.name : null));
  return (
    <div className="tr-badge-wrap">
      <button
        className="badge tr-badge"
        onClick={() => useUi.setState({ overlay: 'details', detailsTrackId: track.id, menu: null })}
        aria-label={t('player.badge.aria', { fmt: formatBadge(track) })}
      >
        {formatBadge(track)}
      </button>
      <div className="tr-tip surface" role="tooltip">
        <div className="tr-tip-head mono">{formatBadge(track)} · {khz(track.sampleRate)}{track.bitDepth ? ` · ${t('common.unit.bit', { v: String(track.bitDepth) })}` : ''}</div>
        {output ? (
          <>
            {outputLines(output).map(([k, v]) => (
              <div key={k} className="tr-tip-row"><span className="label">{k}</span><span className="ellipsis">{v}</span></div>
            ))}
            {hp && <div className="tr-tip-row"><span className="label">HP</span><span className="ellipsis">{t('player.badge.correction', { name: ruName(hp) })}</span></div>}
            <div className={`tr-tip-bp ${output.bitPerfect ? 'on' : ''}`}>
              <Icon name={output.bitPerfect ? 'check' : 'warning'} size={14} />
              {output.bitPerfect ? t('player.badge.bitPerfect') : t('player.badge.notBitPerfect')}
            </div>
          </>
        ) : (
          <div className="tr-tip-row muted">{t('player.badge.noDevice')}</div>
        )}
        <div className="tr-tip-foot label">{t('player.badge.foot')}</div>
      </div>
    </div>
  );
});
