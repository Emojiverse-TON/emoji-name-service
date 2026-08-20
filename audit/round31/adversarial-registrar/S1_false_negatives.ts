// R31 S1 — DID R30-1 BREAK A LEGITIMATE NAME?
//
// The acceptance criterion every prior narrowing in this file was held to
// (R14B1-6, R17-29, R26-1b) is "breaks 0 of the 2,055 frozen units". That
// criterion is NOT sufficient here, for two reasons this sweep closes:
//
//   1. The normalizer's accept-set is not the raw table — it is
//      `restorePresentation(strip(entry))` of each table entry (normalization.ts
//      frozenUnits()). 557 of 2,055 raw entries change under that map. R30's
//      over-fix control read the RAW strings, so it measured a set the signer
//      does not use.
//   2. A NAME is 1..7 units concatenated, and R30-1 is an ADJACENCY rule, so the
//      unit boundaries are new adjacencies the single-unit sweep never sees.
//
// Everything here runs against the compiled bytecode: SHIPPED (8A7A73C0…, with
// R30-1) and PREPATCH (R30-1 reverted, same file otherwise).
import { writeFileSync } from 'fs';
import {
    deployRegistrar, SHIPPED, PREPATCH, callCheckName, frozenUnitsCp, hex,
} from './_h';
import { normalizeEmojiName } from '../../../wrappers/normalization';

const ZWJ = 0x200D;
const isCont = (n: number) => n === 0x200D || n === 0xFE0F || n === 0x20E3
    || (n >= 0xE0020 && n <= 0xE007F) || (n >= 0x1F3FB && n <= 0x1F3FF);

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

