import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['audit/tsa-fresh/tests/**/*.spec.ts'], testTimeout: 300000, hookTimeout: 300000 },
});
