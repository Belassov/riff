// Portable release: `npm run build:portable` → release/Riff/
//
//   release/Riff/
//     Riff.exe            the app (tauri build --no-bundle; UI embedded)
//     ffmpeg/ffmpeg.exe   optional fallback decoder (copied from C:\ffmpeg\bin if present)
//     data/               user data (library db, covers cache, settings) — created empty
//     README.txt          requirements (WebView2) + where data lives
//
// Flags: --skip-build  only (re)assemble from an existing build
//        --no-ffmpeg   don't copy ffmpeg
//        --out <dir>   assemble somewhere else (default release/Riff)
// An existing release/Riff/data/ is kept (it is the user's library when the release is in use).
import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const args = new Set(argv);
const outIdx = argv.indexOf('--out');
const out = outIdx >= 0 && argv[outIdx + 1] ? resolve(argv[outIdx + 1]) : join(root, 'release', 'Riff');
const targetDir = process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : join(root, 'target');
const ffmpegSrc = process.env.RIFF_FFMPEG_SRC ?? 'C:\\ffmpeg\\bin';

function run(cmd, argv) {
  console.log(`> ${cmd} ${argv.join(' ')}`);
  const r = spawnSync(cmd, argv, { cwd: root, stdio: 'inherit', shell: true });
  if (r.status !== 0) { console.error(`✗ ${cmd} failed (${r.status})`); process.exit(r.status ?? 1); }
}

const mb = (p) => (statSync(p).size / 1048576).toFixed(1) + ' MB';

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

// fresh folder, but never delete user data
mkdirSync(out, { recursive: true });
for (const name of readdirSync(out)) if (name.toLowerCase() !== 'data') rmSync(join(out, name), { recursive: true, force: true });
mkdirSync(join(out, 'data'), { recursive: true });

copyFileSync(exe, join(out, 'Riff.exe'));
console.log(`✓ Riff.exe (${mb(join(out, 'Riff.exe'))})`);

let ffmpegNote = 'not included (formats Symphonia cannot decode — e.g. WMA, some APE/MPC — need ffmpeg.exe in ffmpeg\\ next to Riff.exe, in C:\\ffmpeg\\bin, or on PATH).';
const ff = join(ffmpegSrc, 'ffmpeg.exe');
if (!args.has('--no-ffmpeg') && existsSync(ff)) {
  mkdirSync(join(out, 'ffmpeg'), { recursive: true });
  copyFileSync(ff, join(out, 'ffmpeg', 'ffmpeg.exe'));
  ffmpegNote = 'included in ffmpeg\\ (fallback decoder for formats Symphonia cannot decode).';
  console.log(`✓ ffmpeg/ffmpeg.exe (${mb(ff)})`);
} else {
  console.log(`· ffmpeg skipped (${existsSync(ff) ? '--no-ffmpeg' : `${ff} not found`})`);
}

writeFileSync(join(out, 'README.txt'), [
  'Riff — portable build',
  '',
  'Run Riff.exe. Nothing is installed and nothing is written outside this folder:',
  '  data\\            library database, cover cache, settings, window position, riff.log',
  '                   (move/copy the whole Riff folder to keep your library)',
  '',
  'Requirements: Windows 10/11 x64 with the Microsoft Edge WebView2 Runtime',
  '(preinstalled on Windows 11; otherwise https://developer.microsoft.com/microsoft-edge/webview2/).',
  '',
  `ffmpeg: ${ffmpegNote}`,
  '',
  'First run: open Settings → «Библиотека» and add your music folder (e.g. E:\\music);',
  'Riff indexes it in the background and watches it for changes.',
  '',
].join('\r\n'));

console.log(`\n✓ release ready: ${out}`);
