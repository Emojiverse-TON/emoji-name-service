// R21-I1 — the audit/ evidence suite, wired into CI.
//
// WHY THIS FILE EXISTS
// --------------------
// Until round 21 the only vitest config in the repo was the root one, which
// includes `tests/**` and nothing else. `audit/` had accumulated ~180 spec files
// and ~1,205 `it()` blocks across rounds 8-21 — every per-finding pin written by
// every audit round — and **no CI step ran a single one of them**. The R21
// regression-integrity meta-audit then showed that five of the six mutations the
// `tests/**` suite failed to catch were caught here, i.e. the pins that mattered
// most were exactly the ones outside the gate. Four of them had also rotted (red
// or uncollectable on a clean tree) without anybody noticing, because nothing ran
// them.
//
// Each audit round folder still carries its own vitest.config.ts, and those stay
// — they are how you drive one folder while working on it, and the mutation
// harness (audit/round21/integrity/run.sh) invokes them per-folder by design.
// This config is the union, and it is what CI runs. A single config was chosen
// over a shell loop over `audit/*/*/vitest.config.ts` because:
//
//   * a loop needs explicit `|| exit 1` bookkeeping to avoid the classic
//     "last command's exit code wins" bug, and would have hidden a red folder;
//   * 30 separate vitest processes pay 30 x startup + 30 x sandbox warmup on a
//     2-core runner, and the round folders are wildly uneven (round17/gas alone
//     is 283s), so one pool schedules them far better;
//   * the per-folder configs differ in exactly two ways, both unifiable here.
//
// RECONCILING THE PER-FOLDER SETTINGS
//   * timeouts: folders range 180_000 - 1_800_000. Taking the max is safe: a
//     timeout is an upper bound, not a schedule, so a fast folder is unaffected.
//   * audit/round16/nft sets `esbuild.target: 'es2022'`; applied globally here,
//     which is a no-op for every other folder.
//   * audit/round16/authz used to set a `root` pointing at a nonexistent
//     directory (R21-I3). That was a bug, now fixed, and is not reproduced.
//
// THE EXCLUDE LIST IS NOT A CONVENIENCE
// -------------------------------------
// `audit/` holds two kinds of file: regression pins ("this fix holds") and
// finding demonstrations ("here is the bug, measured"). The second kind MUST go
// red when the bug is fixed — that is the fix working — so it cannot be in a
// gate. Rather than dropping whole rounds silently (which is how audit/ ended up
// outside CI in the first place), every excluded file is named in
// audit/quarantine.json with the finding that made it red, documented in
// audit/QUARANTINE.md, driven by `npm run ci:quarantine`, and guarded by
// tests/AuditQuarantine.spec.ts so the hole cannot widen unnoticed.
//
// Set AUDIT_NO_EXCLUDE=1 to run the whole tree including the quarantine.
import { defineConfig } from 'vitest/config';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const quarantine: string[] = process.env.AUDIT_NO_EXCLUDE
    ? []
    : Object.keys(JSON.parse(readFileSync(
        fileURLToPath(new URL('./audit/quarantine.json', import.meta.url)), 'utf8')).files);

export default defineConfig({
  esbuild: { target: 'es2022' },
  test: {
    include: ['audit/**/*.spec.ts'],
    exclude: ['**/node_modules/**', ...quarantine],
    // The evidence suites are sandbox-heavy and some fuzz for minutes. Max of
    // every per-folder setting.
    testTimeout: 1_800_000,
    hookTimeout: 1_800_000,
    // A file that fails to COLLECT (a dead import path, a missing artifact read
    // at module scope) must fail the run, not be skipped. That is the exact
    // failure mode R21-I3 found four instances of.
    passWithNoTests: false,
  },
});
