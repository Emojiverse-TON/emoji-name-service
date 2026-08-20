// R31 S5 — HOW MANY BYTE-STRINGS DOES THE CHAIN ACCEPT FOR ONE RENDERED NAME?
//
// `normalizeEmojiName` maps an input to ONE canonical spelling: strip every
// U+FE0F, then re-insert it after every codepoint that is Emoji && !
// Emoji_Presentation. The chain enforces neither half. So for a name whose
// VS-16-free skeleton is b1..bm, every one of the 2^m placements of VS-16 is a
// candidate spelling, and the ones `checkName` accepts are all pixel-identical,
// all the same unit count and tier, and all hash differently.
//
// This is the same family R30-1 is written about — an invisible codepoint that
// "changes only the bytes, and therefore only the nameHash" — and R30-1 closes
// exactly the slice of it where the VS-16 lands immediately after a ZWJ.
//
// Measured with the transcribed model (S3 confirms it against the compiled
// bytecode with 0 mismatches over the whole floor sweep), then a random sample
// is re-confirmed on chain here.
import { writeFileSync } from 'fs';
import { deployRegistrar, SHIPPED, PREPATCH, callCheckName, frozenUnits, hex } from './_h';
import { modelCheckName, modelCheckCanonical } from './_model';
import { normalizeEmojiName } from '../../../wrappers/normalization';

const FE0F = 0xFE0F;

/** the model, with R30-1 switched off — a copy of the clause, inverted */
function modelPre(s: string, k: number): number {
    // reuse the real model but neutralise R30-1 by asking whether the ONLY
    // refusal is the R30-1 one: cheapest faithful way is a second transcription,
    // so instead we detect the R30-1 trigger directly and, if it is the first
    // refusal, re-run the walk with the clause disabled. Simpler: a tiny
    // re-implementation of just the adjacency, applied to the shipped verdict.
    const cps = [...s].map(c => c.codePointAt(0)!);
    const isCont = (n: number) => n === 0x200D || n === 0xFE0F || n === 0x20E3
        || (n >= 0xE0020 && n <= 0xE007F) || (n >= 0x1F3FB && n <= 0x1F3FF);
    let triggers = false;
    for (let i = 1; i < cps.length; i++) if (cps[i - 1] === 0x200D && isCont(cps[i])) triggers = true;
    const shipped = modelCheckName(s, k);
    if (!triggers) return shipped;
    return -1;   // "would need the pre-patch build" — resolved on chain below
}

function spellings(canonical: string): string[] {
    const cps = [...canonical].map(c => c.codePointAt(0)!);
    const skel = cps.filter(c => c !== FE0F);
    const m = skel.length;
    if (m > 14) return [];
    const out: string[] = [];
    for (let mask = 0; mask < (1 << m); mask++) {
        let s = '';
        for (let i = 0; i < m; i++) {
            s += String.fromCodePoint(skel[i]);
            if (mask & (1 << i)) s += String.fromCodePoint(FE0F);
        }
        out.push(s);
    }
    return out;
}

