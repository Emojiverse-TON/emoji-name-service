// R31 S3 — THE FULL RESIDUAL, MEASURED.
//
// For eight live base names, insert EVERY one of the 2,077 codepoints the
// on-chain floor admits at EVERY position, ask the compiled `checkName` at the
// unit count the chain itself computes, and compare with `normalizeEmojiName`.
//
// Two divergence directions are recorded separately:
//   ORACLE-LIES    chain exit 0, normalizer does not accept THESE BYTES as the
//                  canonical spelling (either not_emoji, or ok with a different
//                  canonical form — which is the same harm: the user's bytes are
//                  not the bytes the signer will attest).
//   FALSE-NEGATIVE normalizer accepts the bytes verbatim, chain refuses.
//
// Usage: tsx S3_floor_sweep.ts <shard> <nshards>
import { writeFileSync } from 'fs';
import { deployRegistrar, SHIPPED, callCheckName, callUnits, namespaceCodepoints, hex } from './_h';
import { modelUnitsOf, modelCheckName } from './_model';
import { normalizeEmojiName } from '../../../wrappers/normalization';

const BASES: [string, string][] = [
    ['rocket', '\u{1F680}'],
    ['rocket-moon', '\u{1F680}\u{1F319}'],
    ['heart', '\u{2764}\u{FE0F}'],
    ['us-flag', '\u{1F1FA}\u{1F1F8}'],
    ['keycap-1', '\u{0031}\u{FE0F}\u{20E3}'],
    ['gb-eng', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'],
    ['family', '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}'],
    ['rainbow', '\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}'],
];

async function main() {
    const shard = Number(process.argv[2] ?? 0);
    const nshards = Number(process.argv[3] ?? 1);
    const floor = namespaceCodepoints();
    const cands: { base: string; s: string }[] = [];
    for (const [name, base] of BASES) {
        const chars = [...base];
        for (let pos = 0; pos <= chars.length; pos++) {
            for (const cp of floor) {
                const s = [...chars.slice(0, pos), String.fromCodePoint(cp), ...chars.slice(pos)].join('');
                if (Buffer.byteLength(s, 'utf8') > 110) continue;
                cands.push({ base: name, s });
            }
        }
    }
    const mine = cands.filter((_, i) => i % nshards === shard);
    console.log(`shard ${shard}/${nshards}: ${mine.length} of ${cands.length} candidates`);

    const R = await deployRegistrar(SHIPPED());
    const oracleLies: any[] = [];
    const falseNeg: any[] = [];
    const modelMismatch: any[] = [];
    let t0 = Date.now(), done = 0;
    for (const c of mine) {
        const k = modelUnitsOf(c.s);
        const kk = k > 0 ? k : 1;
        const a = await callCheckName(R, c.s, kk);
        const predicted = modelCheckName(c.s, kk);
        if (a.exit !== predicted) {
            const u = await callUnits(R, c.s);
            modelMismatch.push({ hex: hex(c.s), chain: a.exit, model: predicted, chainUnits: u.value, modelUnits: k });
        }
        const n = normalizeEmojiName(c.s);
        const normVerbatim = n.ok && n.canonical === c.s;
        if (a.exit === 0 && !normVerbatim) {
            oracleLies.push({ base: c.base, hex: hex(c.s), units: kk,
                              norm: n.ok ? `canon=${hex(n.canonical)}` : n.reason });
        } else if (a.exit !== 0 && normVerbatim && n.emojiCount === kk) {
            falseNeg.push({ base: c.base, hex: hex(c.s), units: kk, chain: a.exit });
        }
        if (++done % 2000 === 0) {
            process.stdout.write(`  ${done}/${mine.length} (${((Date.now() - t0) / done).toFixed(1)} ms/call) ` +
                `lies=${oracleLies.length} fn=${falseNeg.length} mm=${modelMismatch.length}\n`);
        }
    }
    console.log(`shard ${shard} done: ${done} candidates, oracle-lies=${oracleLies.length}, ` +
                `false-negatives=${falseNeg.length}, model-mismatches=${modelMismatch.length}`);
    writeFileSync(`audit/round31/adversarial-registrar/_out_S3_${shard}.json`,
        JSON.stringify({ shard, nshards, total: cands.length, mine: mine.length,
                         oracleLies, falseNeg, modelMismatch }, null, 2));
}
main();
