/**
 * Settings modal (≈720 px): Звук · Наушники · Библиотека · Горячие клавиши · О программе.
 * Open a specific tab with `openSettings('hotkeys')`.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/api';
import type { AnalyzeProgress, AudioSettings, OutputDevice, ReplayGainMode, Track } from '@/api/types';
import { Icon } from '@/components/Icon';
import { allCommands, comboFromEvent, getCommand, keysFor, prettyCombo, type Command } from '@/commands/registry';
import { formatTotal, isHiRes, plural, tracksWord } from '@/lib/format';
import { useEq } from '@/store/eq';
import { HeadphonesTab } from '@/features/headphones/HeadphonesTab';
import { hpActive, useHeadphones } from '@/store/headphones';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { askConfirm, openOverlay, toast } from '@/store/ui';
import pkg from '../../../package.json';
import { recomputeCurves } from './AlbumEqPanel';
import { CloseButton, HSlider, OverlayFrame, Segment, ToggleRow } from './shared';

export type SettingsTab = 'sound' | 'headphones' | 'library' | 'hotkeys' | 'about';
const TABS: Array<[SettingsTab, string]> = [['sound', 'Звук'], ['headphones', 'Наушники'], ['library', 'Библиотека'], ['hotkeys', 'Горячие клавиши'], ['about', 'О программе']];

let initialTab: SettingsTab = 'sound';
/** Open the settings modal on a given tab. */
export function openSettings(tab: SettingsTab = 'sound') { initialTab = tab; openOverlay('settings'); }

export function SettingsModal() {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  useEffect(() => () => { initialTab = 'sound'; }, []);
  return (
    <OverlayFrame align="center" width={720} className="set" label="Настройки">
      <div className="ov-head">
        <div className="ov-title display">Настройки</div>
        <div className="ov-head-actions"><CloseButton /></div>
      </div>
      <div className="set-tabs" role="tablist">
        {TABS.map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={`tab ${tab === k ? 'active' : ''}`} onClick={() => setTab(k)} data-autofocus={tab === k ? true : undefined}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
              const i = TABS.findIndex((t) => t[0] === tab); const n = TABS[(i + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length][0];
              setTab(n); (e.currentTarget.parentElement?.querySelector(`[data-tab="${n}"]`) as HTMLElement | null)?.focus();
            }} data-tab={k}>{l}</button>
        ))}
      </div>
      <div className="set-body" role="tabpanel">
        {tab === 'sound' && <SoundTab />}
        {tab === 'headphones' && <HeadphonesTab />}
        {tab === 'library' && <LibraryTab />}
        {tab === 'hotkeys' && <HotkeysTab />}
        {tab === 'about' && <AboutTab />}
      </div>
    </OverlayFrame>
  );
}

// ---------------------------------------------------------------- Звук

const khz = (sr: number) => { const k = sr / 1000; return Number.isInteger(k) ? String(k) : k.toFixed(1); };
const RG: Array<[ReplayGainMode, string]> = [['off', 'Выкл'], ['track', 'Трек'], ['album', 'Альбом'], ['auto', 'Авто']];

