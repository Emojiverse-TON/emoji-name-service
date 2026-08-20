import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['audit/round16/fixes/**/*.spec.ts'], testTimeout: 240000, hookTimeout: 240000 },
});
