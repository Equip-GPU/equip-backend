import { defineConfig } from 'vitest/config';

// Database integration tests against the dedicated Supabase test project (TEST_DATABASE_URL).
// Fails loudly when the database is not configured; never silently skipped.
export default defineConfig({
  test: { include: ['test/**/*.db.test.ts'], environment: 'node', fileParallelism: false, testTimeout: 60_000, hookTimeout: 180_000 },
});
