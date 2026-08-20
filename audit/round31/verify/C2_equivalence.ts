/**
 * R31 VERIFY / C2 — IS THE NARROWED ZWJ-CONTINUER RULE REALLY VERDICT-IDENTICAL
 * TO THE WIDE ONE?
 *
 * The claim under review:
 *     narrow:  prevWasZwj && (isZwj || cp == FE0F || cp == 20E3)
 *     wide:    narrow || tag-range (E0020..E007F) || skin-tone-range (1F3FB..1F3FF)
 * and the rationale that both dropped clauses are DEAD:
 *   - a skin tone anywhere is already 440 from the byte scan, which runs earlier
 *     in the SAME loop iteration;
 *   - a tag character already needs `tagOpen`, and `tagOpen` is assigned
 *     `cp == 0x1F3F4` on every non-tag codepoint, so a ZWJ always clears it —
 *     hence R26-1b answers the same 462.
 *
 * Nothing here takes that on trust. Four compiled registrars are driven:
 *   base (no rule), eager-wide, short-circuit-wide, narrow (the shipped build).
 *
 * Three corpora:
 *   A  THE DIFFERENTIAL CLASS, EXHAUSTIVELY. Every one of the 101 codepoints in
 *      the two dropped ranges, after every reachable machine state that has
 *      prevWasZwj = true, with three suffixes and three emojiCounts. This is the
 *      complete set of inputs on which the two rules CAN disagree.
 *   B  EXHAUSTIVE LENGTH 1..3 over a 26-symbol alphabet that hits every branch
 *      class in the walk (ZWJ, VS-16, keycap mark, both skin-tone ends, in-floor
 *      and out-of-floor tag characters, the terminator, the tag base, RI pairs,
 *      ASCII keycap bases, 2/3/4-byte emoji, range edges, a non-floor letter).
 *   C  THE 2,055 FROZEN UNITS, individually and as pairs/triples, canonicalised
 *      exactly as the normalizer would.
 */
import { writeFileSync } from 'fs';
import { reg, callCheckName, hashOf, cps, Build, Reg } from './_v';
import { frozenUnits } from '../adversarial-registrar/_h';
import { normalizeEmojiName } from '../../../wrappers/normalization';

const BUILDS: Build[] = ['base', 'eager', 'short', 'narrow'];

// ---------------------------------------------------------------- corpus A ---
const ZWJ = 0x200d;
const DROPPED: number[] = [];
for (let c = 0xe0020; c <= 0xe007f; c++) DROPPED.push(c);   // 96 tag characters
for (let c = 0x1f3fb; c <= 0x1f3ff; c++) DROPPED.push(c);   //  5 skin tones

/** every machine state reachable at the moment prevWasZwj becomes true */
const ZWJ_PREFIXES: [string, number[]][] = [
    ['bare ZWJ (units 0)',            [ZWJ]],
    ['emoji + ZWJ',                   [0x1f680, ZWJ]],
    ['ascii base + ZWJ (keycapOwed)', [0x30, ZWJ]],
    ['keycap + ZWJ',                  [0x30, 0xfe0f, 0x20e3, ZWJ]],
    ['one RI + ZWJ (riOpen)',         [0x1f1fa, ZWJ]],
    ['RI pair + ZWJ',                 [0x1f1fa, 0x1f1f8, ZWJ]],
    ['tag BASE + ZWJ (tagOpen was)',  [0x1f3f4, ZWJ]],
    ['closed tag flag + ZWJ',         [0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f, ZWJ]],
    ['VS-16 + ZWJ (prevWasVs16)',     [0x2764, 0xfe0f, ZWJ]],
    ['two emoji + ZWJ',               [0x1f680, 0x1f319, ZWJ]],
    ['ZWJ ZWJ (already 462)',         [0x1f680, ZWJ, ZWJ]],
    ['deep ZWJ chain',                [0x1f468, ZWJ, 0x1f469, ZWJ]],
];
const SUFFIXES: [string, number[]][] = [
    ['', []], ['+emoji', [0x1f680]], ['+ZWJ emoji', [ZWJ, 0x1f680]],
];

