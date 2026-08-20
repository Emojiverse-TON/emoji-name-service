// Scoped config for the round-21 FIX proofs. The root vitest.config.ts only
// includes tests/**, and the round-21 material lives under audit/.
//
//   npx vitest run --config audit/round21/fixes/vitest.config.ts
//
// The BEFORE numbers these specs cite were measured with
// audit/round21/tsa/vitest.r21.config.ts against build
// DF6B8A11047069C7 / FAFF3635BB85F94E / 9E9F0B3791770749.
import { defineConfig } from 'vitest/config';
export default defineConfig({
    test: {
        include: ['audit/round21/fixes/**/*.spec.ts'],
        testTimeout: 240000,
        hookTimeout: 240000,
    },
});
