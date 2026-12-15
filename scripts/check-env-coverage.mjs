// Environment coverage check (subphase 2.17): compares the Zod env schema, the root
// .env.example template, direct process.env reads in source code, and the private setup guide
// (when present). Prints names only, never values. Exit 1 on any mismatch.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const { EnvSchema } = await import(join(root, 'packages/server/src/env.ts'));
const schemaKeys = new Set(Object.keys(EnvSchema.shape));

const templateKeys = (file) => new Set([...readFileSync(join(root, file), 'utf8').matchAll(/^#?\s?([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]));
const rootTpl = templateKeys('.env.example');
// Foundry deployment scripts (contracts/script/*.s.sol) read public addresses from contracts/.env.
const contractsTpl = existsSync(join(root, 'contracts/.env.example')) ? templateKeys('contracts/.env.example') : new Set();

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (['node_modules', '.next', 'dist', 'coverage', '.turbo'].includes(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mts|mjs)$/.test(name) && !/\.test\./.test(name)) out.push(p);
  }
  return out;
}
const files = [...walk(join(root, 'apps')), ...walk(join(root, 'packages'))];
const reads = new Map();
for (const f of files) {
  for (const m of readFileSync(f, 'utf8').matchAll(/process\.env\.([A-Z][A-Z0-9_]+)|process\.env\[['"]([A-Z][A-Z0-9_]+)['"]\]/g)) {
    const k = m[1] ?? m[2];
    if (k.endsWith("_")) continue; // dynamic prefix access (e.g. NEXT_PUBLIC_ lookups), not a variable name
    reads.set(k, [...(reads.get(k) ?? []), f.replace(root, '')]);
  }
}
const SHELL_ONLY = new Set(['E2E_BASE_URL', 'E2E_TESTNET', 'E2E_TESTNET_BASE_URL', 'CI', 'NODE_ENV', 'PATH', 'HOME', 'PLAYWRIGHT_JSON_OUTPUT', 'EVIDENCE_DIR', 'MAINNET_VERIFY_RPC_URL', 'REFERENCE_RPC_URL', 'FORK_REHEARSAL_PORT', 'FORK_LIVE_PORT', 'FORK_CREDIT_PORT', 'FORK_CREDIT_SYMBOL', 'LIFECYCLE_EVIDENCE_OUT', 'VERCEL']); // VERCEL is set by the hosting platform itself
// Tooling-only variables documented in the root template but not part of the service schema
// (read by packages/db/scripts/provision-logins.ts and the testnet lifecycle tooling, never by the API or worker).
const TOOLING = new Set(['DB_LOGIN_API_PASSWORD', 'DB_LOGIN_WORKER_PASSWORD', 'TESTNET_BUYER_PRIVATE_KEY', 'DISPOSABLE_DB_PROJECT_REFS', 'PROTECTED_DB_PROJECT_REFS', 'ALLOW_DISCARD_TESTNET_ROWS']);
const problems = [];
for (const k of schemaKeys) if (!rootTpl.has(k)) problems.push(`schema key missing from .env.example: ${k}`);
for (const k of rootTpl) if (!schemaKeys.has(k) && !SHELL_ONLY.has(k) && !TOOLING.has(k)) problems.push(`.env.example key not in schema: ${k}`);
for (const k of TOOLING) if (!rootTpl.has(k)) problems.push(`tooling key missing from .env.example: ${k}`);
for (const [k, where] of reads) {
  if (!schemaKeys.has(k) && !SHELL_ONLY.has(k) && !TOOLING.has(k)) problems.push(`process.env.${k} read in ${where[0]} but not documented in any template`);
}
const guidePath = join(root, 'ENV_SETUP.local.md');
let guideCount = 'guide not present';
if (existsSync(guidePath)) {
  const guide = readFileSync(guidePath, 'utf8');
  const all = new Set([...schemaKeys, ...TOOLING, ...contractsTpl]);
  const missing = [...all].filter((k) => !guide.includes(`\`${k}\``));
  for (const k of missing) problems.push(`variable not documented in ENV_SETUP.local.md: ${k}`);
  guideCount = `${all.size - missing.length}/${all.size} documented in guide`;
}
process.stdout.write(`schema keys: ${schemaKeys.size}\nroot template keys: ${rootTpl.size}\ncontracts template keys: ${contractsTpl.size}\ntooling keys: ${TOOLING.size}\nprocess.env names read in code: ${reads.size}\n${guideCount}\n`);
if (problems.length) {
  process.stdout.write(`\n${problems.length} problem(s):\n- ${problems.join('\n- ')}\n`);
  process.exit(1);
}
process.stdout.write('OK: 0 missing, 0 unmatched\n');