function SoundTab() {
  const [devices, setDevices] = useState<OutputDevice[] | null>(null);
  const [audio, setAudio] = useState<AudioSettings | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    let live = true;
    void api.listOutputDevices().then((d) => live && setDevices(d));
    void api.getAudioSettings().then((a) => live && setAudio(a));
    return () => { live = false; };
  }, []);
  const update = (patch: Partial<AudioSettings>, debounce = false) => {
    if (!audio) return;
    const next = { ...audio, ...patch };
    setAudio(next);
    clearTimeout(timer.current);
    if (debounce) timer.current = setTimeout(() => void api.setAudioSettings(next), 150);
    else void api.setAudioSettings(next);
  };
  if (!audio) return <div className="muted" style={{ padding: 8 }}>Загрузка…</div>;
  const dev = devices?.find((d) => d.id === audio.deviceId) ?? devices?.find((d) => d.isDefault);
  const rates = dev?.exclusiveRates ?? [];
  return (
    <>
      <section className="set-sec">
        <div className="label">Устройство вывода</div>
        <div className="field set-select">
          <Icon name="volHigh" size={15} />
          <select value={audio.deviceId ?? ''} onChange={(e) => update({ deviceId: e.target.value || null })} aria-label="Устройство вывода">
            <option value="">По умолчанию системы{devices?.find((d) => d.isDefault) ? ` (${devices.find((d) => d.isDefault)!.name})` : ''}</option>
            {devices?.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
          <Icon name="chevronDown" size={14} />
        </div>
        {rates.length > 0 && <div className="set-hint mono">Эксклюзивный режим: {rates.map(khz).join(' · ')} кГц</div>}
      </section>

      <section className="set-sec">
        <div className="label">Режим вывода</div>
        <Segment label="Режим вывода" value={audio.mode} options={[['shared', 'Общий (shared)'], ['exclusive', 'Эксклюзивный (bit-perfect)']]} onChange={(mode) => update({ mode })} />
        <div className="set-hint">
          {audio.mode === 'shared'
            ? 'Звук идёт через микшер Windows: другие программы слышны, частота приводится к формату системы.'
            : 'Riff захватывает устройство: без микшера и пересэмплинга, частота переключается под каждый трек. Другие программы не слышны, пока играет Riff.'}
        </div>
        <OutputStatus audio={audio} onFix={update} />
      </section>

      <section className="set-sec">
        <div className="label">ReplayGain</div>
        <Segment label="ReplayGain" value={audio.replayGain} options={RG} onChange={(replayGain) => update({ replayGain })} />
        <div className="set-hint">
          Выравнивает громкость треков по тегам ReplayGain (или по значениям, которые Riff вычислил сам — см. «Библиотека»).
          «Авто» — по альбому, если альбом играет по порядку, при перемешивании — по треку.
        </div>
        <div className={`set-line ${audio.replayGain === 'off' ? 'dim' : ''}`}>
          <span>Предусиление</span>
          <HSlider label="Предусиление ReplayGain" min={-12} max={12} step={0.5} value={audio.rgPreamp} onChange={(rgPreamp) => update({ rgPreamp }, true)} width={180}
            format={fmtDb} />
          <span className="mono set-val">{fmtDb(audio.rgPreamp)}</span>
        </div>
        <div className="set-hint">Добавляется к усилению ReplayGain у треков, где оно известно. На треки без данных ReplayGain не влияет.</div>
        <div className={`set-line ${audio.replayGain === 'off' ? 'dim' : ''}`}>
          <span>Без ReplayGain</span>
          <HSlider label="Предусиление для треков без ReplayGain" min={-12} max={12} step={0.5} value={audio.rgPreampNoTags ?? 0} onChange={(rgPreampNoTags) => update({ rgPreampNoTags }, true)} width={180}
            format={fmtDb} />
          <span className="mono set-val">{fmtDb(audio.rgPreampNoTags ?? 0)}</span>
        </div>
        <div className="set-hint">Применяется к трекам без данных ReplayGain. Громкие современные мастеры обычно звучат ровнее с −6…−9 dB.</div>
        <ToggleRow label="Не допускать клиппинга" hint="Ограничить усиление по пиковому уровню трека" on={audio.rgPreventClip} onChange={(rgPreventClip) => update({ rgPreventClip })} disabled={audio.replayGain === 'off'} />
        <RgNow audio={audio} />
      </section>

      <section className="set-sec">
        <div className="label">Переходы</div>
        <ToggleRow label="Gapless" hint="Без пауз между треками (концертные альбомы, миксы)" on={audio.gapless} onChange={(gapless) => update({ gapless })} />
        <div className="set-line">
          <span>Кроссфейд</span>
          <HSlider label="Кроссфейд" min={0} max={10} step={0.5} value={audio.crossfadeMs / 1000} onChange={(s) => update({ crossfadeMs: Math.round(s * 1000) }, true)} width={180}
            format={(v) => (v ? `${v.toFixed(1)} с` : 'выкл')} />
          <span className="mono set-val">{audio.crossfadeMs ? `${(audio.crossfadeMs / 1000).toFixed(1)} с` : 'выкл'}</span>
        </div>
        <div className="set-hint">Кроссфейд не применяется внутри альбома при включённом gapless.</div>
      </section>
    </>
  );
}

