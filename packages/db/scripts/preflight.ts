// Read-only isolation preflight for destructive database tests (Phase 4, 4.2, ADR-78).
// Usage: APP_ENV=test ALLOW_TEST_DB_RESET=true pnpm db:preflight [-- --json <path>]
//
// Exits non-zero (fail-closed) unless every check passes:
//   1. static guard: TEST_DATABASE_URL is an identifiable Supabase project listed in
//      DISPOSABLE_DB_PROJECT_REFS, not in PROTECTED_DB_PROJECT_REFS, and different from
//      DATABASE_URL / DATABASE_URL_WORKER (all URL aliases);
//   2. every connection URL in `.env.staging` (when present) reaches a project other than the test
//      project, and each such project is listed in PROTECTED_DB_PROJECT_REFS;
//   3. the connected database carries the `test` marker recorded for the same project ref;
//   4. no order rows from a non-local chain (persistent testnet data) are present;
//   5. no runtime API/worker session is connected to the test database (pg_stat_activity);
//   6. no local API/worker process is running on this machine.
// Connection URLs, passwords and refs are never printed; refs appear only as short SHA-256 prefixes.
// Performs SELECT statements only.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import {
  assertNoPersistentChainRows,
  assertTestMarker,
  assertTestPreconditions,
  createPool,
  DatabaseGuardError,
  loadRootEnv,
  parseRefList,
  readMarker,
  REPO_ROOT_DIR,
  resolveFromRepoRoot,
  supabaseProjectRef,
  type SslMode,
} from '../src/index';

loadRootEnv();
const args = process.argv.slice(2);
const jsonPath = args.includes('--json') ? args[args.indexOf('--json') + 1] : undefined;

const tag = (ref: string | null): string => (ref ? `ref#${createHash('sha256').update(ref).digest('hex').slice(0, 8)}` : 'none');
const refOf = (url: string | undefined): string | null => {
  if (!url) return null;
  try {
    return supabaseProjectRef(url);
  } catch {
    return null;
  }
};

