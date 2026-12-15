// Runs unit-test coverage (V8) for backend packages and writes a summary to docs/evidence/phase-2.
// Database integration suites are excluded here (they run through `pnpm test:db`).
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const pkgs = ['packages/shared', 'packages/chain', 'packages/providers', 'packages/swap', 'packages/crypto', 'packages/credit', 'packages/server', 'packages/db', 'apps/api', 'apps/workers'];
const summary = {};
for (const p of pkgs) {
  execFileSync('pnpm', ['exec', 'vitest', 'run', '--coverage.enabled', '--coverage.provider=v8', '--coverage.reporter=json-summary', '--coverage.reportsDirectory=coverage', '--coverage.include=src/**/*.ts', '--coverage.exclude=src/**/*.test.ts'], { cwd: `${root}${p}`, stdio: 'ignore' });
  const s = JSON.parse(readFileSync(`${root}${p}/coverage/coverage-summary.json`, 'utf8'));
  const files = Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'total').map(([k, v]) => [k.replace(`${root}${p}/`, ''), v.lines.pct]));
  summary[p] = { lines: s.total.lines.pct, branches: s.total.branches.pct, functions: s.total.functions.pct, files };
  process.stdout.write(`${p.padEnd(20)} lines ${String(s.total.lines.pct).padStart(6)}%  branches ${String(s.total.branches.pct).padStart(6)}%\n`);
}
mkdirSync(`${root}docs/evidence/phase-2`, { recursive: true });
writeFileSync(`${root}docs/evidence/phase-2/unit-coverage-summary.json`, `${JSON.stringify({ generatedAt: new Date().toISOString(), scope: 'unit tests only (no database)', summary }, null, 2)}\n`);
