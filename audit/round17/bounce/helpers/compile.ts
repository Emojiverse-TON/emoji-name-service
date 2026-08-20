// R21-I3 — make the R17 bounce probes SELF-SUFFICIENT.
//
// B_bounce_ingress.spec.ts and C_realbounce.spec.ts read their probe bytecode
// from `/tmp/r17/helpers/*.boc.b64`. That directory is a round-17 scratch tree on
// one machine: on a fresh runner the readFileSync throws ENOENT and the tests
// fail for a reason that has nothing to do with the contracts. Nothing in CI ran
// audit/**, so that never surfaced.
//
// The two probe SOURCES were tiny and are now vendored next to this file, and
// compiled here with the repo's own tolk-js 1.4.2 — the same compiler and the
// same fsReadCallback shape build.mjs uses. The probes stay out of contracts/
// (the round-17 constraint that put them in /tmp in the first place); they are
// audit fixtures, not shipped code, and `npm run build` does not see them.
//
// Compiled once per process and cached, because a tolk compile is ~1s.
import { Cell } from '@ton/core';
import { readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = fileURLToPath(new URL('../../../../', import.meta.url));

const cache = new Map<string, Cell>();

export async function probeCode(name: 'r17_probe' | 'nobounce_handler'): Promise<Cell> {
    const hit = cache.get(name);
    if (hit) return hit;
    const { runTolkCompiler } = await import('@ton/tolk-js');
    const res: any = await runTolkCompiler({
        entrypointFileName: join(HERE, `${name}.tolk`),
        fsReadCallback: (p: string) => readFileSync(
            p.startsWith('@stdlib/')
                ? join(REPO, 'node_modules/@ton/tolk-js/dist/tolk-stdlib',
                       p.slice(8) + (p.endsWith('.tolk') ? '' : '.tolk'))
                : p,
            'utf-8'),
    });
    if (res.status !== 'ok') throw new Error(`probe ${name} did not compile: ${res.message}`);
    const cell = Cell.fromBase64(res.codeBoc64);
    cache.set(name, cell);
    return cell;
}