function corpusA(): string[] {
    const out: string[] = [];
    for (const [, p] of ZWJ_PREFIXES)
        for (const c of DROPPED)
            for (const [, s] of SUFFIXES)
                out.push([...p, c, ...s].map(x => String.fromCodePoint(x)).join(''));
    return [...new Set(out)];
}

// ---------------------------------------------------------------- corpus B ---
const ALPHA: number[] = [
    0x200d,   // ZWJ
    0xfe0f,   // VS-16
    0x20e3,   // combining keycap
    0x1f3fb, 0x1f3ff,          // skin tones, both ends
    0xe0067, 0xe0062, 0xe0073, // tag letters that ARE in the floor
    0xe007f,                   // tag terminator (in floor)
    0xe0020, 0xe0041,          // tag characters NOT in the floor
    0x1f3f4,                   // the only tag base
    0x1f1fa, 0x1f1f8,          // regional indicators
    0x30, 0x23,                // ASCII keycap bases
    0x1f680, 0x1f319, 0x1f600, // ordinary 4-byte emoji
    0x2764, 0x2600,            // 3-byte
    0x00a9,                    // 2-byte
    0x1f004,                   // singleton floor entry
    0x1f550, 0x1faf8,          // floor range edges
    0x0041,                    // NOT in the floor
];

function corpusB(): string[] {
    const out: string[] = [];
    for (const a of ALPHA) {
        out.push(String.fromCodePoint(a));
        for (const b of ALPHA) {
            out.push(String.fromCodePoint(a, b));
            for (const c of ALPHA) out.push(String.fromCodePoint(a, b, c));
        }
    }
    return out;
}

// ---------------------------------------------------------------- corpus C ---
function corpusC(): string[] {
    const u = frozenUnits().map(s => { const n = normalizeEmojiName(s); return n.ok ? n.canonical : s; });
    const out: string[] = [...u];
    // pairs and triples: every unit paired with a rotating partner, so all 2,055
    // appear in both positions, plus the 248 ZWJ-bearing units against each other
    for (let i = 0; i < u.length; i++) {
        const p = u[i] + u[(i + 1) % u.length];
        if (Buffer.byteLength(p, 'utf8') <= 110) out.push(p);
        const t = u[i] + u[(i + 7) % u.length] + u[(i + 13) % u.length];
        if (Buffer.byteLength(t, 'utf8') <= 110) out.push(t);
    }
    const zwj = u.filter(s => [...s].some(c => c.codePointAt(0) === ZWJ));
    for (let i = 0; i < zwj.length; i++) {
        const p = zwj[i] + zwj[(i + 1) % zwj.length];
        if (Buffer.byteLength(p, 'utf8') <= 110) out.push(p);
    }
    return [...new Set(out)];
}

// ------------------------------------------------------------------ driver ---
interface Div { s: string; count: number; verdicts: Record<string, string> }

