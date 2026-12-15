import { defineConfig } from 'vitest/config';

// Unit tests. Database (*.db.test.ts) and Anvil (*.anvil.test.ts) integration tests use their own configs.
export default defineConfig({
  test: { include: ['src/**/*.test.ts', 'test/**/*.test.ts'], exclude: ['**/*.db.test.ts', '**/*.anvil.test.ts', '**/node_modules/**'], environment: 'node' },
});