const fmtDb = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)} dB`;

/** What ReplayGain does to the playing track right now (mirrors riff-engine dsp::replaygain_gain). */
export function rgApplied(audio: AudioSettings, t: Track, shuffle: boolean): { db: number; source: 'album' | 'track' | 'none'; clipped: boolean } | null {
  if (audio.replayGain === 'off') return null;
  const album = audio.replayGain === 'album' || (audio.replayGain === 'auto' && !shuffle);
  const first = album ? t.rgAlbumGain : t.rgTrackGain, second = album ? t.rgTrackGain : t.rgAlbumGain;
  const gain = first ?? second;
  if (gain == null || !Number.isFinite(gain)) return { db: audio.rgPreampNoTags ?? 0, source: 'none', clipped: false };
  const useAlbum = first != null ? album : !album;
  let db = gain + audio.rgPreamp, clipped = false;
  const peak = (useAlbum ? t.rgAlbumPeak : t.rgTrackPeak) ?? t.rgTrackPeak ?? t.rgAlbumPeak;
  if (audio.rgPreventClip && peak && peak > 0) {
    const lim = -20 * Math.log10(peak);
    if (db > lim) { db = lim; clipped = true; }
  }
  return { db, source: useAlbum ? 'album' : 'track', clipped };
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
  else if (r.source === 'none') text = `нет данных ReplayGain → ${fmtDb(r.db)} (предусиление для треков без RG)`;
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
  if (out.mode === 'shared') reasons.push({ text: 'общий режим (микшер Windows)', fix: { label: 'Эксклюзивный', run: () => onFix({ mode: 'exclusive' }) } });
  if (eqOn) reasons.push({ text: 'включён EQ', fix: { label: 'Выключить EQ', run: () => useEq.getState().toggle() } });
  if (hpOn) reasons.push({ text: 'коррекция наушников', fix: { label: 'Выключить коррекцию', run: () => useHeadphones.getState().setEnabled(false) } });
  if (audio.replayGain !== 'off') reasons.push({ text: 'ReplayGain', fix: { label: 'Выключить RG', run: () => onFix({ replayGain: 'off' }) } });
  if (volume < 0.999 || muted) reasons.push({ text: 'громкость < 100%', fix: { label: 'Громкость 100%', run: () => { void api.setMuted(false); void api.setVolume(1); } } });
  const perfect = out.bitPerfect && reasons.length === 0;
  return (
    <div className={`set-status ${perfect ? 'ok' : ''}`}>
      <div className="mono">
        {out.deviceName} · {out.mode === 'exclusive' ? 'эксклюзивный' : 'общий'} · {out.bitDepth} бит / {khz(out.sampleRate)} кГц · {perfect ? <b>bit-perfect ✓</b> : <span>не bit-perfect{reasons.length ? ': ' + reasons.map((r) => r.text).join(', ') : ''}</span>}
      </div>
      {!perfect && reasons.some((r) => r.fix) && (
        <div className="set-fixes">{reasons.filter((r) => r.fix).map((r) => <button key={r.text} className="btn btn-sm" onClick={r.fix!.run}>{r.fix!.label}</button>)}</div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Библиотека

async function setRoots(next: string[]) { await api.setLibraryRoots(next); useLibrary.setState({ roots: next }); }

/** Pick a folder (native dialog), add it to library roots and start an incremental scan. */
export async function addLibraryFolder() {
  const p = await api.pickFolder(); if (!p) return;
  const roots = useLibrary.getState().roots;
  if (roots.some((r) => r.toLowerCase() === p.toLowerCase())) { toast('Эта папка уже в библиотеке'); return; }
  await setRoots([...roots, p]); toast('Папка добавлена — сканирую'); void api.rescan(false);
}

const PHASE: Record<string, string> = { walking: 'Поиск файлов', reading: 'Чтение тегов', covers: 'Обложки', done: 'Готово', idle: '' };

function LibraryTab() {
  const roots = useLibrary((s) => s.roots);
  const scan = useLibrary((s) => s.scan);
  const version = useLibrary((s) => s.version);
  const stats = useMemo(() => {
    const { tracks, albums, artists } = useLibrary.getState();
    let dur = 0, lossless = 0, hires = 0, missing = 0;
    const fmt = new Map<string, number>();
    for (const t of tracks.values()) {
      dur += t.duration; if (t.lossless) lossless++; if (isHiRes(t)) hires++; if (t.missing) missing++;
      fmt.set(t.codec, (fmt.get(t.codec) ?? 0) + 1);
    }
    return { tracks: tracks.size, albums: albums.size, artists: artists.length, dur, lossless, hires, missing, formats: [...fmt].sort((a, b) => b[1] - a[1]) };
  }, [version]);
  const add = addLibraryFolder;
  const remove = async (p: string) => {
    if (!(await askConfirm('Убрать папку из библиотеки?', `${p}\nТреки из неё пропадут из библиотеки и умных плейлистов. Файлы на диске не трогаются.`, 'Убрать'))) return;
    await setRoots(roots.filter((r) => r !== p)); void api.rescan(false);
  };
  const busy = scan.phase !== 'idle' && scan.phase !== 'done';
  const pct = scan.total ? Math.min(100, (scan.done / scan.total) * 100) : 0;
  const days = Math.floor(stats.dur / 86400);
  return (
    <>
      <section className="set-sec">
        <div className="label">Папки с музыкой</div>
        <div className="set-roots">
          {roots.length === 0 && <div className="set-hint">Папки не выбраны. Добавьте папку с музыкой — Riff проиндексирует её и будет следить за изменениями.</div>}
          {roots.map((r) => (
            <div key={r} className="set-root">
              <Icon name="folder" size={16} />
              <span className="mono ellipsis" title={r}>{r}</span>
              <button className="icon-btn" style={{ width: 28, height: 28 }} title="Убрать папку" aria-label={`Убрать ${r}`} onClick={() => void remove(r)}><Icon name="close" size={14} /></button>
            </div>
          ))}
        </div>
        <div className="set-btns">
          <button className="btn btn-sm" onClick={() => void add()}><Icon name="plus" size={14} />Добавить папку…</button>
          <span style={{ flex: 1 }} />
          <button className="btn btn-sm" disabled={busy} onClick={() => void api.rescan(false)} title="Только изменённые файлы (F5)">Обновить</button>
          <button className="btn btn-sm" disabled={busy} onClick={() => void api.rescan(true)} title="Перечитать теги всех файлов">Пересканировать полностью</button>
        </div>
        {scan.phase !== 'idle' && (
          <div className="set-scan">
            <div className="set-scan-line mono">
              <span>{PHASE[scan.phase] ?? scan.phase}</span>
              {scan.total > 0 && <span>{scan.done.toLocaleString('ru-RU')} / {scan.total.toLocaleString('ru-RU')}</span>}
            </div>
            <div className="set-bar"><i style={{ width: `${scan.phase === 'done' ? 100 : pct}%` }} /></div>
            {busy && scan.currentPath && <div className="set-hint mono ellipsis" title={scan.currentPath}>{scan.currentPath}</div>}
          </div>
        )}
      </section>

      <LoudnessSection />

      <section className="set-sec">
        <div className="label">Статистика</div>
        <div className="set-stats">
          <Stat n={stats.tracks.toLocaleString('ru-RU')} l={plural(stats.tracks, ['трек', 'трека', 'треков'])} />
          <Stat n={stats.albums.toLocaleString('ru-RU')} l={plural(stats.albums, ['альбом', 'альбома', 'альбомов'])} />
          <Stat n={stats.artists.toLocaleString('ru-RU')} l={plural(stats.artists, ['исполнитель', 'исполнителя', 'исполнителей'])} />
          <Stat n={days ? `${days} д ${Math.floor((stats.dur % 86400) / 3600)} ч` : formatTotal(stats.dur)} l="общая длительность" />
        </div>
        <div className="set-hint mono">
          lossless {stats.tracks ? Math.round((stats.lossless / stats.tracks) * 100) : 0}% · hi-res {tracksWord(stats.hires)}{stats.missing ? ` · не найдено на диске: ${stats.missing}` : ''}
        </div>
        <div className="set-formats">
          {stats.formats.map(([codec, n]) => (
            <div key={codec} className="set-format">
              <span className="mono">{codec}</span>
              <div className="set-bar"><i style={{ width: `${(n / (stats.formats[0]?.[1] || 1)) * 100}%` }} /></div>
              <span className="mono muted">{n.toLocaleString('ru-RU')}</span>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}

/** «Проанализировать громкость»: computes ReplayGain for files without RG tags (backend, in the background). */
function LoudnessSection() {
  const [p, setP] = useState<AnalyzeProgress | null>(null);
  const version = useLibrary((s) => s.version);
  const counts = useMemo(() => {
    let tagged = 0, n = 0;
    for (const t of useLibrary.getState().tracks.values()) { n++; if (t.rgTrackGain != null || t.rgAlbumGain != null) tagged++; }
    return { tagged, n };
  }, [version]);
  useEffect(() => {
    let live = true;
    void api.getAnalyzeProgress().then((x) => live && setP((cur) => cur ?? x), () => {});
    const un = api.on('library:analyze', (x) => setP(x));
    return () => { live = false; un(); };
  }, []);
  const running = !!p?.running;
  const pct = p && p.total ? Math.min(100, (p.done / p.total) * 100) : 0;
  const spct = p && p.spectraTotal ? Math.min(100, (p.spectraDone / p.spectraTotal) * 100) : 0;
  return (
    <>
    <section className="set-sec">
      <div className="label">Громкость (ReplayGain)</div>
      <div className="set-hint">
        {counts.tagged >= counts.n
          ? `Данные ReplayGain есть у всех ${tracksWord(counts.n)}.`
          : `Данные ReplayGain есть у ${counts.tagged.toLocaleString('ru-RU')} из ${tracksWord(counts.n)}. Riff может сам измерить громкость остальных в фоне — тогда выравнивание ReplayGain заработает для всей библиотеки.`}
      </div>
      <div className="set-btns">
        <button className="btn btn-sm" disabled={running} onClick={() => void api.analyzeLoudness(false)}><Icon name="eq" size={14} />Проанализировать громкость</button>
        <span style={{ flex: 1 }} />
        <button className="btn btn-sm" disabled={running} title="Забыть вычисленные значения и измерить заново" onClick={() => void api.analyzeLoudness(true)}>Пересчитать всё</button>
      </div>
      {p && (running || p.total > 0) && (
        <div className="set-scan">
          <div className="set-scan-line mono">
            <span>{running ? 'Анализ громкости' : 'Готово'}</span>
            {p.total > 0 && <span>{p.done.toLocaleString('ru-RU')} / {p.total.toLocaleString('ru-RU')}</span>}
          </div>
          <div className="set-bar"><i style={{ width: `${running ? pct : 100}%` }} /></div>
          {running && p.currentAlbum && <div className="set-hint mono ellipsis" title={p.currentAlbum}>{p.currentAlbum}</div>}
        </div>
      )}
    </section>
    <section className="set-sec">
      <div className="label">Тональный баланс (Авто-EQ по альбомам)</div>
      <div className="set-hint">
        Тем же проходом Riff измеряет средний спектр каждого трека и строит для каждого альбома мягкую кривую, выравнивающую его тональный баланс к медиане вашей библиотеки (с учётом жанра). Включается в эквалайзере: Auto-EQ → «По альбомам».
      </div>
      {p && p.spectraTotal > 0 && (
        <div className="set-scan">
          <div className="set-scan-line mono">
            <span>{p.phase === 'curves' ? 'Расчёт кривых' : running && p.spectraDone < p.spectraTotal ? 'Анализ спектра' : `Кривых: ${p.curves.toLocaleString('ru-RU')}`}</span>
            <span>{p.spectraDone.toLocaleString('ru-RU')} / {p.spectraTotal.toLocaleString('ru-RU')}</span>
          </div>
          <div className="set-bar"><i style={{ width: `${spct}%` }} /></div>
        </div>
      )}
      <div className="set-btns">
        <button className="btn btn-sm" disabled={running} title="Пересчитать кривые альбомов по уже измеренным спектрам" onClick={() => void recomputeCurves(false)}>Пересчитать кривые</button>
        <span style={{ flex: 1 }} />
        <button className="btn btn-sm" disabled={running} title="Забыть измеренные спектры и измерить все файлы заново (в фоне)" onClick={() => void recomputeCurves(true)}>Измерить спектры заново</button>
      </div>
    </section>
    </>
  );
}

function Stat({ n, l }: { n: string; l: string }) {
  return <div className="set-stat"><div className="set-stat-n mono">{n}</div><div className="set-stat-l">{l}</div></div>;
}

// ---------------------------------------------------------------- Горячие клавиши

const GROUP_ORDER: Command['group'][] = ['Воспроизведение', 'Звук', 'Навигация', 'Плейлист', 'Библиотека', 'Вид', 'Приложение'];
const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock']);
const MEDIA: Record<string, string> = { MediaPlayPause: 'Media Play', MediaTrackNext: 'Media Next', MediaTrackPrevious: 'Media Prev', MediaStop: 'Media Stop' };
/** prettyCombo + short names for media keys. */
export const prettyKey = (k: string) => MEDIA[k] ?? prettyCombo(k);
const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

function HotkeysTab() {
  const hotkeys = useSettings((s) => s.hotkeys);
  const [cap, setCap] = useState<{ id: string; slot: number } | null>(null);
  const [filter, setFilter] = useState('');

  const assign = (id: string, slot: number, combo: string | null) => {
    const c = getCommand(id); if (!c) return;
    const keys = [...keysFor(c)];
    if (combo === null) keys.splice(slot, 1); else keys[slot] = combo;
    const clean = keys.filter((k, i) => k && keys.indexOf(k) === i);
    const next = { ...useSettings.getState().hotkeys };
    if (same(clean, c.keys ?? [])) delete next[id]; else next[id] = clean;
    useSettings.getState().set({ hotkeys: next });
    if (combo) {
      const other = allCommands().find((o) => o.id !== id && keysFor(o).includes(combo));
      if (other) toast(`${prettyKey(combo)} уже у «${other.title}» — конфликт`);
    }
  };

  useEffect(() => {
    if (!cap) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      if (MODIFIER_KEYS.has(e.key)) return;
      const plain = !e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
      if (e.key === 'Escape' && plain) { setCap(null); return; }
      if ((e.key === 'Backspace' || e.key === 'Delete') && plain) { assign(cap.id, cap.slot, null); setCap(null); return; }
      assign(cap.id, cap.slot, comboFromEvent(e)); setCap(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [cap]);

  const cmds = allCommands();
  const owners = new Map<string, string[]>();
  for (const c of cmds) for (const k of keysFor(c)) owners.set(k, [...(owners.get(k) ?? []), c.id]);
  // Commands with an `enabled` guard are context-scoped (e.g. Delete in the list vs. in the sidebar) and may share
  // keys by design; only report clashes between unguarded commands or ones the user rebound.
  const clash = (ids: string[]) => ids.length > 1 && (ids.some((id) => hotkeys[id]) || ids.filter((id) => !getCommand(id)?.enabled).length > 1);
  const conflicts = [...owners].filter(([, ids]) => clash(ids));
  const fq = filter.trim().toLowerCase();
  const groups = GROUP_ORDER.map((g) => ({ g, list: cmds.filter((c) => c.group === g && (!fq || c.title.toLowerCase().includes(fq) || keysFor(c).some((k) => prettyCombo(k).toLowerCase().includes(fq)))) })).filter((x) => x.list.length);

  return (
    <>
      <div className="set-hk-top">
        <div className="field" style={{ flex: 1, height: 32 }}>
          <Icon name="search" size={14} />
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Найти команду или клавишу" aria-label="Фильтр команд" />
        </div>
        <button className="btn btn-sm" disabled={!Object.keys(hotkeys).length} onClick={() => useSettings.getState().set({ hotkeys: {} })}><Icon name="undo" size={14} />Сбросить все</button>
      </div>
      <div className="set-hint">Нажмите на клавишу, чтобы переназначить: затем нажмите сочетание. Esc — отмена, Backspace — убрать.</div>
      {conflicts.length > 0 && (
        <div className="set-warn"><Icon name="warning" size={14} />
          <span>Конфликты: {conflicts.map(([k, ids]) => `${prettyKey(k)} — ${ids.map((id) => `«${getCommand(id)?.title}»`).join(' и ')}`).join('; ')}</span>
        </div>
      )}
      {groups.map(({ g, list }) => (
        <section key={g} className="set-sec" style={{ gap: 0 }}>
          <div className="label" style={{ marginBottom: 4 }}>{g}</div>
          {list.map((c) => {
            const keys = keysFor(c);
            const overridden = !!hotkeys[c.id];
            return (
              <div key={c.id} className="set-hk">
                <span className="ellipsis">{c.title}</span>
                {overridden && <button className="icon-btn" style={{ width: 26, height: 26 }} title="Вернуть по умолчанию" aria-label="Вернуть по умолчанию" onClick={() => { const n = { ...hotkeys }; delete n[c.id]; useSettings.getState().set({ hotkeys: n }); }}><Icon name="undo" size={13} /></button>}
                {[0, 1].map((slot) => {
                  const k = keys[slot];
                  const capturing = cap?.id === c.id && cap.slot === slot;
                  if (!k && slot > keys.length) return <span key={slot} className="set-key-empty" />;
                  const conflict = !!k && clash(owners.get(k) ?? []);
                  return (
                    <button key={slot} className={`set-key mono ${capturing ? 'cap' : ''} ${conflict ? 'conflict' : ''} ${k ? '' : 'empty'}`}
                      onClick={() => setCap(capturing ? null : { id: c.id, slot })} onBlur={() => capturing && setCap(null)}
                      title={conflict ? 'Конфликт с другой командой' : 'Переназначить'}>
                      {capturing ? 'Нажмите…' : k ? prettyKey(k) : '+'}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </section>
      ))}
    </>
  );
}

// ---------------------------------------------------------------- О программе

function AboutTab() {
  return (
    <section className="set-sec">
      <div className="set-about-mark display">Riff<span style={{ color: 'var(--acc-fg)' }}> //</span></div>
      <div className="mono muted">версия {pkg.version} · {api.kind === 'tauri' ? 'Windows' : 'браузер (демо-данные)'}</div>
      <div className="set-hint" style={{ marginTop: 6 }}>
        Быстрый локальный плеер для lossless-библиотеки: WASAPI shared/exclusive, gapless, ReplayGain, 10-полосный EQ.
      </div>
      <div className="set-hint">
        Все данные — библиотека, плейлисты, настройки, кэш обложек — лежат в папке <span className="mono" style={{ color: 'var(--tx)' }}>data\</span> рядом с Riff.exe.
        Программу можно переносить целиком вместе с этой папкой; в реестр и профиль пользователя ничего не пишется.
      </div>
      <div className="set-btns" style={{ marginTop: 8 }}>
        <button className="btn btn-sm" onClick={() => openOverlay('hotkeys')}><Icon name="keyboard" size={14} />Шпаргалка клавиш (F1)</button>
      </div>
    </section>
  );
}