async function sweep(name: string, corpus: string[], counts: number[], rigs: Record<string, Reg>) {
    const t0 = Date.now();
    const divergent: Div[] = [];
    const histo: Record<string, number> = {};
    let n = 0;
    for (const s of corpus) {
        for (const k of counts) {
            const v: Record<string, string> = {};
            for (const b of BUILDS) {
                const r = await callCheckName(rigs[b], s, k);
                v[b] = `${r.exit}/${r.value ?? '-'}`;
            }
            n++;
            histo[v.narrow] = (histo[v.narrow] ?? 0) + 1;
            // the correction's claim is narrow == eager == short. `base` is the
            // pre-round control and is EXPECTED to differ (the rule is new).
            if (v.narrow !== v.eager || v.narrow !== v.short) divergent.push({ s, count: k, verdicts: v });
        }
    }
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`\n=== ${name}: ${corpus.length} strings x ${counts.length} counts = ${n} verdict triples `
              + `(${secs}s)`);
    console.log(`    narrow vs eager-wide vs short-circuit-wide DIVERGENCES: ${divergent.length}`);
    const top = Object.entries(histo).sort((a, b) => b[1] - a[1]).slice(0, 12);
    console.log('    verdict histogram (narrow):', top.map(([k, c]) => `${k}:${c}`).join('  '));
    for (const d of divergent.slice(0, 20))
        console.log(`      DIVERGE [${cps(d.s)}] count=${d.count} ${JSON.stringify(d.verdicts)}`);
    return { name, strings: corpus.length, verdicts: n, divergences: divergent.length,
             examples: divergent.slice(0, 40), histo: Object.fromEntries(top), secs };
}

/** how often does the pre-round build (no rule at all) disagree? = what the rule buys */
async function baseDelta(corpus: string[], rigs: Record<string, Reg>) {
    let differs = 0, acceptedBeforeRefusedNow = 0;
    const eg: string[] = [];
    for (const s of corpus) {
        const b = await callCheckName(rigs.base, s, 1);
        const a = await callCheckName(rigs.narrow, s, 1);
        if (b.exit !== a.exit) {
            differs++;
            if (b.exit === 0 && a.exit !== 0) { acceptedBeforeRefusedNow++; if (eg.length < 8) eg.push(`${cps(s)} ${b.exit}->${a.exit}`); }
        }
    }
    return { differs, acceptedBeforeRefusedNow, eg };
}

async function main() {
    for (const b of BUILDS) console.log(`build ${b.padEnd(7)} ${hashOf(b)}`);
    const rigs: Record<string, Reg> = {} as any;
    for (const b of BUILDS) rigs[b] = await reg(b);

    const A = corpusA(), B = corpusB(), C = corpusC();
    console.log(`\ncorpus A (differential class, exhaustive): ${A.length}`);
    console.log(`corpus B (exhaustive len 1..3 over ${ALPHA.length} symbols): ${B.length}`);
    console.log(`corpus C (frozen units + pairs + triples):  ${C.length}`);

    const rA = await sweep('A differential class', A, [1, 2, 3], rigs);
    const rB = await sweep('B exhaustive len 1..3', B, [1], rigs);
    const rC = await sweep('C frozen corpus', C, [1], rigs);

    // does the narrow rule break any frozen unit?
    const units = frozenUnits().map(s => { const n = normalizeEmojiName(s); return n.ok ? n.canonical : s; });
    let ok = 0; const broke: string[] = [];
    for (const u of units) {
        const r = await callCheckName(rigs.narrow, u, 1);
        if (r.exit === 0) ok++; else broke.push(`${cps(u)} -> ${r.exit}`);
    }
    console.log(`\n=== frozen table under the NARROW rule: ${ok}/${units.length} accepted at 1 unit`);
    if (broke.length) console.log('    BROKEN:', broke.slice(0, 20).join(' | '));

    const bd = await baseDelta([...A.slice(0, 400), ...B.filter((_, i) => i % 7 === 0), ...C.slice(0, 400)], rigs);
    console.log(`\n=== what the rule buys over the PRE-ROUND build (base):`);
    console.log(`    verdict changes: ${bd.differs}, accepted-before/refused-now: ${bd.acceptedBeforeRefusedNow}`);
    for (const e of bd.eg) console.log(`      ${e}`);

    writeFileSync('audit/round31/verify/_out_C2_equivalence.json',
        JSON.stringify({ builds: Object.fromEntries(BUILDS.map(b => [b, hashOf(b)])),
                         A: rA, B: rB, C: rC, frozenOk: ok, frozenTotal: units.length, broke, baseDelta: bd }, null, 2));
}
main();
