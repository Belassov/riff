/**
 * Settings → «Звук»: Вывод (устройство, режим) · Громкость треков (ReplayGain) · Переходы · Воспроизведение
 * (перемешивание, автопродолжение, таймер сна) · Эквалайзер (link — the curve and Авто-EQ live in the EQ modal).
 * State: store/audio.ts (the one mirror of the backend's audio.json — palette commands write through it too).
 */
import { useEffect, useState } from 'react';
import type { AudioSettings, ReplayGainMode } from '@/api/types';
import { Icon } from '@/components/Icon';
import { FailureNotice } from '@/components/FailureNotice';
import { HSlider, Segment, ToggleRow } from '@/features/overlays/shared';
import { shuffleHint, shuffleModes } from '@/features/listening/labels';
import { fmtNum, t as tt, useT } from '@/i18n';
import { khzNum } from '@/lib/format';
import { cancelSleep, hasPlayingAlbum, promptCustomSleep, sleepLeftText, SLEEP_PRESETS, startSleep, startSleepAfterAlbum, useSleep } from '@/features/transport/sleep';
import { useAudio } from '@/store/audio';
import { presetLabel, useEq, ensureEqLoaded } from '@/store/eq';
import { hpActive, useHeadphones } from '@/store/headphones';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { openOverlay } from '@/store/ui';
import { fixOutputVolume } from './fixOutputVolume';
import { fmtDb, rgApplied } from './rg';
import { Action, Adv, Choice, Line, Row, Sec } from './rows';

const rgOptions = (): Array<[ReplayGainMode, string]> => [['off', tt('settings.sound.rg.off')], ['track', tt('settings.sound.rg.track')], ['album', tt('settings.sound.rg.album')], ['auto', tt('settings.sound.rg.auto')]];
const AUTO_EQ_LABEL = { off: 'settings.sound.eq.autoOff', playlist: 'settings.sound.eq.autoPlaylist', album: 'settings.sound.eq.autoAlbum' } as const;
const secs = (v: number) => (v ? tt('common.unit.sec', { v: fmtNum(v, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) }) : tt('settings.sound.off'));

