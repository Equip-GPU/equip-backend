// CLI: read-only connectivity and configuration check. Prints server version, marker, roles, schema and
// RLS coverage. Uses DATABASE_URL_MIGRATOR (or --url-var NAME). Never prints credentials.
import { createPool, loadRootEnv, readMarker, type SslMode } from '../src/index';

loadRootEnv();
const varName = process.argv.includes('--url-var') ? (process.argv[process.argv.indexOf('--url-var') + 1] ?? 'DATABASE_URL_MIGRATOR') : 'DATABASE_URL_MIGRATOR';
const url = process.env[varName];
if (!url) { process.stderr.write(`${varName} is not set. See ENV_SETUP.local.md.\n`); process.exit(2); }
const u = new URL(url);
const pool = createPool({ url, sslMode: (process.env.DATABASE_SSL_MODE as SslMode | undefined) ?? 'verify-full', caPath: process.env.DATABASE_SSL_CA_PATH, max: 1, applicationName: 'equip-check' });
try {
  const v = await pool.query<{ server_version: string; server_version_num: string; current_user: string; ssl: boolean | null }>(
    "select current_setting('server_version') as server_version, current_setting('server_version_num') as server_version_num, current_user, (select ssl from pg_stat_ssl where pid = pg_backend_pid()) as ssl");
  const row = v.rows[0];
  // Client-side TLS of this connection (laptop/service → pooler). pg_stat_ssl on a pooler reports the pooler → Postgres hop instead.
  const client = await pool.connect();
  const clientTls = (client as unknown as { connection?: { stream?: { encrypted?: boolean; authorized?: boolean } } }).connection?.stream;
  client.release();
  const major = Math.floor(Number(row?.server_version_num ?? 0) / 10000);
  process.stdout.write(`Host: ${u.hostname}:${u.port || '5432'} (variable ${varName})\n`);
  process.stdout.write(`PostgreSQL: ${row?.server_version} (major ${major})  user: ${row?.current_user}\n`);
  process.stdout.write(`TLS client→server: ${clientTls?.encrypted ? 'yes' : 'no'}${clientTls?.encrypted ? ` (certificate verified: ${clientTls.authorized ? 'yes' : 'no'})` : ''}  server-side hop: ${row?.ssl ? 'yes' : 'no/unknown'}\n`);
  process.stdout.write(`Marker: ${(await readMarker(pool)) ?? 'missing'}\n`);
  const roles = await pool.query<{ rolname: string }>("select rolname from pg_roles where rolname like 'app\\_%' order by 1");
  process.stdout.write(`App roles: ${roles.rows.map((r) => r.rolname).join(', ') || 'none (run pnpm db:migrate)'}\n`);
  const t = await pool.query<{ total: string; rls: string }>("select count(*)::text as total, count(*) filter (where rowsecurity)::text as rls from pg_tables where schemaname = 'equip'");
  process.stdout.write(`equip tables: ${t.rows[0]?.total}  with RLS: ${t.rows[0]?.rls}\n`);
  const sup = await pool.query<{ rolname: string }>("select rolname from pg_roles where rolname in ('anon','authenticated','service_role') order by 1");
  process.stdout.write(`Supabase API roles present: ${sup.rows.map((r) => r.rolname).join(', ') || 'none'}\n`);
  if (major < 15) { process.stderr.write('WARNING: PostgreSQL major < 15; Supabase projects default to 17.\n'); process.exitCode = 1; }
} catch (e) {
  process.stderr.write(`Connection check failed: ${e instanceof Error ? e.message : 'unknown error'}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
