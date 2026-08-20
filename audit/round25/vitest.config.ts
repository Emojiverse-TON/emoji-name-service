// R25 — per-folder driver, matching the house convention.
//
// NOTE FOR CI, auction/escrow lens files only: `E_findings.spec.ts` is a FINDING
// DEMONSTRATION suite — it asserts the CURRENT behaviour of the four auction /
// escrow findings and must go RED when they are fixed, which is what
// audit/quarantine.json is for. `A_struct_bounds`, `B_escrow_solvency`,
// `C_lifecycle_races`, `D_settle_gas` and `F_placebid_arms` are regression pins
// and are safe in the gate as they stand.
import { defineConfig } from 'vitest/config';
export default defineConfig({
  esbuild: { target: 'es2022' },
  test: { include: ['audit/round25/**/*.spec.ts'], testTimeout: 600000, hookTimeout: 600000 },
});
