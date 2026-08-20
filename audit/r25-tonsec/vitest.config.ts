// R25-TONSEC — independent audit round run with the tonsec.dev
// "ton-smart-contract-audit" skill. Reproduction tests for the findings and
// corroboration tests for every claim the TSA runs make.
//
// Kept in its own folder per references/validation.md ("Do not modify the
// existing tests! Put reproduction tests in a separate location.").
import { defineConfig } from 'vitest/config';
export default defineConfig({
  esbuild: { target: 'es2022' },
  test: { include: ['audit/r25-tonsec/**/*.spec.ts'], testTimeout: 600000, hookTimeout: 600000 },
});
