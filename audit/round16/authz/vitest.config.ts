// R21-I3 (regression-integrity meta-audit): `root` was set to
// '/home/claude/audit/emoji-ns-backend' — a directory that does not exist. vitest
// resolved the include glob against it, found nothing, and exited 1 with
// "No test files found", so the entire R16 authority-matrix folder (3 files,
// including C_commitreveal.spec.ts) has never run since it was written. Nothing
// in CI pointed at audit/** so the failure was never observed.
//
// There is no reason for this config to set `root` at all: every other audit
// folder omits it and lets vitest use the repo root (the config file's dir is not
// the root — vitest uses process.cwd() / the project root by default).
import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['audit/round16/authz/**/*.spec.ts'], testTimeout: 240000, hookTimeout: 240000 },
});
