import { defineConfig } from 'vitest/config';

// Unit tests for pure money, formatting and calculator modules.
export default defineConfig({ test: { include: ['src/**/*.test.ts'], environment: 'node' } });
