import { defineConfig } from 'vitest/config';

// Real local EVM integration tests (*.anvil.test.ts). Each file starts and stops its own Anvil node on a
// free port and deploys the candidate-v1 stack with Foundry. Skips when Foundry is not installed.
export default defineConfig({
  test: { include: ['test/**/*.anvil.test.ts'], environment: 'node', fileParallelism: false, testTimeout: 120_000, hookTimeout: 180_000 },
});
