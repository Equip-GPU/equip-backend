// drizzle-kit configuration: generates SQL migrations for the `equip` schema only (ARCHITECTURE.md §7.6).
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/index.ts',
  out: './migrations',
  schemaFilter: ['equip'],
  migrations: { schema: 'equip_meta', table: '__drizzle_migrations' },
  strict: true,
  verbose: true,
});
