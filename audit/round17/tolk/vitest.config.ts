import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['audit/round17/tolk/**/*.spec.ts'], testTimeout: 240000, hookTimeout: 240000 },
});
