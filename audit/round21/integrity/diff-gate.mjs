// R21-I9 — attribution for verify-gate.sh, same rules as diff-results.mjs but
// reading from $OUT_DIR and without the sharded-'plain' special case (the gate
// harness runs one file per report, so a report is never split).
//
//   newly-red   green on pristine, red on the mutant   <- the pin doing its job
//   newly-green red on pristine, green on the mutant   <- suspicious
//   not run     present in the baseline, absent from the mutant run <- a break,
//               not a pin (a mutant that fails to COLLECT would otherwise read
//               as a catch)
import { readFileSync, existsSync } from 'fs';

const OUT = process.env.OUT_DIR || '/tmp/r21ci/gate';
const id = process.argv[2];
const tags = process.argv.slice(3);

function load(label, tag) {
    const p = `${OUT}/${label}.${tag}.json`;
    if (!existsSync(p)) return null;
    let j; try { j = JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
    const m = new Map();
    for (const s of j.testResults ?? [])
        for (const a of s.assertionResults ?? [])
            if (a.status !== 'pending')
                m.set(`${s.name.replace(/^.*\/(tests|audit)\//, '$1/')} :: ${a.fullName}`, a.status);
    return { map: m, raw: { t: j.numTotalTests ?? 0, p: j.numPassedTests ?? 0 } };
}

let anyRed = 0, anyGreen = 0;
for (const tag of tags) {
    const base = load('baseline', tag);
    const mut = load(id, tag);
    if (!base) { console.log(`[${tag}] NO BASELINE — cannot attribute`); continue; }
    if (!mut) { console.log(`[${tag}] NO MUTANT RESULT (file did not run / crashed)`); continue; }
    const red = [], green = [];
    for (const [k, v] of base.map) {
        const w = mut.map.get(k);
        if (w === undefined) continue;
        if (v === 'passed' && w === 'failed') red.push(k);
        if (v === 'failed' && w === 'passed') green.push(k);
    }
    const missing = [...base.map.keys()].filter((k) => !mut.map.has(k));
    anyRed += red.length; anyGreen += green.length;
    console.log(`[${tag}] baseline ${base.raw.p}/${base.raw.t} passed  `
        + `mutant ${mut.raw.p}/${mut.raw.t} passed  -> ${red.length} NEWLY RED, `
        + `${green.length} newly green, ${missing.length} not run on mutant`);
    for (const k of red.slice(0, 8)) console.log(`    RED  ${k}`);
    if (red.length > 8) console.log(`    ... +${red.length - 8} more`);
    for (const k of green.slice(0, 4)) console.log(`    GRN  ${k}`);
    for (const k of missing.slice(0, 4)) console.log(`    GONE ${k}`);
}
console.log(`TOTAL newly-red ${anyRed}   newly-green ${anyGreen}`);
console.log(anyRed > 0 ? 'VERDICT: CAUGHT' : 'VERDICT: **NOTHING WENT RED**');
