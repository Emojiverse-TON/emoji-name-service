import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['audit/round20/uri/**/*.spec.ts'], testTimeout: 1800000, hookTimeout: 1800000 },
});
