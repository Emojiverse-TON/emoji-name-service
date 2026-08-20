// R31 S6 — GAS. What R30-1 costs, per byte and per codepoint, against the
// 300,000-gas liteserver ceiling (validator/impl/liteserver.hpp
// client_method_gas_limit) that round 30 already found long ZWJ names blowing.
//
// Four builds: PRE (R30-1 reverted), SHIPPED (the patch as written), SHORTCIRCUIT
// (identical semantics, the five comparisons folded into the `prevWasZwj &&`
// so they short-circuit), NESTED (same, as a nested `if`).
import { readFileSync } from 'fs';
import { Cell } from '@ton/core';
import { deployRegistrar, SHIPPED, PREPATCH, callCheckName, callUnits } from './_h';

const B = (p: string) => Cell.fromBase64(readFileSync(p, 'utf-8'));
const SC = () => B('audit/round31/adversarial-registrar/_prepatch/registrar_shortcircuit.boc.b64');
const NE = () => B('audit/round31/adversarial-registrar/_prepatch/registrar_nested.boc.b64');

const LITESERVER_CEILING = 300_000;
const rep = (s: string, n: number) => s.repeat(n);

const KISS = '\u{1F469}\u{200D}\u{2764}\u{FE0F}\u{200D}\u{1F48B}\u{200D}\u{1F468}';  // 👩‍❤️‍💋‍👨 27 B
const FAMILY = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}';        // 25 B
const GBENG = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';      // 28 B
const HEART = '\u{2764}\u{FE0F}';

const CASES: [string, string, number][] = [
    ['🚀 (1 unit, 4 B)', '\u{1F680}', 1],
    ['🚀🌙 (2 units, 8 B)', '\u{1F680}\u{1F319}', 2],
    ['❤️ (1 unit, 6 B)', HEART, 1],
    ['7 × 🚀 (7 units, 28 B)', rep('\u{1F680}', 7), 7],
    ['👩‍❤️‍💋‍👨 (1 unit, 27 B)', KISS, 1],
    ['2 × 👩‍❤️‍💋‍👨 (2 units, 54 B)', rep(KISS, 2), 2],
    ['3 × 👩‍❤️‍💋‍👨 (3 units, 81 B)', rep(KISS, 3), 3],
    ['4 × 👩‍❤️‍💋‍👨 (4 units, 108 B) — R30 witness', rep(KISS, 4), 4],
    ['4 × 👨‍👩‍👧‍👦 (4 units, 100 B)', rep(FAMILY, 4), 4],
    ['3 × 🏴gbeng + ❤️ (4 units, 90 B)', rep(GBENG, 3) + HEART, 4],
    ['(1️⃣)×7 + filler (110 B)', (() => {
        let s = rep('\u{0031}\u{FE0F}\u{20E3}', 7);            // 7 units, 49 B
        return s;                                              // 7 units is the cap
    })(), 7],
    ['LONGEST 110 B / 7 units', (() => {
        // pack to 110 bytes with 7 units: 6 kisses would be 162 B, so use
        // 4 kisses (108 B) — the byte-heaviest 4-unit name — as the ceiling probe.
        return rep(KISS, 4);
    })(), 4],
];

async function main() {
    const builds: [string, () => Cell][] = [
        ['PRE (R30-1 reverted)', PREPATCH],
        ['SHIPPED (as written)', SHIPPED],
        ['SHORTCIRCUIT', SC],
        ['NESTED', NE],
    ];
    const regs = [] as { label: string; r: Awaited<ReturnType<typeof deployRegistrar>> }[];
    for (const [label, code] of builds) regs.push({ label, r: await deployRegistrar(code()) });

    console.log('checkName gas, by build:\n');
    const head = 'name'.padEnd(44) + builds.map(b => b[0].padStart(22)).join('') + '   Δ(ship-pre)  Δ/byte';
    console.log(head);
    console.log('-'.repeat(head.length));
    const rows: any[] = [];
    for (const [label, s, k] of CASES) {
        const bytes = Buffer.byteLength(s, 'utf8');
        const gas: number[] = [];
        const exits: number[] = [];
        for (const { r } of regs) {
            const a = await callCheckName(r, s, k);
            gas.push(Number(a.gas)); exits.push(a.exit);
        }
        const d = gas[1] - gas[0];
        console.log(label.padEnd(44) + gas.map(g => String(g).padStart(22)).join('') +
                    String(d).padStart(13) + (d / bytes).toFixed(2).padStart(8) +
                    (exits.some(e => e !== exits[0]) ? '   EXITS DIFFER ' + exits.join('/') : '') +
                    (gas[1] > LITESERVER_CEILING ? '   >300k LITESERVER CEILING' : ''));
        rows.push({ label, bytes, units: k, gas, exits, delta: d });
    }

    console.log('\nemojiUnitsOf gas (unpatched loop, for reference):');
    for (const [label, s] of CASES) {
        const a = await callUnits(regs[1].r, s);
        console.log('  ' + label.padEnd(44) + String(Number(a.gas)).padStart(10) + '  units=' + a.value);
    }

    // per-codepoint cost of the added clause, isolated
    console.log('\nisolating the per-codepoint cost: n × 🚀 at n = 1..7');
    for (let n = 1; n <= 7; n++) {
        const s = rep('\u{1F680}', n);
        const g: number[] = [];
        for (const { r } of regs) g.push(Number((await callCheckName(r, s, n)).gas));
        console.log(`  n=${n} (${n} cps, ${4 * n} B)  pre=${g[0]} ship=${g[1]} sc=${g[2]} nest=${g[3]}  ` +
                    `Δship=${g[1] - g[0]}  Δsc=${g[2] - g[0]}  Δnest=${g[3] - g[0]}`);
    }
    console.log('\nliteserver client_method_gas_limit = 300000');
}
main();
