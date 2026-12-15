import { defineConfig } from 'vitest/config';

// Unit tests. Database integration tests (*.db.test.ts) run only through vitest.db.config.mts.
export default defineConfig({
  test: { include: ['src/**/*.test.ts', 'test/**/*.test.ts'], exclude: ['**/*.db.test.ts', '**/node_modules/**'], environment: 'node' },
});
