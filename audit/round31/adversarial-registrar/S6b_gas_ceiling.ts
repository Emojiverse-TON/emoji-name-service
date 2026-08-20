// R31 S6b — DOES R30-1 PUSH ANY LEGAL NAME ACROSS THE 300,000-GAS LITESERVER
// CEILING THAT WAS UNDER IT BEFORE?
//
// `checkName` is the oracle integrators are told to call. A liteserver refuses a
// get method over client_method_gas_limit = 300,000, so a name whose walk costs
// more is simply unanswerable through the public API. Round 30 measured
// 4 × 👩‍❤️‍💋‍👨 = 446,608 already over. The question here is the MARGIN: how many
// legal names sit in [300000 - Δ, 300000] and therefore stop being queryable.
import { writeFileSync } from 'fs';
import { deployRegistrar, SHIPPED, PREPATCH, callCheckName, frozenUnits, hex } from './_h';
import { normalizeEmojiName } from '../../../wrappers/normalization';

const CEIL = 300_000;
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

async function main() {
    const units = frozenUnits().map(s => { const n = normalizeEmojiName(s); return n.ok ? n.canonical : s; });
    // ZWJ-heavy units drive the cost; take the most expensive ones by byte length
    const heavy = units.filter(u => [...u].some(c => c.codePointAt(0) === 0x200D))
                       .sort((a, b) => bytes(b) - bytes(a));
    const light = units.filter(u => bytes(u) <= 8);
    console.log(`ZWJ units: ${heavy.length} (largest ${bytes(heavy[0])} B), small units: ${light.length}`);

    // build a ladder of legal names whose PRE-patch gas brackets 300k
    const cands: { s: string; k: number }[] = [];
    for (const h of heavy.slice(0, 60)) {
        for (let k = 1; k <= 7; k++) {
            const s = h.repeat(k);
            if (bytes(s) <= 110) cands.push({ s, k });
        }
        // mixed: n heavy + small filler
        for (let k = 1; k <= 4; k++) {
            for (const l of light.slice(0, 6)) {
                const s = h.repeat(k) + l;
                if (bytes(s) <= 110) cands.push({ s, k: k + 1 });
            }
        }
    }
    const uniq = [...new Map(cands.map(c => [c.s, c])).values()];
    console.log(`ladder: ${uniq.length} legal names`);

    const A = await deployRegistrar(SHIPPED());
    const B = await deployRegistrar(PREPATCH());
    const crossed: any[] = [];
    let overBefore = 0, overAfter = 0, n = 0, maxDelta = 0;
    for (const c of uniq) {
        const b = await callCheckName(B, c.s, c.k);
        if (b.exit !== 0) continue;
        const a = await callCheckName(A, c.s, c.k);
        if (a.exit !== 0) { console.log('UNEXPECTED refusal after patch', hex(c.s), a.exit); continue; }
        n++;
        const gb = Number(b.gas), ga = Number(a.gas);
        maxDelta = Math.max(maxDelta, ga - gb);
        if (gb > CEIL) overBefore++;
        if (ga > CEIL) overAfter++;
        if (gb <= CEIL && ga > CEIL) {
            crossed.push({ hex: hex(c.s), bytes: bytes(c.s), units: c.k, pre: gb, post: ga, delta: ga - gb });
        }
    }
    console.log(`\nlegal names measured: ${n}`);
    console.log(`  over the 300k liteserver ceiling BEFORE R30-1: ${overBefore}`);
    console.log(`  over it AFTER  R30-1: ${overAfter}`);
    console.log(`  NEWLY unqueryable because of R30-1: ${crossed.length}`);
    console.log(`  largest single-name gas increase: +${maxDelta}`);
    for (const c of crossed.slice(0, 25)) {
        console.log(`    ${c.bytes} B / ${c.units} units  pre=${c.pre} post=${c.post} (+${c.delta})  [${c.hex.slice(0, 90)}]`);
    }
    writeFileSync('audit/round31/adversarial-registrar/_out_S6b.json',
        JSON.stringify({ measured: n, overBefore, overAfter, crossed, maxDelta }, null, 2));
}
main();
