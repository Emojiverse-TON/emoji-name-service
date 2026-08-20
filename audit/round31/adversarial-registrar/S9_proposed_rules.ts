// R31 S9 — THE TWO CANDIDATE CORRECTIONS, COSTED AND OVER-FIX-CONTROLLED.
//
// (A) NARROWER + CHEAPER, same semantics as R30-1:
//        if (prevWasZwj && (isZwj || cp == 0xFE0F || cp == 0x20E3)) return 462;
//     — drops the two clauses S8 proves can never be the first refusal (a tag
//     character is already 462 by R26-1b; a skin tone is already 440 by the byte
//     scan, which runs one statement earlier in the same iteration), and lets
//     `prevWasZwj` short-circuit the rest.
//
// (B) WIDER, the rule that actually closes the family R30-1 describes:
//        VS-16 is legal ONLY immediately after a codepoint that REQUIRES it
//        (Emoji && !Emoji_Presentation), and every such codepoint MUST carry it.
//     That is `restorePresentation` — the normalizer's canonicalisation — written
//     as an on-chain predicate. Cost = the number of contiguous ranges needed to
//     represent the 215 floor codepoints that require VS-16.
import { writeFileSync } from 'fs';
import { namespaceCodepoints, frozenUnits, hex, isNamespaceCodepoint } from './_h';
import { normalizeEmojiName } from '../../../wrappers/normalization';

const isEmoji = (cp: number) => /\p{Emoji}/u.test(String.fromCodePoint(cp));
const isEmojiPres = (cp: number) => /\p{Emoji_Presentation}/u.test(String.fromCodePoint(cp));

function ranges(sorted: number[]): [number, number][] {
    const out: [number, number][] = [];
    for (const c of sorted) {
        const last = out[out.length - 1];
        if (last && c === last[1] + 1) last[1] = c; else out.push([c, c]);
    }
    return out;
}

/** the walk with rule (B) added; `r30` selects rule (A) or the shipped clause */
function walkB(s: string, k: number, needVs: Set<number>, enable: boolean): number {
    const buf = Buffer.from(s, 'utf8');
    if (buf.length > 110) return 451;
    let pending = 0, cp = 0, cpMin = 0, units = 0, prevCp = -1;
    let prevWasZwj = false, prevWasVs16 = false, riOpen = false, keycapOwed = false;
    let tagOpen = false, tagLen = 0, tagAcc = 0;
    let b1 = 0, b2 = 0, b3 = 0;
    for (const b of buf) {
        if (b1 === 0xF0 && b2 === 0x9F && b3 === 0x8F && b >= 0xBB && b <= 0xBF) return 440;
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
        if (!complete) continue;
        if (cp < cpMin || (cp >= 0xD800 && cp <= 0xDFFF) || cp > 0x10FFFF) return 457;
        if (!isNamespaceCodepoint(cp)) return 462;
        const isZwj = cp === 0x200D;
        const isRi = cp >= 0x1F1E6 && cp <= 0x1F1FF;
        const isCont = isZwj || cp === 0xFE0F || cp === 0x20E3
            || (cp >= 0xE0020 && cp <= 0xE007F) || (cp >= 0x1F3FB && cp <= 0x1F3FF);
        if (prevWasZwj && isCont) return 462;
        // ---- RULE (B) ----
        if (enable) {
            if (cp === 0xFE0F && !needVs.has(prevCp)) return 471;                 // spurious
            if (prevCp >= 0 && needVs.has(prevCp) && cp !== 0xFE0F) return 471;   // missing
        }
        // ------------------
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
        prevCp = cp;
    }
    if (pending !== 0) return 457;
    if (keycapOwed) return 463;
    if (prevWasZwj) return 462;
    if (tagLen !== 0) return 462;
    if (enable && prevCp >= 0 && needVs.has(prevCp)) return 471;   // name ends owing a VS-16
    if (units !== k) return 456;
    return 0;
}

function spellings(canonical: string): string[] {
    const skel = [...canonical].map(c => c.codePointAt(0)!).filter(c => c !== 0xFE0F);
    if (skel.length > 14) return [];
    const out: string[] = [];
    for (let m = 0; m < (1 << skel.length); m++) {
        let s = '';
        for (let i = 0; i < skel.length; i++) {
            s += String.fromCodePoint(skel[i]);
            if (m & (1 << i)) s += '\u{FE0F}';
        }
        out.push(s);
    }
    return out;
}

const floor = namespaceCodepoints();
const needVsList = floor.filter(cp => isEmoji(cp) && !isEmojiPres(cp));
const needVs = new Set(needVsList);
const rr = ranges(needVsList);
console.log('RULE (B) COST');
console.log(`  floor codepoints that REQUIRE VS-16 (Emoji && !Emoji_Presentation): ${needVsList.length}`);
console.log(`  contiguous ranges needed to express that set inside the floor: ${rr.length}`);
console.log('  ranges:', rr.map(([a, b]) => a === b ? a.toString(16) : `${a.toString(16)}-${b.toString(16)}`).join(' '));

const canon = frozenUnits().map(s => normalizeEmojiName(s)).filter(n => n.ok).map(n => n.canonical);
let breaks = 0; const broken: string[] = [];
for (const u of canon) {
    if (walkB(u, 1, needVs, true) !== 0) { breaks++; if (broken.length < 20) broken.push(hex(u) + ' -> ' + walkB(u, 1, needVs, true)); }
}
console.log(`\nOVER-FIX CONTROL for rule (B): breaks ${breaks} of ${canon.length} canonical units`);
for (const b of broken) console.log('   ', b);

let before = 0, after = 0;
for (const u of canon) {
    for (const t of spellings(u)) {
        if (Buffer.byteLength(t, 'utf8') > 110) continue;
        if (walkB(t, 1, needVs, false) === 0) before++;
        if (walkB(t, 1, needVs, true) === 0) after++;
    }
}
console.log(`\nVS-16 spellings the chain accepts, single-unit namespace:`);
console.log(`  with R30-1 only (today):      ${before}   (${before - canon.length} impostors)`);
console.log(`  with rule (B) added:          ${after}   (${after - canon.length} impostors)`);

writeFileSync('audit/round31/adversarial-registrar/_out_S9.json',
    JSON.stringify({ needVs: needVsList.length, ranges: rr.length,
                     rangesHex: rr.map(([a, b]) => [a.toString(16), b.toString(16)]),
                     breaks, broken, before, after, canon: canon.length }, null, 2));
