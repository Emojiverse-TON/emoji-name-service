/**
 * R31 VERIFY — shared rig for the C1/C2/C3 correction review.
 *
 * Five registrar bytecodes are addressable by name so every A/B below runs
 * against real compiled code rather than a transcription:
 *
 *   base   B14FE09011DBA7E4  pre-R31, no ZWJ-continuer rule at all
 *   eager  8A7A73C00C411464  wide rule, `val isContinuerCp = …` computed for
 *                            EVERY codepoint (the form that was in contracts/)
 *   short  D24217ACA70FDCD4  wide rule behind `prevWasZwj &&` (short-circuit)
 *   nested DF4340943D147D52  wide rule as a nested if
 *   narrow 429B0BC5A0DABB93  THE CORRECTION — three continuers, short-circuit
 *                            (== the shipped build)
 */
import { Cell } from '@ton/core';
import { readFileSync } from 'fs';
import { deployRegistrar, callCheckName, callUnits, Reg } from '../adversarial-registrar/_h';

const P = 'audit/round31/adversarial-registrar/_prepatch';
const boc = (p: string) => Cell.fromBase64(readFileSync(p, 'utf-8'));

// POST-R31 REPAIR — `eager` moved. It used to read
// `audit/round31/boc/pre/emoji_registrar_v4.boc.b64`, i.e. the slot
// `audit/round31/use.sh` documents as "the PRE-R31 bytecode", and every OTHER
// file in that directory really was pre-R31. The eager-wide variant had no
// source and no artifact of its own, so it was parked in the pre-R31 tree —
// which meant `use.sh pre` installed a WIDE-RULE registrar while labelling the
// run PRE, and `audit/round31/revert.mjs` (which never touched the registrar)
// could not have produced anything else. Fixing revert.mjs to reproduce
// B14FE09011DBA7E4 collided with this immediately, which is the collision
// working. The variant now has `_prepatch/emoji_registrar_v4_eagerwide.tolk` and
// its own artifact, built by `_buildprepatch.ts` with the other three, and
// `boc/pre` is honestly the pre-R31 tree.
export const CODE = {
    base:   () => boc(`${P}/registrar_prepatch.boc.b64`),
    eager:  () => boc(`${P}/registrar_eagerwide.boc.b64`),
    short:  () => boc(`${P}/registrar_shortcircuit.boc.b64`),
    nested: () => boc(`${P}/registrar_nested.boc.b64`),
    narrow: () => boc('build/emoji_registrar_v4.boc.b64'),
};
export type Build = keyof typeof CODE;

/**
 * The hash each named build MUST have. A slot pointing at the wrong artifact is
 * otherwise silent — the A/B still runs, still prints, and compares the wrong
 * two programs. That is exactly what happened to `eager`.
 */
export const EXPECTED_HASH: Record<Build, string> = {
    base:   'B14FE09011DBA7E4',
    eager:  '8A7A73C00C411464',
    short:  'D24217ACA70FDCD4',
    nested: 'DF4340943D147D52',
    narrow: '429B0BC5A0DABB93',
};

export const hashOf = (b: Build) => CODE[b]().hash().toString('hex').slice(0, 16).toUpperCase();

export async function reg(b: Build): Promise<Reg> {
    const got = hashOf(b);
    if (got !== EXPECTED_HASH[b]) {
        throw new Error(`R31/verify: build "${b}" is ${got}, expected ${EXPECTED_HASH[b]}. `
            + `The artifact behind that name changed — re-run `
            + `\`npx tsx audit/round31/adversarial-registrar/_buildprepatch.ts\` (and `
            + `\`node build.mjs\` for "narrow"). Do NOT relax this: an A/B against the `
            + `wrong control is worse than no A/B.`);
    }
    return deployRegistrar(CODE[b]());
}

export { callCheckName, callUnits };
export type { Reg };

/** hex codepoint listing, for logs */
export const cps = (s: string) => [...s].map(c => c.codePointAt(0)!.toString(16).toUpperCase()).join(' ');
export const S = (...c: number[]) => c.map(x => String.fromCodePoint(x)).join('');
