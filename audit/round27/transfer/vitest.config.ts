import { defineConfig } from 'vitest/config';
export default defineConfig({
  esbuild: { target: 'es2022' },
  test: {
    include: ['audit/round27/transfer/**/*.spec.ts'],
    testTimeout: 1_200_000, hookTimeout: 1_200_000,
    fileParallelism: false,
  },
});
