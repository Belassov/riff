// `npm run e2e:build` — build the E2E test exe: target/e2e/e2e/riff.exe (UI embedded).
//
//   1. vite build → .e2e/dist            (own folder: never races with `npm run build:web` / dist/)
//   2. cargo build -p riff --profile e2e --features tauri/custom-protocol
//        CARGO_TARGET_DIR=target/e2e     (own target dir: never fights other agents' cargo locks)
//        TAURI_CONFIG={"build":{"frontendDist":"../.e2e/dist"}}
//
// This is what `tauri build --no-bundle` does (custom-protocol = embed the frontend instead of
// using devUrl), minus the bundler, with the `e2e` cargo profile (release speed, no LTO,
// incremental): cold ≈ 4 min, a rebuild after a change ≈ 30–40 s (more while other agents compile).
// A failed build leaves the previous exe in place.
//
// Flags:
//   --skip-web            reuse .e2e/dist (Rust-only change)
//   --skip-rust           only rebuild the frontend bundle (check that it builds; the exe is not relinked)
//   --head <path> [...]   the shared tree does not compile because ANOTHER agent is in the middle of
//                         an edit: build from a snapshot (.e2e/snap/ = copy of Cargo.*, crates/,
//                         src-tauri/) in which each <path> (relative to Riff/, file or folder) is
//                         taken from git HEAD instead of the working tree. Example:
//                           npm run e2e:build -- --head crates/riff-spotify --head Cargo.toml
//                         Your own changes are still in the build as long as they are outside <path>.
//                         The frontend is always the working tree's.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DIST_DIR, E2E_DIR, ROOT, TARGET_DIR } from './lib/paths.mjs';

const argv = process.argv.slice(2);
const args = new Set(argv);
const heads = argv.flatMap((a, i) => (a === '--head' && argv[i + 1] ? [argv[i + 1].replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '')] : []));
const BUILT_EXE = join(TARGET_DIR, 'e2e', 'riff.exe');

function fail(msg, code = 1) { console.error(`✗ ${msg}`); process.exit(code); }

function run(name, cmd, cmdArgs, { env = {}, cwd = ROOT } = {}) {
  const t = Date.now();
  console.log(`\n▶ ${name}\n> ${cmd} ${cmdArgs.join(' ')}`);
  const r = spawnSync(cmd, cmdArgs, { cwd, stdio: 'inherit', shell: true, env: { ...process.env, ...env } });
  const secs = ((Date.now() - t) / 1000).toFixed(1);
  if (r.status !== 0) fail(`${name} failed (${r.status}) after ${secs}s${existsSync(BUILT_EXE) ? ' — the previous exe is still in place' : ''}`, r.status ?? 1);
  console.log(`✓ ${name} (${secs}s)`);
}

/** Copy the Rust sources to .e2e/snap and replace the `--head` paths with their git HEAD versions. */
function makeSnapshot() {
  const snap = join(E2E_DIR, 'snap');
  rmSync(snap, { recursive: true, force: true });
  mkdirSync(snap, { recursive: true });
  for (const f of ['Cargo.toml', 'Cargo.lock']) cpSync(join(ROOT, f), join(snap, f));
  cpSync(join(ROOT, 'crates'), join(snap, 'crates'), { recursive: true });
  cpSync(join(ROOT, 'src-tauri'), join(snap, 'src-tauri'), { recursive: true, filter: (src) => !/[\\/]src-tauri[\\/](target|gen)$/.test(src) });
  const git = (a, opts = {}) => spawnSync('git', a, { cwd: ROOT, maxBuffer: 512 << 20, ...opts });
  for (const p of heads) {
    if (p.includes('..') || !/^(Cargo\.(toml|lock)$|crates\/|src-tauri\/)/.test(p)) fail(`--head ${p}: only Cargo.toml, Cargo.lock, crates/… and src-tauri/… can be taken from HEAD`);
    rmSync(join(snap, p), { recursive: true, force: true });
    const tar = git(['archive', '--format=tar', 'HEAD', p]); // run inside Riff/ → paths in the archive are relative to Riff/
    if (tar.status !== 0) fail(`--head ${p}: not in git HEAD (${String(tar.stderr).trim()})`);
    mkdirSync(dirname(join(snap, p)), { recursive: true });
    const x = spawnSync('tar', ['-x', '-f', '-', '-C', snap], { input: tar.stdout });
    if (x.status !== 0) fail(`--head ${p}: could not unpack (${String(x.stderr).trim()})`);
    console.log(`· ${p} ← git HEAD`);
  }
  return snap;
}

mkdirSync(E2E_DIR, { recursive: true });

if (!args.has('--skip-web')) run('frontend bundle', 'npx', ['vite', 'build', '--outDir', '.e2e/dist', '--emptyOutDir']);
if (!existsSync(DIST_DIR)) fail(`${DIST_DIR} is missing — run without --skip-web`);

if (!args.has('--skip-rust')) {
  const cwd = heads.length ? makeSnapshot() : ROOT;
  if (args.has('--dry')) { console.log(`snapshot ready: ${cwd} (--dry: not building)`); process.exit(0); }
  run(heads.length ? 'test exe (snapshot build)' : 'test exe', 'cargo', ['build', '-p', 'riff', '--profile', 'e2e', '--features', 'tauri/custom-protocol'], {
    cwd,
    env: {
      CARGO_TARGET_DIR: TARGET_DIR,
      // Merged over src-tauri/tauri.conf.json by tauri-build + the context macro. Must stay a
      // RELATIVE path (relative to src-tauri/): an absolute "C:/…" is parsed as a URL and the app
      // would load file:// pages instead of the embedded bundle.
      TAURI_CONFIG: JSON.stringify({ build: { frontendDist: heads.length ? '../../dist' : '../.e2e/dist' } }),
    },
  });
  if (!existsSync(BUILT_EXE)) fail(`build succeeded but ${BUILT_EXE} does not exist`);
  console.log(`\n✓ ${BUILT_EXE} (${(statSync(BUILT_EXE).size / 1048576).toFixed(1)} MB)${heads.length ? `\n  snapshot build: ${heads.join(', ')} from git HEAD — rebuild without --head once the tree compiles again` : ''}`);
}
