/**
 * Settings → «Библиотека»: Папки с музыкой (+ «Обновить») · Анализ (громкость + тональный баланс, one button) ·
 * История и инструменты · Состав библиотеки · «Дополнительно» (full rescan, re-measure, clear history, formats).
 */
import { useEffect, useMemo, useState } from 'react';
import { api } from '@/api';
import type { AnalyzeProgress } from '@/api/types';
import { addLibraryFolder } from '@/actions';
import { Icon } from '@/components/Icon';
import { LibraryToolsSection } from '@/features/duplicates/LibraryTools';
import { expectScanFeedback } from '@/features/header/scanFeedback';
import { clearHistory } from '@/features/stats/actions';
import { formatTotal, isHiRes, plural, tracksGen, tracksWord } from '@/lib/format';
import { recomputeCurves } from '@/store/autoEq';
import { useLibrary } from '@/store/library';
import { askConfirm } from '@/store/ui';
import { Action, Adv, Row, Sec } from './rows';

async function setRoots(next: string[]) { await api.setLibraryRoots(next); useLibrary.setState({ roots: next }); }
const rescan = (full: boolean) => { expectScanFeedback(); void api.rescan(full); };
const n = (v: number) => v.toLocaleString('ru-RU');

const PHASE: Record<string, string> = { walking: 'Поиск файлов', reading: 'Чтение тегов', covers: 'Обложки', done: 'Готово', idle: '' };

/** Background analysis progress (`library:analyze`). */
function useAnalyze(): AnalyzeProgress | null {
  const [p, setP] = useState<AnalyzeProgress | null>(null);
  useEffect(() => {
    let live = true;
    void api.getAnalyzeProgress().then((x) => live && setP((cur) => cur ?? x), () => {});
    const un = api.on('library:analyze', (x) => setP(x));
    return () => { live = false; un(); };
  }, []);
  return p;
}

