import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['audit/round16/verify-sev/**/*.spec.ts'], testTimeout: 600000, hookTimeout: 600000 },
});
