/**
 * Applies committed migrations (forward-only) using the drizzle migrator with the `equip_meta` journal
 * schema. The history starts from a squashed baseline (0000_equip_baseline); its journal timestamp equals
 * the last migration applied before the squash, so an existing database skips it and a new database
 * applies it once.
 */
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { createDb } from './client';
import { assertMigrationAllowed } from './guard';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
export const JOURNAL_SCHEMA = 'equip_meta';

export async function runMigrations(pool: pg.Pool, opts: { allowProduction?: boolean } = {}): Promise<void> {
  await assertMigrationAllowed(pool, opts.allowProduction ?? false);
  await migrate(createDb(pool), { migrationsFolder: MIGRATIONS_DIR, migrationsSchema: JOURNAL_SCHEMA, migrationsTable: '__drizzle_migrations' });
}
