// Scoped vitest config for the round-21 TSA verification specs.
// The root vitest.config.ts only includes tests/**, and this round is not allowed
// to write there, so these specs run under their own config:
//
//   npx vitest run --config audit/round21/tsa/vitest.r21.config.ts
//
// `root` stays the repo root so the specs resolve build/*.boc.b64 and the fixture.
import { defineConfig } from 'vitest/config';
export default defineConfig({
    test: {
        include: ['audit/round21/tsa/tests/**/*.spec.ts'],
        testTimeout: 240000,
        hookTimeout: 240000,
    },
});
