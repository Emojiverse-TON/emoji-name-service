import { defineConfig } from 'vitest/config';
export default defineConfig({
  esbuild: { target: 'es2022' },
  test: { include: ['audit/round30/scanners/**/*.spec.ts'], testTimeout: 900000, hookTimeout: 900000 },
});