interface Check { id: string; ok: boolean; detail: string }
const checks: Check[] = [];
const record = (id: string, ok: boolean, detail: string): void => {
  checks.push({ id, ok, detail });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${id}: ${detail}\n`);
};

let testRef: string | null = null;
let testUrl: string | undefined;
try {
  const target = assertTestPreconditions({
    testUrl: process.env.TEST_DATABASE_URL,
    devUrl: process.env.DATABASE_URL,
    workerUrl: process.env.DATABASE_URL_WORKER,
    appEnv: process.env.APP_ENV,
    allowReset: process.env.ALLOW_TEST_DB_RESET,
    disposableRefs: process.env.DISPOSABLE_DB_PROJECT_REFS,
    protectedRefs: process.env.PROTECTED_DB_PROJECT_REFS,
  });
  testRef = target.projectRef;
  testUrl = target.url;
  record('static-guard', true, `test target ${tag(testRef)} is allowlisted; DATABASE_URL ${process.env.DATABASE_URL ? `set (${tag(refOf(process.env.DATABASE_URL))})` : 'unset'}; DATABASE_URL_WORKER ${process.env.DATABASE_URL_WORKER ? `set (${tag(refOf(process.env.DATABASE_URL_WORKER))})` : 'unset'}`);
} catch (e) {
  record('static-guard', false, e instanceof Error ? e.message : 'unknown error');
}

const migratorRef = refOf(process.env.DATABASE_URL_MIGRATOR);
record('migrator-target', migratorRef === null || migratorRef === testRef || parseRefList(process.env.PROTECTED_DB_PROJECT_REFS).includes(migratorRef),
  `DATABASE_URL_MIGRATOR ${process.env.DATABASE_URL_MIGRATOR ? `reaches ${tag(migratorRef)}${migratorRef === testRef ? ' (the test project; tooling only, never runtime)' : ''}` : 'unset'}`);

const protectedRefs = parseRefList(process.env.PROTECTED_DB_PROJECT_REFS);
const stagingPath = `${REPO_ROOT_DIR}.env.staging`;
if (existsSync(stagingPath)) {
  const staging = parseEnv(readFileSync(stagingPath, 'utf8'));
  const names = ['DATABASE_URL', 'DATABASE_URL_WORKER', 'DATABASE_URL_MIGRATOR', 'TEST_DATABASE_URL'];
  const refs = names.map((n) => [n, refOf(staging[n])] as const).filter(([, r]) => r !== null) as Array<readonly [string, string]>;
  const overlap = refs.filter(([, r]) => r === testRef).map(([n]) => n);
  const unprotected = refs.filter(([, r]) => !protectedRefs.includes(r)).map(([n]) => n);
  record('staging-separation', overlap.length === 0 && refs.length > 0, overlap.length ? `.env.staging ${overlap.join(', ')} reach the test project` : `${refs.length} staging URL(s) reach ${[...new Set(refs.map(([, r]) => tag(r)))].join(', ')}, not the test project`);
  record('staging-protected', unprotected.length === 0, unprotected.length ? `add the staging project ref to PROTECTED_DB_PROJECT_REFS (unlisted: ${unprotected.join(', ')})` : 'every staging project is listed in PROTECTED_DB_PROJECT_REFS');
} else {
  record('staging-separation', protectedRefs.length > 0, protectedRefs.length ? '.env.staging not present; PROTECTED_DB_PROJECT_REFS is set' : '.env.staging not present and PROTECTED_DB_PROJECT_REFS is empty');
}

try {
  // `pnpm dev:api` / `api:start` run `tsx src/main.ts` with the package as working directory, so match
  // the entry point and confirm the process working directory belongs to apps/api or apps/workers.
  const out = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  const candidates = out.split('\n')
    .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null && /(src\/main\.ts|dist\/main\.js|apps\/(api|workers)\/)/.test(m[2] ?? '') && !(m[2] ?? '').includes('preflight'));
  const hits = candidates.filter((m) => {
    if (/apps\/(api|workers)\//.test(m[2] ?? '')) return true;
    try {
      const cwd = execFileSync('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', m[1] ?? ''], { encoding: 'utf8' });
      return /\/apps\/(api|workers)\n/.test(`${cwd}\n`);
    } catch {
      return false;
    }
  });
  record('no-local-runtime', hits.length === 0, hits.length ? `${hits.length} local API/worker process(es) running; stop them first` : 'no local API/worker process found');
} catch {
  record('no-local-runtime', false, 'could not list local processes');
}

if (testUrl && testRef) {
  const pool = createPool({ url: testUrl, sslMode: (process.env.DATABASE_SSL_MODE as SslMode | undefined) ?? 'verify-full', caPath: process.env.DATABASE_SSL_CA_PATH ? resolveFromRepoRoot(process.env.DATABASE_SSL_CA_PATH) : undefined, max: 1, applicationName: 'equip-preflight' });
  try {
    try {
      await assertTestMarker(pool, testRef);
      record('marker', true, 'marker "test" recorded for the same project ref');
    } catch (e) {
      const m = await readMarker(pool).catch(() => null);
      record('marker', false, `${e instanceof Error ? e.message : 'unknown'} (current marker: ${m ?? 'missing'})`);
    }
    try {
      await assertNoPersistentChainRows(pool, false);
      const r = await pool.query<{ chain_id: number; n: string }>('select chain_id, count(*)::text as n from equip.orders group by chain_id order by chain_id').catch(() => ({ rows: [] as Array<{ chain_id: number; n: string }> }));
      record('no-persistent-rows', true, r.rows.length ? `orders by chain: ${r.rows.map((x) => `${x.chain_id}=${x.n}`).join(', ')}` : 'no order rows');
    } catch (e) {
      record('no-persistent-rows', false, e instanceof DatabaseGuardError ? e.message : 'query failed');
    }
    const s = await pool.query<{ application_name: string; n: string }>(
      "select coalesce(nullif(application_name, ''), '(none)') as application_name, count(*)::text as n from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend' group by 1 order by 1",
    );
    const runtime = s.rows.filter((x) => /^equip-(api|worker)$/.test(x.application_name));
    record('no-runtime-sessions', runtime.length === 0, `${s.rows.map((x) => `${x.application_name}=${x.n}`).join(', ') || 'no other client sessions'}`);
  } catch (e) {
    record('connect', false, e instanceof Error ? e.message.replace(/postgres(ql)?:\/\/\S+/g, '<url>') : 'connection failed');
  } finally {
    await pool.end();
  }
}

const passed = checks.every((c) => c.ok);
process.stdout.write(`\n${passed ? 'PREFLIGHT PASSED' : 'PREFLIGHT FAILED (fail-closed: do not run destructive tests)'} (${checks.filter((c) => c.ok).length}/${checks.length})\n`);
if (jsonPath) {
  writeFileSync(jsonPath, `${JSON.stringify({ at: new Date().toISOString(), testTarget: tag(testRef), passed, checks }, null, 2)}\n`);
}
process.exitCode = passed ? 0 : 1;
