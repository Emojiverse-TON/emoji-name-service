// R26-FUZZ — per-folder driver, matching the house convention (audit/round25).
//
// This folder is a REGRESSION-PIN folder, not a finding-demonstration folder:
// every spec here asserts a property that must hold on the shipped build, so it
// is safe in `npm run test:audit` (the root audit config already globs
// `audit/**/*.spec.ts`) with no quarantine entry.
//
// The campaign is iteration-count-configurable — see FUZZ_SCALE in `_fuzz.ts`.
// The default is sized for a 2-core box; CI/overnight runs raise it.
import { defineConfig } from 'vitest/config';
export default defineConfig({
  esbuild: { target: 'es2022' },
  test: {
    include: ['audit/round26/arith/**/*.spec.ts'],
    testTimeout: 1_800_000,
    hookTimeout: 1_800_000,
    passWithNoTests: false,
  },
});
