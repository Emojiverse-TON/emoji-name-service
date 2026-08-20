import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['audit/round16/dns/**/*.spec.ts'], testTimeout: 180000, hookTimeout: 180000 },
});
