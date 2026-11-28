// Portable release: `npm run build:portable` → release/Riff/
//
//   release/Riff/
//     Riff.exe            the app (tauri build --no-bundle; UI embedded)
//     ffmpeg/ffmpeg.exe   optional fallback decoder (copied from C:\ffmpeg\bin if present)
//     data/               user data (library db, covers cache, settings) — created empty
//     README.txt          what lives where, requirements (WebView2), upgrade notes (Russian)
//
// Flags: --skip-build  only (re)assemble from an existing build
//        --no-ffmpeg   don't copy ffmpeg
//        --out <dir>   assemble somewhere else (default release/Riff); must be new, empty, or an
//                      earlier output of this script — anything else is refused, nothing is deleted
// Env:   CARGO_TARGET_DIR  cargo target dir (default Riff/target; a relative path is relative to Riff/)
//        RIFF_FFMPEG_SRC   folder with ffmpeg.exe (default C:\ffmpeg\bin)
// An existing release/Riff/data/ is kept (it is the user's library when the release is in use).
// The exe is checked before anything is replaced: its version resource must match package.json.
import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const args = new Set(argv);
const outIdx = argv.indexOf('--out');
const out = outIdx >= 0 && argv[outIdx + 1] ? resolve(argv[outIdx + 1]) : join(root, 'release', 'Riff');
// The cargo target dir, absolute. A relative CARGO_TARGET_DIR (e.g. `target/rel`) is taken relative
// to Riff/ and handed to the build as an absolute path: cargo resolves a relative one against ITS
// working directory, which under `tauri build` is src-tauri/ — the build then lands in
// src-tauri/target/… while this script would pick up whatever old exe lies in Riff/target/….
const targetDir = process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target');
const ffmpegSrc = process.env.RIFF_FFMPEG_SRC ?? 'C:\\ffmpeg\\bin';
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

function run(cmd, argv) {
  console.log(`> ${cmd} ${argv.join(' ')}`);
  const r = spawnSync(cmd, argv, { cwd: root, stdio: 'inherit', shell: true, env: { ...process.env, CARGO_TARGET_DIR: targetDir } });
  if (r.status !== 0) { console.error(`✗ ${cmd} failed (${r.status})`); process.exit(r.status ?? 1); }
}

/** FileVersion from the exe's version resource (written by tauri-build from tauri.conf.json); null = not found. */
function exeVersion(path) {
  const b = readFileSync(path);
  const i = b.lastIndexOf(Buffer.from('FileVersion', 'utf16le'));
  return i < 0 ? null : /\d+(\.\d+)+/.exec(b.subarray(i + 22, i + 22 + 80).toString('utf16le'))?.[0] ?? null;
}

const mb = (p) => (statSync(p).size / 1048576).toFixed(1) + ' MB';

// Everything in the output folder except data/ is deleted below. That is only acceptable for a
// folder that is (or will be) a Riff release: an existing folder may hold nothing but what this
// script puts there. `--out D:\` or `--out E:\music` must fail, not wipe the drive.
const OWN = new Set(['riff.exe', 'ffmpeg', 'data', 'readme.txt']);
if (existsSync(out)) {
  if (!statSync(out).isDirectory()) { console.error(`✗ ${out} is not a folder`); process.exit(1); }
  const foreign = readdirSync(out).filter((n) => !OWN.has(n.toLowerCase()));
  if (foreign.length) {
    console.error(`✗ ${out} is not a Riff release folder (it contains: ${foreign.slice(0, 5).join(', ')}${foreign.length > 5 ? ', …' : ''}).\n  Nothing was changed — pass an empty or new folder to --out.`);
    process.exit(1);
  }
}

// A running release locks Riff.exe — fail before building/deleting anything.
const outExe = join(out, 'Riff.exe');
if (existsSync(outExe)) {
  try { closeSync(openSync(outExe, 'r+')); } catch {
    console.error(`✗ ${outExe} is in use — close Riff (tray → «Выход») or pass --out <dir>.`);
    process.exit(1);
  }
}

if (!args.has('--skip-build')) run('npx', ['tauri', 'build', '--no-bundle']);

