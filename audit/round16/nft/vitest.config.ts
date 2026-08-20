import { defineConfig } from 'vitest/config';
export default defineConfig({
  root: process.cwd(),
  esbuild: { target: 'es2022' },
  test: { include: ['audit/round16/nft/**/*.spec.ts'], testTimeout: 300000, hookTimeout: 300000 },
});
