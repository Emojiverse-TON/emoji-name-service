// R9-URI audit 04 — ROUND-TRIP AND COLLISION, EXHAUSTIVELY.
//
// Three questions:
//   (a) is there ANY registrable name n with decodeUriSuffix(encodeUriSuffix(n)) != n ?
//   (b) do two distinct registrable names ever encode to the same bytes, or to
//       the same origin-visible path?  (the R9-3 class)
//   (c) does the same hold for the SPEC's route decoder (decodeURIComponent
//       first, then the %23/%3F net) rather than the wrapper's decodeUriSuffix?
//
// Coverage: all 2,055 frozen units as 1-emoji names, all 2,055 x {keycap} and
// {keycap} x 2,055 pairs, and a keycap-saturated sweep, filtered through the
// real normalizeEmojiName so only registrable names count.
//
// Run:  npx tsx audit/round9-uri/04-roundtrip-collision.ts
import { readFileSync } from 'fs';
import { encodeUriSuffix, decodeUriSuffix } from '../../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName } from '../../wrappers/normalization';

const BASE = 'https://api.emojiverse.xyz/item/';
const toStr = (e: string) =>
    String.fromCodePoint(...e.replace(/U\+/gi, '').split('-').map(h => parseInt(h, 16)));
const tbl = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
const UNITS: string[] = [...tbl.codepoints, ...tbl.sequences].map(toStr);
console.log(`frozen units: ${UNITS.length}`);

/** the spec route, docs/VERCEL_NFT_PIPELINE.md §3 */
function decodeSuffixSpec(r: string): string {
    let out: string; try { out = decodeURIComponent(r); } catch { out = r; }
    return out.replace(/%23/gi, '#').replace(/%3F/gi, '?');
}
/** what the origin gets for a name, i.e. the whole client-side pipeline */
function originPath(name: string): string | null {
    try { return new URL(BASE + encodeUriSuffix(name).toString('utf8')).pathname; } catch { return null; }
}

// ---- build the candidate name set -----------------------------------------
const KEYCAPS = ['#️⃣', '*️⃣', '0️⃣', '1️⃣', '9️⃣'];
const cands = new Set<string>();
for (const u of UNITS) { cands.add(u); for (const k of KEYCAPS) { cands.add(u + k); cands.add(k + u); } }
for (const a of KEYCAPS) for (const b of KEYCAPS) { cands.add(a + b); cands.add(a + b + a); cands.add(a + b + a + b); }
for (const k of KEYCAPS) for (let r = 1; r <= 7; r++) cands.add(k.repeat(r));
console.log(`candidates: ${cands.size}`);

const names: string[] = [];
for (const c of cands) { const n = normalizeEmojiName(c); if (n.ok && n.canonical === c) names.push(c); }
console.log(`registrable (canonical) names under test: ${names.length}\n`);

// ---- (a) round trip --------------------------------------------------------
const rtWrapper: string[] = [], rtSpec: string[] = [];
for (const n of names) {
    const enc = encodeUriSuffix(n).toString('utf8');
    if (decodeUriSuffix(enc) !== n) rtWrapper.push(n);
    // the spec's route sees the path AFTER the client's URL parser touched it
    const p = originPath(n);
    if (p === null || decodeSuffixSpec(p.replace(/^\/item\//, '')) !== n) rtSpec.push(n);
}
console.log(`(a) wrapper decodeUriSuffix(encodeUriSuffix(n)) != n : ${rtWrapper.length}`,
            rtWrapper.slice(0, 10));
console.log(`(a') spec route decodeSuffix(URL(path)) != n         : ${rtSpec.length}`,
            rtSpec.slice(0, 10));

// ---- (b) collisions --------------------------------------------------------
const byBytes = new Map<string, string>(), byPath = new Map<string, string>();
const cBytes: string[] = [], cPath: string[] = [];
for (const n of names) {
    const enc = encodeUriSuffix(n).toString('hex');
    if (byBytes.has(enc) && byBytes.get(enc) !== n) cBytes.push(`${JSON.stringify(n)} == ${JSON.stringify(byBytes.get(enc))}`);
    byBytes.set(enc, n);
    const p = originPath(n);
    if (p !== null) {
        if (byPath.has(p) && byPath.get(p) !== n) cPath.push(`${JSON.stringify(n)} -> ${p} == ${JSON.stringify(byPath.get(p))}`);
        byPath.set(p, n);
    }
}
console.log(`(b) distinct names sharing encoded bytes  : ${cBytes.length}`, cBytes.slice(0, 10));
console.log(`(b') distinct names sharing origin path   : ${cPath.length}`, cPath.slice(0, 10));

// ---- (c) delimiter leak ----------------------------------------------------
const leaks: string[] = [];
for (const n of names) {
    const u = new URL(BASE + encodeUriSuffix(n).toString('utf8'));
    if (u.hash || u.search || u.host !== 'api.emojiverse.xyz'
        || u.pathname.replace(/^\/item\//, '').includes('/')) leaks.push(n);
}
console.log(`(c) names whose URI leaks a delimiter     : ${leaks.length}`, leaks.slice(0, 10));

// ---- (d) is encodeUriSuffix injective over the STRINGS the chain accepts? ---
// Names cannot contain '%', but `content` is signer-supplied and CAN. Under the
// spec route's decoder, which strings alias onto a real name?
console.log('\n(d) aliasing under the SPEC route decoder (reachable via signer-supplied content):');
const target = '#️⃣';                                  // the name  #️⃣
const encTarget = encodeUriSuffix(target).toString('utf8');       // %23 + FE0F 20E3
const aliases = [
    encTarget,
    '%2523️⃣',
    '%2523%EF%B8%8F%E2%83%A3',
    '%23%EF%B8%8F%E2%83%A3',
    '%2:3',
].filter(a => {
    try { return decodeSuffixSpec(new URL(BASE + a).pathname.replace(/^\/item\//, '')) === target; } catch { return false; }
});
console.log(`    stored suffixes that all resolve to ${JSON.stringify(target)}:`);
for (const a of aliases) console.log(`      ${JSON.stringify(a)}`);
