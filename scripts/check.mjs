// One-shot verification: `npm run check` (all) or `npm run check -- --fast` (skip Rust).
import { spawnSync } from 'node:child_process';

const fast = process.argv.includes('--fast');
const steps = [
  ['TypeScript', 'npx', ['tsc', '--noEmit', '-p', '.']],
  ['Unit tests', 'npx', ['vitest', 'run']],
  ...(fast ? [] : [
    ['Rust clippy', 'cargo', ['clippy', '--workspace', '--all-targets', '--', '-D', 'warnings']],
    ['Rust tests', 'cargo', ['test', '--workspace']],
  ]),
];

let failed = false;
for (const [name, cmd, args] of steps) {
  const t = Date.now();
  process.stdout.write(`\n▶ ${name}\n`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: true });
  const ok = r.status === 0;
  process.stdout.write(`${ok ? '✓' : '✗'} ${name} (${((Date.now() - t) / 1000).toFixed(1)}s)\n`);
  if (!ok) { failed = true; break; }
}
process.exit(failed ? 1 : 0);
