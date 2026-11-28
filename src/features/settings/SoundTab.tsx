/**
 * Settings → «Звук»: Вывод (устройство, режим) · Громкость треков (ReplayGain) · Переходы · Воспроизведение
 * (перемешивание, автопродолжение, таймер сна) · Эквалайзер (link — the curve and Авто-EQ live in the EQ modal).
 * State: store/audio.ts (the one mirror of the backend's audio.json — palette commands write through it too).
 */
import { useEffect, useState } from 'react';
import { api } from '@/api';
import type { AudioSettings, ReplayGainMode } from '@/api/types';
import { Icon } from '@/components/Icon';
import { HSlider, Segment, ToggleRow } from '@/features/overlays/shared';
import { SHUFFLE_HINT, SHUFFLE_MODES } from '@/features/listening/labels';
import { cancelSleep, sleepLeftText, SLEEP_PRESETS, startSleep, useSleep } from '@/features/transport/sleep';
import { useAudio } from '@/store/audio';
import { presetLabel, useEq, ensureEqLoaded } from '@/store/eq';
import { hpActive, useHeadphones } from '@/store/headphones';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { openOverlay } from '@/store/ui';
import { fmtDb, rgApplied } from './rg';
import { Action, Adv, Choice, Line, Row, Sec } from './rows';

const khz = (sr: number) => { const k = sr / 1000; return Number.isInteger(k) ? String(k) : k.toFixed(1); };
const RG: Array<[ReplayGainMode, string]> = [['off', 'Выкл'], ['track', 'Трек'], ['album', 'Альбом'], ['auto', 'Авто']];
const AUTO_EQ_LABEL = { off: 'выкл', playlist: 'по плейлистам', album: 'по альбомам' } as const;
const secs = (v: number) => (v ? `${v.toFixed(1)} с` : 'выкл');

