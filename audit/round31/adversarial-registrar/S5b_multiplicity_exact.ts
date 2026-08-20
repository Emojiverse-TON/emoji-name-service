// R31 S5b — the VS-16 spelling multiplicity, with an EXACT pre-patch model
// (S5's `pre` over-counted: it credited the pre-patch build with every string
// that merely TRIGGERS R30-1, without re-running the rest of the walk).
//
// Also measures the multiplicity of MULTI-UNIT names, where it multiplies.
import { writeFileSync } from 'fs';
import { deployRegistrar, SHIPPED, PREPATCH, callCheckName, frozenUnits, hex, isNamespaceCodepoint } from './_h';
import { normalizeEmojiName } from '../../../wrappers/normalization';

const FE0F = 0xFE0F;

/** checkCanonicalName, with R30-1 switchable. */
function walk(s: string, emojiCount: number, r30: boolean): number {
    const buf = Buffer.from(s, 'utf8');
    if (buf.length > 110) return 451;
    let b1 = 0, b2 = 0, b3 = 0, pending = 0, cp = 0, cpMin = 0, units = 0;
    let prevWasZwj = false, prevWasVs16 = false, riOpen = false, keycapOwed = false;
    let tagOpen = false, tagLen = 0, tagAcc = 0;
    for (const b of buf) {
        if (b1 === 0xF0 && b2 === 0x9F && b3 === 0x8F && b >= 0xBB && b <= 0xBF) return 440;
        if (b1 === 0xF0 && b2 === 0x9F) {
            if (b3 === 0x95 && b >= 0x91 && b <= 0xA7) return 450;
            if (b3 === 0x8C && b >= 0x96 && b <= 0x98) return 450;
            if (b3 === 0x97 && b === 0xB8) return 450;
            if (b3 === 0x98 && (b === 0x80 || b === 0x83 || b === 0x84 || b === 0x8C || b === 0x90
                || b === 0x91 || b === 0x97 || b === 0x99 || b === 0x9A || b === 0x9F
                || (b >= 0xA6 && b <= 0xA7) || b === 0xAB || b === 0xAF || b === 0xB2 || b === 0xB6)) return 450;
            if (b3 === 0x91 && b === 0xBF) return 450;
            if (b3 === 0x92 && b === 0x9E) return 450;
            if (b3 === 0x93 && (b === 0x82 || b === 0xA5)) return 450;
            if (b3 === 0x94 && b === 0x82) return 450;
            if (b3 === 0x96 && (b === 0x90 || b === 0x96)) return 450;
            if (b3 === 0xAB && (b === 0xA2 || b === 0xA4)) return 450;
            if (b3 === 0x99 && b === 0x81) return 450;
            if (b3 === 0xA9 && (b === 0xB5 || b === 0xB6)) return 450;
        }
        if (b2 === 0xE2 && ((b3 === 0x99 && b === 0xA5) || (b3 === 0x98 && b === 0xB9)
            || (b3 === 0x97 && b >= 0xBB && b <= 0xBE) || (b3 === 0x96 && (b === 0xAA || b === 0xAB)))) return 450;
        b1 = b2; b2 = b3; b3 = b;
        let complete = false;
        if (pending === 0) {
            if (b < 0x80) { cp = b; complete = true; cpMin = 0; }
            else if (b < 0xC0) return 457;
            else if (b < 0xE0) { pending = 1; cp = b & 0x1F; cpMin = 0x80; }
            else if (b < 0xF0) { pending = 2; cp = b & 0x0F; cpMin = 0x800; }
            else if (b < 0xF8) { pending = 3; cp = b & 0x07; cpMin = 0x10000; }
            else return 457;
        } else {
            if ((b & 0xC0) !== 0x80) return 457;
            cp = (cp << 6) | (b & 0x3F); pending -= 1; complete = pending === 0;
        }
        if (complete) {
            if (cp < cpMin || (cp >= 0xD800 && cp <= 0xDFFF) || cp > 0x10FFFF) return 457;
            if (!isNamespaceCodepoint(cp)) return 462;
            const isZwj = cp === 0x200D;
            const isRi = cp >= 0x1F1E6 && cp <= 0x1F1FF;
            const isCont = isZwj || cp === 0xFE0F || cp === 0x20E3
                || (cp >= 0xE0020 && cp <= 0xE007F) || (cp >= 0x1F3FB && cp <= 0x1F3FF);
            if (r30 && prevWasZwj && isCont) return 462;
            let newUnit = true;
            if (prevWasZwj) newUnit = false;
            else if (isCont) newUnit = false;
            else if (isRi && riOpen) newUnit = false;
            if (newUnit && keycapOwed) return 463;
            if (cp === 0x20E3) { if (!keycapOwed) return 463; keycapOwed = false; }
            if (newUnit) keycapOwed = cp < 0x80;
            if (cp >= 0xE0020 && cp <= 0xE007F) {
                if (!tagOpen) return 462;
                if (cp === 0xE007F) {
                    if (tagLen !== 5) return 462;
                    if (tagAcc !== 0x6762736374 && tagAcc !== 0x6762656E67 && tagAcc !== 0x6762776C73) return 462;
                    tagOpen = false; tagLen = 0; tagAcc = 0;
                } else { tagLen += 1; if (tagLen > 5) return 462; tagAcc = tagAcc * 256 + (cp - 0xE0000); }
            } else { if (tagLen !== 0) return 462; tagOpen = cp === 0x1F3F4; }
            if (cp === 0xFE0F) { if (units === 0) return 471; if (prevWasVs16) return 471; }
            if (newUnit) units += 1;
            prevWasZwj = isZwj; prevWasVs16 = cp === 0xFE0F; riOpen = isRi ? !riOpen : false;
        }
    }
    if (pending !== 0) return 457;
    if (keycapOwed) return 463;
    if (prevWasZwj) return 462;
    if (tagLen !== 0) return 462;
    if (units !== emojiCount) return 456;
    if (emojiCount < 1) return 412;
    if (emojiCount > 7) return 435;
    let eb = 0; for (const ub of buf) eb += (ub === 0x23 || ub === 0x3F || ub >= 0x80) ? 24 : 8;
    if (eb > 1016 * 3) return 460;
    return 0;
}

