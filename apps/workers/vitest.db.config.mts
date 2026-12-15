import { defineConfig } from 'vitest/config';

// Database integration tests against the dedicated Supabase test project (TEST_DATABASE_URL).
// Lifecycle scenarios run hundreds of short transactions; against a remote pooler (~100 ms round trip)
// one scenario takes several minutes, so the per-test timeout is generous. Fails loudly when not configured.
export default defineConfig({
  test: { include: ['test/**/*.db.test.ts'], environment: 'node', fileParallelism: false, testTimeout: 900_000, hookTimeout: 300_000 },
});