export function SoundTab() {
  const audio = useAudio((x) => x.s);
  const devices = useAudio((x) => x.devices);
  useEffect(() => { const st = useAudio.getState(); void st.load(); void st.loadDevices(); }, []);
  if (!audio) return <div className="muted set-loading">Загрузка…</div>;
  const update = useAudio.getState().update;
  const def = devices?.find((d) => d.isDefault);
  const dev = devices?.find((d) => d.id === audio.deviceId) ?? def;
  const rates = dev?.exclusiveRates ?? [];
  const rgOff = audio.replayGain === 'off';
  const shuffle = audio.shuffleMode ?? 'random';
  return (
    <>
      <Sec title="Вывод" kw="wasapi цап dac звуковая карта">
        <Row id="audio.device" label="Устройство вывода" kw="device наушники колонки">
          <div className="field set-select">
            <Icon name="volHigh" size={15} />
            <select value={audio.deviceId ?? ''} onChange={(e) => update({ deviceId: e.target.value || null })} aria-label="Устройство вывода">
              <option value="">По умолчанию системы{def ? ` (${def.name})` : ''}</option>
              {devices?.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            <Icon name="chevronDown" size={14} />
          </div>
        </Row>
        <Row id="audio.mode" label="Режим вывода" kw="общий shared эксклюзивный exclusive bit-perfect монопольный микшер">
          <Choice hint={audio.mode === 'shared'
            ? 'Через микшер Windows: другие программы слышны, частота приводится к системной.'
            : `Без микшера и пересэмплинга; другие программы не слышны.${rates.length ? ` Частоты: ${rates.map(khz).join(' · ')} кГц.` : ''}`}>
            <Segment label="Режим вывода" value={audio.mode} options={[['shared', 'Общий (shared)'], ['exclusive', 'Эксклюзивный (bit-perfect)']]} onChange={(mode) => update({ mode })} />
          </Choice>
          <OutputStatus audio={audio} onFix={update} />
        </Row>
      </Sec>

      <Sec title="Громкость треков (ReplayGain)" kw="replay gain rg выравнивание громкости нормализация">
        <Row id="audio.replayGain" label="ReplayGain" kw="трек альбом авто">
          <Choice hint="Выравнивает громкость треков. «Авто» — по альбому, при перемешивании — по треку.">
            <Segment label="ReplayGain" value={audio.replayGain} options={RG} onChange={(replayGain) => update({ replayGain })} />
          </Choice>
        </Row>
        <Adv id="sound.rg">
          <Row id="audio.rgPreamp" label="Предусиление" kw="preamp дБ db">
            <Line label="Предусиление" hint="Для треков с данными ReplayGain" dim={rgOff}>
              <HSlider label="Предусиление ReplayGain" min={-12} max={12} step={0.5} value={audio.rgPreamp} onChange={(rgPreamp) => update({ rgPreamp }, true)} width={180} format={fmtDb} />
              <span className="mono set-val">{fmtDb(audio.rgPreamp)}</span>
            </Line>
          </Row>
          <Row id="audio.rgPreampNoTags" label="Предусиление без данных ReplayGain" kw="preamp без тегов дБ db">
            <Line label="Без данных ReplayGain" hint="Громкие современные мастеры ровнее с −6…−9 дБ" dim={rgOff}>
              <HSlider label="Предусиление для треков без ReplayGain" min={-12} max={12} step={0.5} value={audio.rgPreampNoTags ?? 0} onChange={(rgPreampNoTags) => update({ rgPreampNoTags }, true)} width={180} format={fmtDb} />
              <span className="mono set-val">{fmtDb(audio.rgPreampNoTags ?? 0)}</span>
            </Line>
          </Row>
          <Row id="audio.rgPreventClip" label="Не допускать клиппинга" kw="clip пик ограничение">
            <ToggleRow label="Не допускать клиппинга" hint="Ограничить усиление по пиковому уровню трека" on={audio.rgPreventClip} onChange={(rgPreventClip) => update({ rgPreventClip })} disabled={rgOff} />
          </Row>
          <RgNow audio={audio} />
        </Adv>
      </Sec>

      <Sec title="Переходы">
        <Row id="audio.gapless" label="Без пауз между треками (gapless)" kw="гэплесс непрерывно концерт микс">
          <ToggleRow label="Без пауз между треками (gapless)" hint="Концертные альбомы и миксы играют слитно" on={audio.gapless} onChange={(gapless) => update({ gapless })} />
        </Row>
        <Row id="audio.crossfade" label="Плавный переход (кроссфейд)" kw="crossfade затухание перетекание">
          <Line label="Плавный переход (кроссфейд)" hint="Внутри альбома с gapless не применяется">
            <HSlider label="Кроссфейд" min={0} max={10} step={0.5} value={audio.crossfadeMs / 1000} onChange={(s) => update({ crossfadeMs: Math.round(s * 1000) }, true)} width={180} format={secs} />
            <span className="mono set-val">{secs(audio.crossfadeMs / 1000)}</span>
          </Line>
        </Row>
      </Sec>

      <Sec title="Воспроизведение">
        <Row id="audio.shuffleMode" label="Перемешивание" kw="shuffle случайное умное альбомами smart">
          <Choice label="Перемешивание" hint={SHUFFLE_HINT[shuffle]}>
            <Segment label="Перемешивание" value={shuffle} options={SHUFFLE_MODES} onChange={(shuffleMode) => update({ shuffleMode })} />
          </Choice>
        </Row>
        <Row id="audio.autoContinue" label="Автопродолжение похожими" kw="радио radio autoplay после конца плейлиста альбома">
          <ToggleRow label="Автопродолжение похожими" hint="Когда плейлист или альбом закончился, играет радио из похожих треков"
            on={!!audio.autoContinue} onChange={(autoContinue) => update({ autoContinue })} />
        </Row>
        <SleepRow />
      </Sec>

      <Sec title="Эквалайзер">
        <EqLink />
      </Sec>
    </>
  );
}

/** «Таймер сна»: the canonical home of the timer (also: right-click the time readout, palette). */
function SleepRow() {
  const minutes = useSleep((s) => s.minutes);
  const on = useSleep((s) => s.endsAt != null);
  const [, tick] = useState(0);
  useEffect(() => { if (!on) return; const id = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(id); }, [on]);
  const options: Array<[string, string]> = [['0', 'Выкл'], ...SLEEP_PRESETS.map((m) => [String(m), String(m)] as [string, string])];
  return (
    <Row id="sleep" label="Таймер сна" kw="sleep timer сон уснуть засыпать пауза через минут">
      <Choice label="Таймер сна, мин" hint={on ? `Пауза с плавным затуханием через ${sleepLeftText()}` : 'Пауза с плавным затуханием через выбранное время'}>
        <Segment label="Таймер сна" value={on ? String(minutes ?? '') : '0'} options={options} onChange={(v) => (v === '0' ? cancelSleep() : startSleep(Number(v)))} />
      </Choice>
    </Row>
  );
}

/** The EQ curve, presets and Авто-EQ live in the EQ modal (Ctrl+E): one link row, not a second copy of the controls. */
function EqLink() {
  useEffect(ensureEqLoaded, []);
  const enabled = useEq((s) => s.eq.enabled);
  const preset = useEq((s) => s.eq.preset);
  const mode = useSettings((s) => s.autoEqMode);
  return (
    <Row id="eq.link" label="Эквалайзер и Авто-EQ" kw="eq equalizer пресет авто-eq auto тональный баланс по альбомам по плейлистам полосы preamp">
      <Action label="Эквалайзер и Авто-EQ" hint={`${enabled ? `Пресет: ${presetLabel(preset)}` : 'Выключен'} · Авто-EQ: ${AUTO_EQ_LABEL[mode]}`}
        button="Открыть" title="Эквалайзер (Ctrl E)" onClick={() => openOverlay('eq')} />
    </Row>
  );
}

function RgNow({ audio }: { audio: AudioSettings }) {
  const trackId = usePlayer((s) => s.trackId);
  const shuffle = usePlayer((s) => s.shuffle);
  const t = useLibrary((s) => (trackId != null ? s.tracks.get(trackId) : undefined));
  if (!t) return null;
  const r = rgApplied(audio, t, shuffle);
  const hasRg = t.rgTrackGain != null || t.rgAlbumGain != null;
  let text: string;
  if (!r) text = hasRg ? 'ReplayGain выключен — громкость трека не меняется' : 'ReplayGain выключен · у трека нет данных ReplayGain';
  else if (r.source === 'none') text = `нет данных ReplayGain → ${fmtDb(r.db)}`;
  else text = `${fmtDb(r.db)} (${r.source === 'album' ? 'альбом' : 'трек'}${audio.rgPreamp ? `, с предусилением ${fmtDb(audio.rgPreamp)}` : ''}${r.clipped ? ', ограничено по пику' : ''})`;
  return (
    <div className="set-status">
      <div className="mono ellipsis" title={`${t.artist} — ${t.title}`}>Этот трек: {text}</div>
    </div>
  );
}

function OutputStatus({ audio, onFix }: { audio: AudioSettings; onFix: (p: Partial<AudioSettings>) => void }) {
  const out = usePlayer((s) => s.output);
  const volume = usePlayer((s) => s.volume);
  const muted = usePlayer((s) => s.muted);
  const eqOn = useEq((s) => s.eq.enabled);
  const hpOn = useHeadphones(hpActive);
  if (!out) return <div className="set-status mono">Устройство не открыто</div>;
  const reasons: Array<{ text: string; fix?: { label: string; run: () => void } }> = [];
  if (out.mode === 'shared') reasons.push({ text: 'общий режим', fix: { label: 'Эксклюзивный режим', run: () => onFix({ mode: 'exclusive' }) } });
  if (eqOn) reasons.push({ text: 'эквалайзер', fix: { label: 'Выключить эквалайзер', run: () => useEq.getState().toggle() } });
  if (hpOn) reasons.push({ text: 'коррекция наушников', fix: { label: 'Выключить коррекцию', run: () => useHeadphones.getState().setEnabled(false) } });
  if (audio.replayGain !== 'off') reasons.push({ text: 'ReplayGain', fix: { label: 'Выключить ReplayGain', run: () => onFix({ replayGain: 'off' }) } });
  if (volume < 0.999 || muted) reasons.push({ text: 'громкость < 100 %', fix: { label: 'Громкость 100 %', run: () => { void api.setMuted(false); void api.setVolume(1); } } });
  const perfect = out.bitPerfect && reasons.length === 0;
  return (
    <div className={`set-status ${perfect ? 'ok' : ''}`}>
      <div className="mono">
        {out.deviceName} · {out.mode === 'exclusive' ? 'эксклюзивный' : 'общий'} · {out.bitDepth} бит / {khz(out.sampleRate)} кГц
        {/* bit-perfect is a property of the exclusive path; in shared mode the mixer already rules it out */}
        {perfect ? <> · <b>bit-perfect ✓</b></> : out.mode === 'exclusive' ? <span> · не bit-perfect{reasons.length ? ': ' + reasons.map((r) => r.text).join(', ') : ''}</span> : null}
      </div>
      {!perfect && reasons.some((r) => r.fix) && audio.mode === 'exclusive' && (
        <div className="set-fixes">{reasons.filter((r) => r.fix).map((r) => <button key={r.text} className="btn btn-sm" onClick={r.fix!.run}>{r.fix!.label}</button>)}</div>
      )}
    </div>
  );
}