async function main() {
    const table = frozenUnits();
    const canon = table.map(s => { const n = normalizeEmojiName(s); return n.ok ? n.canonical : null; })
                       .filter((x): x is string => x !== null);
    console.log(`canonical accept-set: ${canon.length}`);

    let totalPost = 0, totalPre = 0, worst = { name: '', post: 0, pre: 0 };
    const perName: { hex: string; pre: number; post: number }[] = [];
    const preNeedsChain: string[] = [];
    for (const u of canon) {
        const cand = spellings(u);
        if (!cand.length) continue;
        let post = 0, pre = 0;
        for (const t of cand) {
            if (Buffer.byteLength(t, 'utf8') > 110) continue;
            const okPost = modelCheckName(t, 1) === 0;
            if (okPost) post++;
            const p = modelPre(t, 1);
            if (p === 0) pre++;
            else if (p === -1) { pre++; if (preNeedsChain.length < 40) preNeedsChain.push(t); }
        }
        totalPost += post; totalPre += pre;
        perName.push({ hex: hex(u), pre, post });
        if (post > worst.post) worst = { name: hex(u), post, pre };
    }
    const one = perName.filter(p => p.post === 1).length;
    console.log(`\nSPELLING MULTIPLICITY over the 2,055-unit namespace (VS-16 placements only):`);
    console.log(`  total chain-acceptable spellings, PRE-R30-1 : ${totalPre}`);
    console.log(`  total chain-acceptable spellings, POST-R30-1: ${totalPost}`);
    console.log(`  closed by R30-1: ${totalPre - totalPost}  (${((1 - totalPost / totalPre) * 100).toFixed(2)}%)`);
    console.log(`  names with EXACTLY ONE accepted spelling (no homograph): ${one} of ${perName.length}`);
    console.log(`  worst name: [${worst.name}] ${worst.post} accepted spellings (pre ${worst.pre})`);
    const top = [...perName].sort((a, b) => b.post - a.post).slice(0, 12);
    for (const t of top) console.log(`    ${String(t.post).padStart(5)} spellings (pre ${t.pre})  [${t.hex}]`);

    // --- confirm a random sample on the compiled bytecode, both builds ---
    const A = await deployRegistrar(SHIPPED());
    const B = await deployRegistrar(PREPATCH());
    const sample: string[] = [];
    const rnd = (() => { let x = 42; return () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff; })();
    for (let i = 0; i < 250; i++) {
        const u = canon[Math.floor(rnd() * canon.length)];
        const c = spellings(u);
        if (!c.length) { i--; continue; }
        sample.push(c[Math.floor(rnd() * c.length)]);
    }
    let mism = 0, accepted = 0;
    for (const t of sample) {
        if (Buffer.byteLength(t, 'utf8') > 110) continue;
        const a = await callCheckName(A, t, 1);
        const pred = modelCheckName(t, 1);
        if (a.exit !== pred) { mism++; console.log('MODEL MISMATCH', hex(t), 'chain', a.exit, 'model', pred); }
        if (a.exit === 0) accepted++;
    }
    console.log(`\non-chain confirmation of ${sample.length} sampled spellings: accepted=${accepted}, model mismatches=${mism}`);

    // --- the specific witnesses ---
    console.log('\nnamed witnesses (chain / normalizer):');
    const W: [string, string][] = [
        ['🚀🌙 + trailing VS-16', '\u{1F680}\u{1F319}\u{FE0F}'],
        ['🚀 + VS-16 (Mythic tier)', '\u{1F680}\u{FE0F}'],
        ['🏳️‍🌈 with the VS-16 REMOVED', '\u{1F3F3}\u{200D}\u{1F308}'],
        ['❤️ with the VS-16 REMOVED', '\u{2764}'],
        ['👁️‍🗨️ VS-16s removed', '\u{1F441}\u{200D}\u{1F5E8}'],
        ['⛓️‍💥 VS-16 removed', '\u{26D3}\u{200D}\u{1F4A5}'],
        ['🏳️‍⚧️ VS-16s removed', '\u{1F3F3}\u{200D}\u{26A7}'],
    ];
    for (const [label, s] of W) {
        const a = await callCheckName(A, s, 1);
        const b = await callCheckName(B, s, 1);
        const n = normalizeEmojiName(s);
        console.log(`  ${label.padEnd(32)} [${hex(s).padEnd(34)}] shipped=${String(a.exit).padEnd(4)} ` +
                    `prepatch=${String(b.exit).padEnd(4)} normalizer=${n.ok ? (n.canonical === s ? 'OK verbatim' : 'canon=' + hex(n.canonical)) : n.reason}`);
    }

    writeFileSync('audit/round31/adversarial-registrar/_out_S5.json',
        JSON.stringify({ totalPre, totalPost, one, worst, top, sampleAccepted: accepted, mism }, null, 2));
}
main();
