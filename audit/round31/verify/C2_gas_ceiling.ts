/**
 * R31 VERIFY / C2 — GAS, AND THE 300,000-GAS LITESERVER CEILING.
 *
 * `checkName` is the oracle integrators are told to call instead of
 * reimplementing the policy. A liteserver refuses a get method above
 * `client_method_gas_limit = 300,000`, so a name whose walk costs more is simply
 * unanswerable through the public API — the oracle stops existing for it.
 *
 * Four compiled builds, one ladder of LEGAL names:
 *   base   pre-R31, no ZWJ-continuer rule           <- "before the round started"
 *   eager  the wide rule as it stood in contracts/  <- what the correction replaced
 *   short  the wide rule with `prevWasZwj &&` first <- the form the rationale quotes
 *   narrow the correction (shipped)
 */
import { writeFileSync } from 'fs';
import { reg, callCheckName, hashOf, cps, Build, Reg } from './_v';
import { frozenUnits } from '../adversarial-registrar/_h';
import { normalizeEmojiName } from '../../../wrappers/normalization';

const CEIL = 300_000;
const B = (s: string) => Buffer.byteLength(s, 'utf8');
const CP = (s: string) => [...s].length;
const BUILDS: Build[] = ['base', 'eager', 'short', 'narrow'];

function ladder(): { s: string; k: number }[] {
    const units = frozenUnits().map(s => { const n = normalizeEmojiName(s); return n.ok ? n.canonical : s; });
    const heavy = units.filter(u => [...u].some(c => c.codePointAt(0) === 0x200d))
                       .sort((a, b) => B(b) - B(a));
    const light = units.filter(u => B(u) <= 8);
    const cands: { s: string; k: number }[] = [];
    for (const h of heavy.slice(0, 60)) {
        for (let k = 1; k <= 7; k++) { const s = h.repeat(k); if (B(s) <= 110) cands.push({ s, k }); }
        for (let k = 1; k <= 4; k++)
            for (const l of light.slice(0, 6)) { const s = h.repeat(k) + l; if (B(s) <= 110) cands.push({ s, k: k + 1 }); }
    }
    return [...new Map(cands.map(c => [c.s, c])).values()];
}

