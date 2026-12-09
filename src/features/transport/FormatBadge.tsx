/** Format badge «FLAC 24/96» with an output-path tooltip (device, WASAPI mode, rate, bit-perfect). Click → track details, right-click → quick output switcher. */
import { memo } from 'react';
import type { OutputInfo, Track } from '@/api/types';
import { Icon } from '@/components/Icon';
import { t, useT } from '@/i18n';
import { formatBadge, khzNum } from '@/lib/format';
import { ruName } from '@/features/headphones/HpChip';
import { openSettings } from '@/features/overlays/settingsNav';
import { patchAudio, useAudio } from '@/store/audio';
import { hpActive, useHeadphones } from '@/store/headphones';
import { usePlayer } from '@/store/player';
import { useUi, type MenuItem } from '@/store/ui';

const khz = (sr: number) => t('common.unit.khz', { v: khzNum(sr) });

export function outputLines(o: OutputInfo): Array<[string, string]> {
  return [
    [t('player.badge.device'), o.deviceName],
    [t('player.badge.mode'), o.mode === 'exclusive' ? t('player.badge.exclusive') : t('player.badge.shared')],
    [t('player.badge.output'), `${khz(o.sampleRate)} · ${t('common.unit.bit', { v: String(o.bitDepth) })}`],
  ];
}

async function openOutputMenu(x: number, y: number) {
  const st = useAudio.getState();
  if (!st.s || st.devices === null) await Promise.all([st.load(), st.devices === null ? st.loadDevices() : Promise.resolve()]);
  const { s, devices } = useAudio.getState();
  const def = devices?.find((d) => d.isDefault);
  const items: MenuItem[] = [
    {
      label: def ? t('settings.sound.output.defaultNamed', { name: def.name }) : t('settings.sound.output.defaultName'),
      mark: !s?.deviceId ? '✓' : undefined,
      run: () => { void patchAudio({ deviceId: null }); },
    },
    ...(devices ?? []).map((d): MenuItem => ({
      label: d.name,
      mark: s?.deviceId === d.id ? '✓' : undefined,
      run: () => { void patchAudio({ deviceId: d.id }); },
    })),
    { t: 'sep' },
    {
      label: t('settings.sound.output.shared'),
      mark: (s?.mode ?? 'shared') === 'shared' ? '✓' : undefined,
      run: () => { void patchAudio({ mode: 'shared' }); },
    },
    {
      label: t('settings.sound.output.exclusive'),
      mark: s?.mode === 'exclusive' ? '✓' : undefined,
      run: () => { void patchAudio({ mode: 'exclusive' }); },
    },
    { t: 'sep' },
    { label: t('player.errorBar.soundSettings'), run: () => openSettings('sound') },
  ];
  useUi.setState({ menu: { kind: 'custom', x, y, title: t('settings.sound.output.device.label'), items } });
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
        onContextMenu={(e) => { e.preventDefault(); void openOutputMenu(e.clientX, e.clientY); }}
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
