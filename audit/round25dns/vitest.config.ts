import { defineConfig } from 'vitest/config';
export default defineConfig({
  esbuild: { target: 'es2022' },
  test: { include: ['audit/round25dns/**/*.spec.ts'], testTimeout: 600000, hookTimeout: 600000 },
});
