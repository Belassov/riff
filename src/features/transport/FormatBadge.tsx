/** Format badge «FLAC 24/96» with an output-path tooltip (device, WASAPI mode, rate, bit-perfect). Click → track details. */
import { memo } from 'react';
import type { OutputInfo, Track } from '@/api/types';
import { Icon } from '@/components/Icon';
import { formatBadge } from '@/lib/format';
import { ruName } from '@/features/headphones/HeadphonesTab';
import { hpActive, useHeadphones } from '@/store/headphones';
import { usePlayer } from '@/store/player';
import { useUi } from '@/store/ui';

const khz = (sr: number) => `${(sr / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} кГц`;

export function outputLines(o: OutputInfo): Array<[string, string]> {
  return [
    ['Устройство', o.deviceName],
    ['Режим', o.mode === 'exclusive' ? 'WASAPI монопольный' : 'WASAPI общий (микшер Windows)'],
    ['Вывод', `${khz(o.sampleRate)} · ${o.bitDepth} бит`],
  ];
}

export const FormatBadge = memo(function FormatBadge({ track }: { track: Track }) {
  const output = usePlayer((s) => s.output);
  const hp = useHeadphones((s) => (hpActive(s) ? s.s!.profile!.name : null));
  return (
    <div className="tr-badge-wrap">
      <button
        className="badge tr-badge"
        onClick={() => useUi.setState({ overlay: 'details', detailsTrackId: track.id, menu: null })}
        aria-label={`Формат ${formatBadge(track)} — сведения о треке`}
      >
        {formatBadge(track)}
      </button>
      <div className="tr-tip surface" role="tooltip">
        <div className="tr-tip-head mono">{formatBadge(track)} · {khz(track.sampleRate)}{track.bitDepth ? ` · ${track.bitDepth} бит` : ''}</div>
        {output ? (
          <>
            {outputLines(output).map(([k, v]) => (
              <div key={k} className="tr-tip-row"><span className="label">{k}</span><span className="ellipsis">{v}</span></div>
            ))}
            {hp && <div className="tr-tip-row"><span className="label">HP</span><span className="ellipsis">Коррекция: {ruName(hp)}</span></div>}
            <div className={`tr-tip-bp ${output.bitPerfect ? 'on' : ''}`}>
              <Icon name={output.bitPerfect ? 'check' : 'warning'} size={14} />
              {output.bitPerfect ? 'Bit-perfect: без обработки' : 'Не bit-perfect: EQ / коррекция / ReplayGain / громкость или микшер'}
            </div>
          </>
        ) : (
          <div className="tr-tip-row muted">Устройство вывода не выбрано</div>
        )}
        <div className="tr-tip-foot label">Клик — сведения о треке</div>
      </div>
    </div>
  );
});
