import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['audit/round20/wallets/**/*.spec.ts'], testTimeout: 900000, hookTimeout: 900000 },
});
