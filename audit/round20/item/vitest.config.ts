import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['audit/round20/item/**/*.spec.ts'], testTimeout: 900000, hookTimeout: 900000 },
});