async function main() {
    const raw = frozenUnitsCp();
    const rawStr = raw.map(u => u.map(c => String.fromCodePoint(c)).join(''));

    // --- the accept-set the SIGNER actually uses: canonicalised table entries ---
    const canon = rawStr.map(s => {
        const n = normalizeEmojiName(s);
        return n.ok ? n.canonical : null;
    });
    const canonOk = canon.filter((x): x is string => x !== null);
    console.log(`frozen table entries: ${rawStr.length}`);
    console.log(`  of which normalizeEmojiName accepts standalone: ${canonOk.length}`);
    const changed = rawStr.filter((s, i) => canon[i] !== null && canon[i] !== s).length;
    console.log(`  entries whose canonical form differs from the table spelling: ${changed}`);

    // --- §A ANALYTIC: does any accept-set member contain ZWJ -> continuer? ---
    const cpsOf = (s: string) => [...s].map(c => c.codePointAt(0)!);
    const scan = (label: string, set: string[]) => {
        let withZwj = 0; const broken: string[] = []; const endsZwj: string[] = [];
        for (const s of set) {
            const p = cpsOf(s);
            let has = false;
            for (let i = 0; i < p.length; i++) {
                if (p[i] !== ZWJ) continue;
                has = true;
                if (i + 1 >= p.length) endsZwj.push(hex(s));
                else if (isCont(p[i + 1])) broken.push(`${hex(s)} (ZWJ -> ${p[i + 1].toString(16)})`);
            }
            if (has) withZwj++;
        }
        console.log(`  [${label}] n=${set.length} containing ZWJ=${withZwj} ` +
                    `ZWJ->continuer=${broken.length} ends-on-ZWJ=${endsZwj.length}`);
        for (const b of broken.slice(0, 10)) console.log('      BROKEN ' + b);
        return { withZwj, broken, endsZwj };
    };
    console.log('\n§A analytic scan of both spellings of the namespace:');
    const aRaw = scan('raw table', rawStr);
    const aCanon = scan('canonicalised accept-set', canonOk);

    // --- §B every accept-set member through the COMPILED checkName, both builds ---
    const A = await deployRegistrar(SHIPPED());
    const B = await deployRegistrar(PREPATCH());
    console.log('\n§B single-unit sweep through the compiled checkName (both builds)…');
    const singleDiffs: any[] = [];
    let t0 = Date.now();
    for (let i = 0; i < canonOk.length; i++) {
        const s = canonOk[i];
        if (bytes(s) > 110) continue;
        const a = await callCheckName(A, s, 1);
        if (a.exit === 0) continue;                    // fine on the shipped build
        const b = await callCheckName(B, s, 1);
        singleDiffs.push({ s, hex: hex(s), shipped: a.exit, prepatch: b.exit });
        if (i % 200 === 0) process.stdout.write('.');
    }
    console.log(`\n  swept ${canonOk.length} canonical units in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    console.log(`  units the SHIPPED build refuses: ${singleDiffs.length}`);
    for (const d of singleDiffs.slice(0, 40)) {
        console.log(`    ${d.hex}  shipped=${d.shipped} prepatch=${d.prepatch}` +
                    (d.shipped !== d.prepatch ? '   <-- REGRESSION CAUSED BY R30-1' : '   (pre-existing)'));
    }

    // --- §C MULTI-UNIT: unit boundaries are new adjacencies ---
    // Every ZWJ-bearing unit paired with a stratified partner set, both orders,
    // plus 3..7-unit names built out of ZWJ units.
    const zwjUnits = canonOk.filter(s => cpsOf(s).includes(ZWJ));
    console.log(`\n§C multi-unit sweep. canonical units containing ZWJ: ${zwjUnits.length}`);
    const stratified: string[] = [];
    const want = [
        (s: string) => cpsOf(s).includes(0x20E3),                    // keycaps
        (s: string) => cpsOf(s).some(c => c >= 0x1F1E6 && c <= 0x1F1FF), // flags
        (s: string) => cpsOf(s).some(c => c >= 0xE0020 && c <= 0xE007F), // tag flags
        (s: string) => cpsOf(s).includes(0xFE0F),                    // VS-16 bearing
        (s: string) => cpsOf(s).includes(ZWJ),                       // ZWJ
        (s: string) => cpsOf(s).length === 1,                        // bare
    ];
    for (const pred of want) {
        const pool = canonOk.filter(pred);
        for (let k = 0; k < Math.min(8, pool.length); k++) {
            stratified.push(pool[Math.floor(k * pool.length / Math.min(8, pool.length))]);
        }
    }
    const partners = [...new Set(stratified)];
    console.log(`  stratified partners: ${partners.length}`);

    const pairs: [string, number][] = [];
    for (const z of zwjUnits) for (const p of partners) {
        const ab = z + p, ba = p + z;
        if (bytes(ab) <= 110) pairs.push([ab, 2]);
        if (bytes(ba) <= 110) pairs.push([ba, 2]);
    }
    // 3..7-unit names out of ZWJ units and partners
    const rnd = (() => { let x = 123456789; return () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff; })();
    const pool = [...zwjUnits, ...partners];
    for (let k = 0; k < 4000; k++) {
        const n = 3 + Math.floor(rnd() * 5);
        let s = '';
        for (let j = 0; j < n; j++) s += pool[Math.floor(rnd() * pool.length)];
        if (bytes(s) <= 110) pairs.push([s, n]);
    }
    console.log(`  multi-unit candidates: ${pairs.length}`);

    const multiFails: any[] = [];
    t0 = Date.now();
    for (let i = 0; i < pairs.length; i++) {
        const [s, n] = pairs[i];
        const a = await callCheckName(A, s, n);
        if (a.exit === 0) continue;
        const b = await callCheckName(B, s, n);
        const off = normalizeEmojiName(s);
        multiFails.push({ hex: hex(s), units: n, shipped: a.exit, prepatch: b.exit,
                          norm: off.ok ? `ok/${off.emojiCount}` : off.reason });
        if (multiFails.length > 400) break;
    }
    console.log(`  swept ${pairs.length} multi-unit names in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    const regressions = multiFails.filter(d => d.shipped !== d.prepatch);
    console.log(`  refused by shipped: ${multiFails.length}   of which R30-1 REGRESSIONS: ${regressions.length}`);
    for (const d of multiFails.slice(0, 25)) {
        console.log(`    ${d.hex}  n=${d.units} shipped=${d.shipped} prepatch=${d.prepatch} norm=${d.norm}` +
                    (d.shipped !== d.prepatch ? '  <-- REGRESSION' : ''));
    }

    writeFileSync('audit/round31/adversarial-registrar/_out_S1.json', JSON.stringify({
        counts: { rawTable: rawStr.length, canonAccepted: canonOk.length, canonChanged: changed,
                  zwjUnits: zwjUnits.length, partners: partners.length, multiCandidates: pairs.length },
        analytic: { raw: { withZwj: aRaw.withZwj, broken: aRaw.broken, endsZwj: aRaw.endsZwj },
                    canon: { withZwj: aCanon.withZwj, broken: aCanon.broken, endsZwj: aCanon.endsZwj } },
        singleRefusals: singleDiffs.map(d => ({ hex: d.hex, shipped: d.shipped, prepatch: d.prepatch })),
        multiRefusals: multiFails,
    }, null, 2));
    console.log('\nwrote _out_S1.json');
}
main();