export function SoundTab() {
  const t = useT();
  const audio = useAudio((x) => x.s);
  const devices = useAudio((x) => x.devices);
  const loadFailed = useAudio((x) => x.loadFailed);
  const deviceList = useAudio((x) => x.deviceList);
  const followPlayback = useSettings((x) => x.followPlayback);
  useEffect(() => { const st = useAudio.getState(); void st.load(); void st.loadDevices(); }, []);
  if (!audio) return <div className="muted set-loading">{loadFailed
    ? <FailureNotice text={t('common.failure.load', { topic: t('settings.failureTopics.audio') })} retry={() => void useAudio.getState().load()} />
    : t('common.state.loading')}</div>;
  const update = useAudio.getState().update;
  const def = devices?.find((d) => d.isDefault);
  const dev = devices?.find((d) => d.id === audio.deviceId) ?? def;
  const rates = dev?.exclusiveRates ?? [];
  const rgOff = audio.replayGain === 'off';
  const shuffle = audio.shuffleMode ?? 'random';
  return (
    <>
      <Sec title={t('settings.sound.output.sec')} kw={t('settings.sound.output.secKw')}>
        <Row id="audio.device" label={t('settings.sound.output.device.label')} kw={t('settings.sound.output.device.kw')}>
          <div className="set-dev-row">
            <div className="field set-select">
              <Icon name="volHigh" size={15} />
              <select value={audio.deviceId ?? ''} onChange={(e) => update({ deviceId: e.target.value || null })} aria-label={t('settings.sound.output.device.label')}>
                <option value="">{def ? t('settings.sound.output.defaultNamed', { name: def.name }) : t('settings.sound.output.defaultName')}</option>
                {audio.deviceId && !devices?.some((d) => d.id === audio.deviceId) && <option value={audio.deviceId}>{audio.deviceId}</option>}
                {devices?.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
              <Icon name="chevronDown" size={14} />
            </div>
            <button type="button" className="icon-btn set-dev-refresh" disabled={deviceList === 'loading'}
              title={t('settings.sound.output.refreshDevices')} aria-label={t('settings.sound.output.refreshDevices')}
              onClick={() => void useAudio.getState().loadDevices()}><Icon name="refresh" size={15} /></button>
          </div>
          {deviceList === 'loading' && <div className="set-hint" role="status">{t('common.state.loading')}</div>}
          {deviceList === 'error' && <FailureNotice text={t('common.failure.load', { topic: t('settings.failureTopics.devices') })} retry={() => void useAudio.getState().loadDevices()} />}
          {deviceList === 'ready' && devices?.length === 0 && <div className="set-hint">{t('settings.sound.output.noDevices')}</div>}
        </Row>
        <Row id="audio.mode" label={t('settings.sound.output.mode.label')} kw={t('settings.sound.output.mode.kw')}>
          <Choice hint={t(audio.mode === 'shared' ? 'settings.sound.output.hintShared' : 'settings.sound.output.hintExclusive')}>
            <Segment label={t('settings.sound.output.mode.label')} value={audio.mode} options={[['shared', t('settings.sound.output.shared')], ['exclusive', t('settings.sound.output.exclusive')]]} onChange={(mode) => update({ mode })} />
          </Choice>
          <OutputStatus audio={audio} onFix={update} />
        </Row>
        {audio.mode === 'exclusive' && rates.length > 0 && (
          <Adv id="sound.output">
            <Row id="audio.exclusiveRates" label={t('settings.sound.output.ratesLabel')} kw={t('settings.sound.output.ratesKw')}>
              <div className="set-choice-l">{t('settings.sound.output.ratesLabel')}</div>
              <div className="set-hint mono">{t('common.unit.khz', { v: rates.map(khzNum).join(' · ') })}</div>
            </Row>
          </Adv>
        )}
      </Sec>

      <Sec title={t('settings.sound.rg.sec')} kw={t('settings.sound.rg.secKw')}>
        <Row id="audio.replayGain" label={t('settings.sound.rg.label')} kw={t('settings.sound.rg.kw')}>
          <Choice hint={t('settings.sound.rg.hint')}>
            <Segment label={t('settings.sound.rg.label')} value={audio.replayGain} options={rgOptions()} onChange={(replayGain) => update({ replayGain })} />
          </Choice>
          <RgNow audio={audio} />
        </Row>
        <Adv id="sound.rg">
          <Row id="audio.rgPreamp" label={t('settings.sound.rg.preamp.label')} kw={t('settings.sound.rg.preamp.kw')}>
            <Line label={t('settings.sound.rg.preamp.label')} hint={t('settings.sound.rg.preamp.hint')} dim={rgOff}>
              <HSlider label={t('settings.sound.rg.preamp.aria')} min={-12} max={12} step={0.5} value={audio.rgPreamp} onChange={(rgPreamp) => update({ rgPreamp }, true)} width={180} format={fmtDb} />
              <span className="mono set-val">{fmtDb(audio.rgPreamp)}</span>
            </Line>
          </Row>
          <Row id="audio.rgPreampNoTags" label={t('settings.sound.rg.noTags.label')} kw={t('settings.sound.rg.noTags.kw')}>
            <Line label={t('settings.sound.rg.noTags.short')} hint={t('settings.sound.rg.noTags.hint')} dim={rgOff}>
              <HSlider label={t('settings.sound.rg.noTags.aria')} min={-12} max={12} step={0.5} value={audio.rgPreampNoTags ?? 0} onChange={(rgPreampNoTags) => update({ rgPreampNoTags }, true)} width={180} format={fmtDb} />
              <span className="mono set-val">{fmtDb(audio.rgPreampNoTags ?? 0)}</span>
            </Line>
          </Row>
          <Row id="audio.rgPreventClip" label={t('settings.sound.rg.preventClip.label')} kw={t('settings.sound.rg.preventClip.kw')}>
            <ToggleRow label={t('settings.sound.rg.preventClip.label')} hint={t('settings.sound.rg.preventClip.hint')} on={audio.rgPreventClip} onChange={(rgPreventClip) => update({ rgPreventClip })} disabled={rgOff} />
          </Row>
        </Adv>
      </Sec>

      <Sec title={t('settings.sound.transitions.sec')}>
        <Row id="audio.gapless" label={t('settings.sound.transitions.gapless.label')} kw={t('settings.sound.transitions.gapless.kw')}>
          <ToggleRow label={t('settings.sound.transitions.gapless.label')} hint={t('settings.sound.transitions.gapless.hint')} on={audio.gapless} onChange={(gapless) => update({ gapless })} />
        </Row>
        <Row id="audio.crossfade" label={t('settings.sound.transitions.crossfade.label')} kw={t('settings.sound.transitions.crossfade.kw')}>
          <Line label={t('settings.sound.transitions.crossfade.label')} hint={t('settings.sound.transitions.crossfade.hint')}>
            <HSlider label={t('settings.sound.transitions.crossfade.aria')} min={0} max={10} step={0.5} value={audio.crossfadeMs / 1000} onChange={(s) => update({ crossfadeMs: Math.round(s * 1000) }, true)} width={180} format={secs} />
            <span className="mono set-val">{secs(audio.crossfadeMs / 1000)}</span>
          </Line>
        </Row>
      </Sec>

      <Sec title={t('settings.sound.playback.sec')}>
        <Row id="audio.shuffleMode" label={t('settings.sound.playback.shuffle.label')} kw={t('settings.sound.playback.shuffle.kw')}>
          <Choice label={t('settings.sound.playback.shuffle.label')} hint={shuffleHint(shuffle)}>
            <Segment label={t('settings.sound.playback.shuffle.label')} value={shuffle} options={shuffleModes()} onChange={(shuffleMode) => update({ shuffleMode })} />
          </Choice>
        </Row>
        <Row id="audio.autoContinue" label={t('settings.sound.playback.autoContinue.label')} kw={t('settings.sound.playback.autoContinue.kw')}>
          <ToggleRow label={t('settings.sound.playback.autoContinue.label')} hint={t('settings.sound.playback.autoContinue.hint')}
            on={!!audio.autoContinue} onChange={(autoContinue) => update({ autoContinue })} />
        </Row>
        <Row id="ui.followPlayback" label={t('playlist.follow.label')} kw={t('settings.elsewhere.followPlayback.kw')}>
          <ToggleRow label={t('playlist.follow.label')} hint={t('playlist.follow.hint')} on={followPlayback} onChange={(v) => useSettings.getState().set({ followPlayback: v })} />
        </Row>
        <SleepRow />
      </Sec>

      <section className="set-sec set-sec-compact">
        <EqLink />
      </section>
    </>
  );
}

/** «Таймер сна»: the canonical home of the timer (also: right-click the time readout, palette). */
function SleepRow() {
  const t = useT();
  const minutes = useSleep((s) => s.minutes);
  const on = useSleep((s) => s.endsAt != null);
  const afterAlbum = useSleep((s) => s.afterAlbum);
  const trackId = usePlayer((s) => s.trackId);
  const [, tick] = useState(0);
  useEffect(() => { if (!on) return; const id = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(id); }, [on]);
  const canAlbum = trackId != null && hasPlayingAlbum();
  const presetMatch = on && minutes != null && SLEEP_PRESETS.includes(minutes);
  const options: Array<[string, string]> = [
    ['0', t('settings.sound.rg.off')],
    ...SLEEP_PRESETS.map((m) => [String(m), String(m)] as [string, string]),
    ...(on && !presetMatch ? [['active', sleepLeftText()] as [string, string]] : []),
    ...(canAlbum || afterAlbum ? [['album', t('player.sleep.albumShort')] as [string, string]] : []),
    ['custom', '…'],
  ];
  const value = afterAlbum ? 'album' : on ? (presetMatch ? String(minutes) : 'active') : '0';
  const hint = afterAlbum ? t('player.sleep.afterAlbumHint') : on ? t('settings.sound.playback.sleep.hintOn', { left: sleepLeftText() }) : t('settings.sound.playback.sleep.hintOff');
  return (
    <Row id="sleep" label={t('settings.sound.playback.sleep.label')} kw={t('settings.sound.playback.sleep.kw')}>
      <Choice label={t('settings.sound.playback.sleep.choice')} hint={hint}>
        <Segment label={t('settings.sound.playback.sleep.label')} value={value} options={options}
          onChange={(v) => {
            if (v === 'active') return;
            if (v === '0') cancelSleep();
            else if (v === 'album') startSleepAfterAlbum();
            else if (v === 'custom') void promptCustomSleep();
            else startSleep(Number(v));
          }} />
      </Choice>
    </Row>
  );
}

/** The EQ curve, presets and Авто-EQ live in the EQ modal (Ctrl+E): one link row, not a second copy of the controls. */
function EqLink() {
  const t = useT();
  useEffect(ensureEqLoaded, []);
  const enabled = useEq((s) => s.eq.enabled);
  const preset = useEq((s) => s.eq.preset);
  const mode = useSettings((s) => s.autoEqMode);
  return (
    <Row id="eq.link" label={t('settings.sound.eq.label')} kw={t('settings.sound.eq.kw')}>
      <Action label={t('settings.sound.eq.label')} hint={t('settings.sound.eq.hint', { eq: enabled ? t('settings.sound.eq.preset', { name: presetLabel(preset) }) : t('settings.sound.eq.disabled'), auto: t(AUTO_EQ_LABEL[mode]) })}
        button={t('settings.sound.eq.button')} title={t('settings.sound.eq.buttonTitle')} onClick={() => openOverlay('eq')} />
    </Row>
  );
}

function RgNow({ audio }: { audio: AudioSettings }) {
  const t = useT();
  const trackId = usePlayer((s) => s.trackId);
  const shuffle = usePlayer((s) => s.shuffle);
  const tr = useLibrary((s) => (trackId != null ? s.tracks.get(trackId) : undefined));
  if (!tr) return null;
  const r = rgApplied(audio, tr, shuffle);
  const hasRg = tr.rgTrackGain != null || tr.rgAlbumGain != null;
  let text: string;
  if (!r) text = hasRg ? t('settings.sound.rg.disabledWithTags') : t('settings.sound.rg.disabledNoTags');
  else if (r.source === 'none') text = t('settings.sound.rg.noData', { db: fmtDb(r.db) });
  else {
    const detail = [r.source === 'album' ? t('settings.sound.rg.sourceAlbum') : t('settings.sound.rg.trackSource'), ...(audio.rgPreamp ? [t('settings.sound.rg.withPreamp', { db: fmtDb(audio.rgPreamp) })] : []), ...(r.clipped ? [t('settings.sound.rg.limitedByPeak')] : [])].join(', ');
    text = t('settings.sound.rg.applied', { db: fmtDb(r.db), detail });
  }
  return (
    <div className="set-status">
      <div className="mono ellipsis" title={`${tr.artist} — ${tr.title}`}>{t('settings.sound.rg.thisTrack', { text })}</div>
    </div>
  );
}

function OutputStatus({ audio, onFix }: { audio: AudioSettings; onFix: (p: Partial<AudioSettings>) => void }) {
  const t = useT();
  const out = usePlayer((s) => s.output);
  const volume = usePlayer((s) => s.volume);
  const muted = usePlayer((s) => s.muted);
  const eqOn = useEq((s) => s.eq.enabled);
  const hpOn = useHeadphones(hpActive);
  if (!out) return <div className="set-status mono">{t('settings.sound.status.notOpen')}</div>;
  const reasons: Array<{ text: string; fix?: { label: string; run: () => void } }> = [];
  if (out.mode === 'shared') reasons.push({ text: t('settings.sound.status.reasonShared'), fix: { label: t('settings.sound.status.fixExclusive'), run: () => onFix({ mode: 'exclusive' }) } });
  if (eqOn) reasons.push({ text: t('settings.sound.status.reasonEq'), fix: { label: t('settings.sound.status.fixEq'), run: () => useEq.getState().toggle() } });
  if (hpOn) reasons.push({ text: t('settings.sound.status.reasonHp'), fix: { label: t('settings.sound.status.fixHp'), run: () => useHeadphones.getState().setEnabled(false) } });
  if (audio.replayGain !== 'off') reasons.push({ text: 'ReplayGain', fix: { label: t('settings.sound.status.fixRg'), run: () => onFix({ replayGain: 'off' }) } });
  if (volume < 0.999 || muted) reasons.push({ text: t(volume < 0.999 ? 'settings.sound.status.reasonVolume' : 'settings.sound.status.reasonMuted'), fix: { label: t('settings.sound.status.fixVolume'), run: () => void fixOutputVolume() } });
  const perfect = out.bitPerfect && reasons.length === 0;
  return (
    <div className={`set-status ${perfect ? 'ok' : ''}`}>
      <div className="mono">
        {t('settings.sound.status.line', { device: out.deviceName, mode: out.mode === 'exclusive' ? t('settings.sound.status.modeExclusive') : t('settings.sound.status.modeShared'), bits: String(out.bitDepth), rate: khzNum(out.sampleRate) })}
        {/* bit-perfect is a property of the exclusive path; in shared mode the mixer already rules it out */}
        {perfect && <> · <b>{t('settings.sound.status.bitPerfect')}</b></>}
      </div>
      {!perfect && out.mode === 'exclusive' && <div className="set-output-warning">
        <Icon name="warning" size={14} />
        <span>{reasons.length ? t('settings.sound.status.notBitPerfectWhy', { reasons: reasons.map((r) => r.text).join(', ') }) : t('settings.sound.status.notBitPerfect')}</span>
      </div>}
      {!perfect && reasons.some((r) => r.fix) && audio.mode === 'exclusive' && (
        <details className="set-output-fixes">
          <summary>{t('settings.sound.status.fixes')}</summary>
          <div className="set-fixes">{reasons.filter((r) => r.fix).map((r) => <button key={r.text} className="btn btn-sm" onClick={r.fix!.run}>{r.fix!.label}</button>)}</div>
        </details>
      )}
    </div>
  );
}
