import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['audit/round17/refute-high/**/*.spec.ts'], testTimeout: 600000, hookTimeout: 600000 },
});
