// `npm run e2e:build` — build the E2E test exe: target/e2e/e2e/riff.exe (UI embedded).
//
//   1. vite build → .e2e/dist            (own folder: never races with `npm run build:web` / dist/)
//   2. cargo build -p riff --profile e2e --features tauri/custom-protocol
//        CARGO_TARGET_DIR=target/e2e     (own target dir: never fights other agents' cargo locks)
//        TAURI_CONFIG={"build":{"frontendDist":"../.e2e/dist"}}
//
// This is what `tauri build --no-bundle` does (custom-protocol = embed the frontend instead of
// using devUrl), minus the bundler, with the `e2e` cargo profile (release speed, no LTO,
// incremental) so a rebuild after a Rust change takes ~10–30 s and a UI-only change ~15 s.
//
// Flags: --skip-web   reuse .e2e/dist      --skip-rust   only rebuild the frontend bundle (then the
//        exe must be relinked to embed it, so this is only useful to check the bundle builds)
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { DIST_DIR, E2E_DIR, EXE, ROOT, TARGET_DIR } from './lib/paths.mjs';

const args = new Set(process.argv.slice(2));

function run(name, cmd, argv, env = {}) {
  const t = Date.now();
  console.log(`\n▶ ${name}\n> ${cmd} ${argv.join(' ')}`);
  const r = spawnSync(cmd, argv, { cwd: ROOT, stdio: 'inherit', shell: true, env: { ...process.env, ...env } });
  const secs = ((Date.now() - t) / 1000).toFixed(1);
  if (r.status !== 0) {
    console.error(`✗ ${name} failed (${r.status}) after ${secs}s`);
    process.exit(r.status ?? 1);
  }
  console.log(`✓ ${name} (${secs}s)`);
}

mkdirSync(E2E_DIR, { recursive: true });

if (!args.has('--skip-web')) {
  run('frontend bundle', 'npx', ['vite', 'build', '--outDir', '.e2e/dist', '--emptyOutDir']);
}
if (!existsSync(DIST_DIR)) {
  console.error(`✗ ${DIST_DIR} is missing — run without --skip-web`);
  process.exit(1);
}

if (!args.has('--skip-rust')) {
  run('test exe', 'cargo', ['build', '-p', 'riff', '--profile', 'e2e', '--features', 'tauri/custom-protocol'], {
    CARGO_TARGET_DIR: TARGET_DIR,
    // merged over src-tauri/tauri.conf.json by tauri-build + the context macro
    TAURI_CONFIG: JSON.stringify({ build: { frontendDist: '../.e2e/dist' } }),
  });
  if (!existsSync(EXE)) {
    console.error(`✗ build succeeded but ${EXE} does not exist`);
    process.exit(1);
  }
  console.log(`\n✓ ${EXE} (${(statSync(EXE).size / 1048576).toFixed(1)} MB)`);
}
