import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
    testTimeout: 30_000,
    setupFiles: ['test/setup.ts'],
    globalSetup: ['test/temp-folders.ts'],
  },
});