function spellings(canonical: string): string[] {
    const cps = [...canonical].map(c => c.codePointAt(0)!);
    const skel = cps.filter(c => c !== FE0F);
    if (skel.length > 16) return [];
    const out: string[] = [];
    for (let mask = 0; mask < (1 << skel.length); mask++) {
        let s = '';
        for (let i = 0; i < skel.length; i++) {
            s += String.fromCodePoint(skel[i]);
            if (mask & (1 << i)) s += String.fromCodePoint(FE0F);
        }
        out.push(s);
    }
    return out;
}

async function main() {
    const canon = frozenUnits().map(s => { const n = normalizeEmojiName(s); return n.ok ? n.canonical : null; })
                               .filter((x): x is string => x !== null);
    let pre = 0, post = 0, minPost = 1e9, maxPost = 0;
    const dist: Record<number, number> = {};
    for (const u of canon) {
        const cand = spellings(u);
        let p = 0, q = 0;
        for (const t of cand) {
            if (Buffer.byteLength(t, 'utf8') > 110) continue;
            if (walk(t, 1, false) === 0) p++;
            if (walk(t, 1, true) === 0) q++;
        }
        pre += p; post += q;
        minPost = Math.min(minPost, q); maxPost = Math.max(maxPost, q);
        dist[q] = (dist[q] ?? 0) + 1;
    }
    console.log('SINGLE-UNIT VS-16 SPELLINGS the chain accepts (1 of each set is the canonical one):');
    console.log(`  PRE-R30-1  total ${pre}   impostors ${pre - canon.length}`);
    console.log(`  POST-R30-1 total ${post}   impostors ${post - canon.length}`);
    console.log(`  closed by R30-1: ${pre - post} of ${pre - canon.length} impostors ` +
                `(${(100 * (pre - post) / (pre - canon.length)).toFixed(1)}%)`);
    console.log(`  min/max accepted spellings per name POST: ${minPost} / ${maxPost}`);
    console.log('  distribution POST:', JSON.stringify(dist));

    // ---- MULTI-UNIT: the multiplicity multiplies ----
    console.log('\nMULTI-UNIT multiplicity (chain-acceptable spellings of ONE rendered name):');
    const probe: [string, number][] = [
        ['\u{1F680}', 1], ['\u{1F680}\u{1F319}', 2],
        ['\u{1F680}'.repeat(7), 7],
        ['\u{2764}\u{FE0F}'.repeat(7), 7],
        ['\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}'.repeat(2), 2],
        ['\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}', 1],
    ];
    const A = await deployRegistrar(SHIPPED());
    const B = await deployRegistrar(PREPATCH());
    const rows: any[] = [];
    for (const [name, k] of probe) {
        const cand = spellings(name).filter(t => Buffer.byteLength(t, 'utf8') <= 110);
        let p = 0, q = 0;
        for (const t of cand) { if (walk(t, k, false) === 0) p++; if (walk(t, k, true) === 0) q++; }
        console.log(`  [${hex(name).slice(0, 60)}] units=${k}  spellings pre=${p} post=${q}`);
        rows.push({ name: hex(name), k, pre: p, post: q });
    }

    // on-chain confirmation of the largest family
    const seven = '\u{1F680}'.repeat(7);
    const cand = spellings(seven);
    let okChain = 0, mismatch = 0;
    for (const t of cand) {
        const a = await callCheckName(A, t, 7);
        const m = walk(t, 7, true);
        if (a.exit !== m) { mismatch++; console.log('  mismatch', hex(t), a.exit, m); }
        if (a.exit === 0) okChain++;
    }
    console.log(`\n7 × 🚀 : ${cand.length} VS-16 spellings enumerated, ${okChain} ACCEPTED BY THE ` +
                `COMPILED checkName at count 7, model mismatches ${mismatch}`);
    // and pre-patch for the same set
    let okPre = 0;
    for (const t of cand) { const b = await callCheckName(B, t, 7); if (b.exit === 0) okPre++; }
    console.log(`  same set on the PRE-R30-1 build: ${okPre} accepted`);

    writeFileSync('audit/round31/adversarial-registrar/_out_S5b.json',
        JSON.stringify({ pre, post, canon: canon.length, dist, rows, sevenRockets: { total: cand.length, okChain, okPre } }, null, 2));
}
main();
