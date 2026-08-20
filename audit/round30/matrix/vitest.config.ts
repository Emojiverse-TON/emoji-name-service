import { defineConfig } from 'vitest/config';
export default defineConfig({
  esbuild: { target: 'es2022' },
  test: { include: ['audit/round30/matrix/**/*.spec.ts'], testTimeout: 1800000, hookTimeout: 1800000 },
});
