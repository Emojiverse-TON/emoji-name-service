import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['audit/round16/value/**/*.spec.ts'], testTimeout: 300000, hookTimeout: 300000 },
});