async function main() {
    for (const b of BUILDS) console.log(`build ${b.padEnd(7)} ${hashOf(b)}`);
    const rigs: Record<string, Reg> = {} as any;
    for (const b of BUILDS) rigs[b] = await reg(b);

    const cands = ladder();
    console.log(`\nladder: ${cands.length} candidate legal names (<=110 B, ZWJ-heavy)`);

    interface Row { s: string; k: number; bytes: number; cp: number; gas: Record<string, number> }
    const rows: Row[] = [];
    for (const c of cands) {
        const g: Record<string, number> = {};
        let legal = true;
        for (const b of BUILDS) {
            const r = await callCheckName(rigs[b], c.s, c.k);
            if (r.exit !== 0) { legal = false; break; }
            g[b] = Number(r.gas);
        }
        if (legal) rows.push({ s: c.s, k: c.k, bytes: B(c.s), cp: CP(c.s), gas: g });
    }
    console.log(`legal on ALL FOUR builds: ${rows.length}`);

    console.log('\n--- the 300,000-gas liteserver ceiling ---');
    const over: Record<string, number> = {};
    for (const b of BUILDS) over[b] = rows.filter(r => r.gas[b] > CEIL).length;
    for (const b of BUILDS)
        console.log(`  over ${CEIL} on ${b.padEnd(7)}: ${String(over[b]).padStart(4)} / ${rows.length}`);

    const cross = (from: Build, to: Build) =>
        rows.filter(r => r.gas[from] <= CEIL && r.gas[to] > CEIL);
    const uncross = (from: Build, to: Build) =>
        rows.filter(r => r.gas[from] > CEIL && r.gas[to] <= CEIL);
    console.log('\n--- crossings (a name that was answerable and stops being, or vice versa) ---');
    for (const [f, t] of [['base', 'eager'], ['base', 'short'], ['base', 'narrow'],
                          ['eager', 'narrow'], ['short', 'narrow']] as [Build, Build][]) {
        console.log(`  ${f} -> ${t}:  newly OVER ${String(cross(f, t).length).padStart(3)}`
                  + `   newly UNDER ${String(uncross(f, t).length).padStart(3)}`);
    }

    console.log('\n--- per-name gas delta (max over the ladder) ---');
    for (const [f, t] of [['base', 'eager'], ['base', 'short'], ['base', 'narrow'],
                          ['eager', 'narrow']] as [Build, Build][]) {
        const d = rows.map(r => r.gas[t] - r.gas[f]);
        const mx = Math.max(...d), mn = Math.min(...d);
        const avg = d.reduce((a, b) => a + b, 0) / d.length;
        console.log(`  ${f} -> ${t}:  min ${String(mn).padStart(7)}  avg ${avg.toFixed(0).padStart(7)}  max ${String(mx).padStart(7)}`);
    }

    console.log('\n--- gas PER CODEPOINT (the marginal cost the rationale prices) ---');
    for (const [f, t] of [['base', 'eager'], ['base', 'short'], ['base', 'narrow'],
                          ['eager', 'narrow']] as [Build, Build][]) {
        const per = rows.map(r => (r.gas[t] - r.gas[f]) / r.cp);
        const avg = per.reduce((a, b) => a + b, 0) / per.length;
        console.log(`  ${f} -> ${t}:  ${avg.toFixed(1)} gas/codepoint  (min ${Math.min(...per).toFixed(1)}, max ${Math.max(...per).toFixed(1)})`);
    }

    console.log('\n--- the LONGEST legal names, all four builds ---');
    const longest = [...rows].sort((a, b) => b.bytes - a.bytes || b.cp - a.cp).slice(0, 12);
    console.log('  bytes  cps units | ' + BUILDS.map(b => b.padStart(8)).join(' ') + '  | narrow vs eager');
    for (const r of longest)
        console.log(`  ${String(r.bytes).padStart(5)} ${String(r.cp).padStart(4)} ${String(r.k).padStart(5)} | `
            + BUILDS.map(b => String(r.gas[b]).padStart(8)).join(' ')
            + `  | ${r.gas.narrow - r.gas.eager}`);

    console.log('\n--- the 26 names the WIDE form pushed over the ceiling: where are they now? ---');
    const c26 = cross('base', 'eager');
    console.log(`  base->eager crossings: ${c26.length}`);
    console.log(`    of those, still over on NARROW: ${c26.filter(r => r.gas.narrow > CEIL).length}`);
    for (const r of c26.slice(0, 30))
        console.log(`    ${String(r.bytes).padStart(3)}B ${String(r.cp).padStart(3)}cp  base=${r.gas.base} `
            + `eager=${r.gas.eager} short=${r.gas.short} narrow=${r.gas.narrow}`
            + `  [${cps(r.s).slice(0, 60)}]`);

    writeFileSync('audit/round31/verify/_out_C2_gas.json', JSON.stringify({
        builds: Object.fromEntries(BUILDS.map(b => [b, hashOf(b)])),
        measured: rows.length, ceiling: CEIL, over,
        crossings: Object.fromEntries((['base>eager', 'base>short', 'base>narrow', 'eager>narrow', 'short>narrow'])
            .map(k => { const [f, t] = k.split('>') as [Build, Build];
                        return [k, { over: cross(f, t).length, under: uncross(f, t).length }]; })),
        longest: longest.map(r => ({ bytes: r.bytes, cp: r.cp, units: r.k, gas: r.gas, hex: cps(r.s) })),
        base_eager_crossings: c26.map(r => ({ bytes: r.bytes, cp: r.cp, gas: r.gas, hex: cps(r.s) })),
    }, null, 2));
}
main();
