// Static check: parses every migration statement with the real PostgreSQL parser (libpg-query, WASM).
// This validates syntax only; it is not a substitute for applying migrations to a real database.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as pg from 'libpg-query';

if (typeof pg.loadModule === 'function') await pg.loadModule();
const dir = fileURLToPath(new URL('../migrations', import.meta.url));
let total = 0;
for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
  const stmts = readFileSync(`${dir}/${f}`, 'utf8').split('--> statement-breakpoint').filter((s) => s.trim());
  for (const [i, s] of stmts.entries()) {
    try {
      await pg.parse(s);
    } catch (e) {
      process.stderr.write(`${f} statement ${i + 1}: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    }
  }
  total += stmts.length;
  process.stdout.write(`${f}: ${stmts.length} statements parsed\n`);
}
process.stdout.write(`OK: ${total} statements parsed (syntax only)\n`);
