import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['audit/round23/wallets/**/*.spec.ts'], testTimeout: 600000, hookTimeout: 600000 },
});
