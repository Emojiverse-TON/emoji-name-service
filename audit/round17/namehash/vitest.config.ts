import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['audit/round17/namehash/**/*.spec.ts'], testTimeout: 300000, hookTimeout: 300000 },
});