const exe = ['riff.exe', 'Riff.exe'].map((n) => join(targetDir, 'release', n)).find(existsSync);
if (!exe) { console.error(`✗ no release exe in ${join(targetDir, 'release')}`); process.exit(1); }
// Never package a stale binary: the exe must be the version this tree says it is.
const built = exeVersion(exe);
if (built !== version) {
  console.error(`✗ ${exe} is version ${built ?? '(unknown)'}, but package.json says ${version} — this is not the build of the current tree.\n  Nothing was changed in ${out}.${args.has('--skip-build') ? ' Run without --skip-build.' : ''}`);
  process.exit(1);
}

// fresh folder, but never delete user data
mkdirSync(out, { recursive: true });
for (const name of readdirSync(out)) if (name.toLowerCase() !== 'data') rmSync(join(out, name), { recursive: true, force: true });
mkdirSync(join(out, 'data'), { recursive: true });

copyFileSync(exe, join(out, 'Riff.exe'));
console.log(`✓ Riff.exe ${built} (${mb(join(out, 'Riff.exe'))}, built ${statSync(exe).mtime.toLocaleString('sv')}) ← ${exe}`);

let ffmpegNote = 'не входит в сборку. Форматы, которые не читает встроенный декодер (WMA, часть APE/MPC), требуют ffmpeg.exe в папке ffmpeg\\ рядом с Riff.exe, в C:\\ffmpeg\\bin или в PATH.';
const ff = join(ffmpegSrc, 'ffmpeg.exe');
if (!args.has('--no-ffmpeg') && existsSync(ff)) {
  mkdirSync(join(out, 'ffmpeg'), { recursive: true });
  copyFileSync(ff, join(out, 'ffmpeg', 'ffmpeg.exe'));
  ffmpegNote = 'лежит в ffmpeg\\ — запасной декодер для форматов, которые не читает встроенный.';
  console.log(`✓ ffmpeg/ffmpeg.exe (${mb(ff)})`);
} else {
  console.log(`· ffmpeg skipped (${existsSync(ff) ? '--no-ffmpeg' : `${ff} not found`})`);
}

// UTF-8 with a BOM: Notepad on any Windows shows the Cyrillic text correctly
writeFileSync(join(out, 'README.txt'), '\ufeff' + [
  `Riff ${version} — портативная сборка`,
  '',
  'Запуск: Riff.exe. Установка не нужна. Всё своё Riff хранит в этой папке:',
  '  data\\            библиотека (library.sqlite), плейлисты, статистика, настройки,',
  '                   кэш обложек, положение окна, журнал riff.log',
  '  Чтобы перенести плеер вместе с библиотекой — скопируйте папку Riff целиком.',
  '',
  'Музыкальные файлы Riff только читает: теги, обложки и сами файлы не изменяются.',
  '',
  'Вне этой папки:',
  '  - %LOCALAPPDATA%\\dev.miko.riff — служебный кэш WebView2 (движок интерфейса);',
  '    можно удалить, пока Riff закрыт;',
  '  - реестр (только HKEY_CURRENT_USER и только пока включено в «Настройки → Система»):',
  '    автозапуск с Windows и уведомления о смене трека. Выключили — запись удалена.',
  '',
  'Сеть: Riff сам никуда не обращается. Интернет нужен только для поиска профиля наушников',
  '(база AutoEQ на GitHub) и для раздела Spotify — если вы их включите.',
  '',
  'Обновление: закройте Riff и замените Riff.exe (папку data не трогайте). Перед обновлением',
  'формата библиотеки Riff сам делает копию: data\\library.sqlite.pre-v<N>-<дата>.bak.',
  'Более старая версия Riff библиотеку от новой может не открыть.',
  '',
  'Требования: Windows 10/11 x64 и Microsoft Edge WebView2 Runtime (в Windows 11 уже есть;',
  'иначе — https://developer.microsoft.com/microsoft-edge/webview2/).',
  '',
  `ffmpeg: ${ffmpegNote}`,
  '',
  'Первый запуск: «Настройки → Библиотека» → добавьте папку с музыкой (например, E:\\music).',
  'Riff проиндексирует её в фоне и будет следить за изменениями.',
  '',
].join('\r\n'));

console.log(`\n✓ release ready: ${out}`);