export function LibraryTab() {
  const roots = useLibrary((s) => s.roots);
  const scan = useLibrary((s) => s.scan);
  const version = useLibrary((s) => s.version);
  const p = useAnalyze();
  const stats = useMemo(() => {
    const { tracks, albums, artists } = useLibrary.getState();
    let dur = 0, lossless = 0, hires = 0, tagged = 0;
    const fmt = new Map<string, number>();
    for (const t of tracks.values()) {
      dur += t.duration; if (t.lossless) lossless++; if (isHiRes(t)) hires++;
      if (t.rgTrackGain != null || t.rgAlbumGain != null) tagged++;
      fmt.set(t.codec, (fmt.get(t.codec) ?? 0) + 1);
    }
    return { tracks: tracks.size, albums: albums.size, artists: artists.length, dur, lossless, hires, tagged, formats: [...fmt].sort((a, b) => b[1] - a[1]) };
  }, [version]);
  const remove = async (path: string) => {
    if (!(await askConfirm('Убрать папку из библиотеки?', `${path}\nТреки из неё пропадут из библиотеки и умных плейлистов. Файлы на диске не трогаются.`, 'Убрать'))) return;
    await setRoots(roots.filter((r) => r !== path)); void api.rescan(false);
  };
  const busy = scan.phase !== 'idle' && scan.phase !== 'done';
  const pct = scan.total ? Math.min(100, (scan.done / scan.total) * 100) : 0;
  const days = Math.floor(stats.dur / 86400);
  const running = !!p?.running;
  const apct = p && p.total ? Math.min(100, (p.done / p.total) * 100) : 0;
  const spct = p && p.spectraTotal ? Math.min(100, (p.spectraDone / p.spectraTotal) * 100) : 0;
  return (
    <>
      <Sec title="Папки с музыкой" kw="библиотека сканирование скан">
        <Row id="library.roots" label="Папки с музыкой" kw="folder root добавить папку убрать обновить rescan">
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
            <button className="btn btn-sm" onClick={() => void addLibraryFolder()}><Icon name="plus" size={14} />Добавить папку…</button>
            <span style={{ flex: 1 }} />
            <button className="btn btn-sm" disabled={busy} onClick={() => rescan(false)} title="Найти новые и изменённые файлы (F5)">Обновить</button>
          </div>
          {scan.phase !== 'idle' && (
            <div className="set-scan">
              <div className="set-scan-line mono">
                <span>{PHASE[scan.phase] ?? scan.phase}</span>
                {scan.total > 0 && <span>{n(scan.done)} / {n(scan.total)}</span>}
              </div>
              <div className="set-bar"><i style={{ width: `${scan.phase === 'done' ? 100 : pct}%` }} /></div>
              {busy && scan.currentPath && <div className="set-hint mono ellipsis" title={scan.currentPath}>{scan.currentPath}</div>}
            </div>
          )}
        </Row>
      </Sec>

      <Sec title="Анализ" kw="громкость replaygain тональный баланс авто-eq спектр">
        <Row id="library.analyze" label="Анализ громкости и тонального баланса" kw="проанализировать измерить loudness кривые альбомов">
          <Action label="Громкость и тональный баланс" button={running ? 'Идёт анализ…' : 'Проанализировать'} disabled={running}
            icon={<Icon name="eq" size={14} />} onClick={() => void api.analyzeLoudness(false)}
            hint={stats.tagged >= stats.tracks
              ? `Данные ReplayGain есть у всех ${tracksGen(stats.tracks)}${p?.curves ? ` · кривых Авто-EQ: ${n(p.curves)}` : ''}`
              : `Данные ReplayGain есть у ${n(stats.tagged)} из ${tracksGen(stats.tracks)} — остальные Riff измерит сам, в фоне`} />
          {/* Only while it runs: an idle «Громкость измерена 955 / 4 333» under a full bar contradicted the hint above. */}
          {p && running && (
            <div className="set-scan">
              <div className="set-scan-line mono">
                <span>Громкость</span>
                {p.total > 0 && <span>{n(p.done)} / {n(p.total)}</span>}
              </div>
              <div className="set-bar"><i style={{ width: `${apct}%` }} /></div>
              {p.currentAlbum && <div className="set-hint mono ellipsis" title={p.currentAlbum}>{p.currentAlbum}</div>}
            </div>
          )}
          {p && p.spectraTotal > 0 && (running || p.phase === 'curves') && (
            <div className="set-scan">
              <div className="set-scan-line mono">
                <span>{p.phase === 'curves' ? 'Расчёт кривых Авто-EQ' : 'Спектр'}</span>
                <span>{n(p.spectraDone)} / {n(p.spectraTotal)}</span>
              </div>
              <div className="set-bar"><i style={{ width: `${spct}%` }} /></div>
            </div>
          )}
        </Row>
      </Sec>

      <LibraryToolsSection />

      <Sec title="Состав библиотеки" kw="статистика количество треков альбомов исполнителей">
        <div className="set-stats">
          <Stat n={n(stats.tracks)} l={plural(stats.tracks, ['трек', 'трека', 'треков'])} />
          <Stat n={n(stats.albums)} l={plural(stats.albums, ['альбом', 'альбома', 'альбомов'])} />
          <Stat n={n(stats.artists)} l={plural(stats.artists, ['исполнитель', 'исполнителя', 'исполнителей'])} />
          <Stat n={days ? `${days} д ${Math.floor((stats.dur % 86400) / 3600)} ч` : formatTotal(stats.dur)} l="общая длительность" />
        </div>
        <div className="set-hint mono">lossless {stats.tracks ? Math.round((stats.lossless / stats.tracks) * 100) : 0} % · hi-res {tracksWord(stats.hires)}</div>
      </Sec>

      <section className="set-sec">
        <Adv id="library.maint">
          <Row id="library.rescanFull" label="Пересканировать полностью" kw="перечитать теги rescan full">
            <Action label="Пересканировать полностью" hint="Перечитать теги всех файлов" button="Пересканировать" disabled={busy} onClick={() => rescan(true)} />
          </Row>
          <Row id="library.loudnessFull" label="Измерить громкость заново" kw="replaygain пересчитать всё loudness">
            <Action label="Измерить громкость заново" hint="Забыть вычисленные значения ReplayGain и измерить все файлы" button="Измерить" disabled={running} onClick={() => void api.analyzeLoudness(true)} />
          </Row>
          <Row id="library.curves" label="Пересчитать кривые Авто-EQ" kw="тональный баланс альбомов auto eq">
            <Action label="Пересчитать кривые Авто-EQ" hint="По уже измеренным спектрам" button="Пересчитать" disabled={running} onClick={() => void recomputeCurves(false)} />
          </Row>
          <Row id="library.spectraFull" label="Измерить спектры заново" kw="тональный баланс авто-eq auto eq спектр">
            <Action label="Измерить спектры заново" hint="Все файлы, в фоне — для кривых Авто-EQ" button="Измерить" disabled={running} onClick={() => void recomputeCurves(true)} />
          </Row>
          <Row id="history.clear" label="Очистить историю прослушиваний" kw="статистика стереть сброс">
            <Action label="Очистить историю прослушиваний" hint="Счётчики треков, ♥ и плейлисты не изменятся" button="Очистить…" onClick={() => void clearHistory()} />
          </Row>
          <Row id="library.formats" label="Форматы файлов" kw="flac mp3 кодеки codec lossless">
            <div className="set-formats">
              {stats.formats.map(([codec, count]) => (
                <div key={codec} className="set-format">
                  <span className="mono">{codec}</span>
                  <div className="set-bar"><i style={{ width: `${(count / (stats.formats[0]?.[1] || 1)) * 100}%` }} /></div>
                  <span className="mono muted">{n(count)}</span>
                </div>
              ))}
            </div>
          </Row>
        </Adv>
      </section>
    </>
  );
}

function Stat({ n: value, l }: { n: string; l: string }) {
  return <div className="set-stat"><div className="set-stat-n mono">{value}</div><div className="set-stat-l">{l}</div></div>;
}
