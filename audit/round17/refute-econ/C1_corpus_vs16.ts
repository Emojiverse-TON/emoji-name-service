// R17 REFUTE — Candidate 1, step 1: what does the FROZEN 2,055-unit table
// actually contain by way of U+FE0F?  Pure off-chain corpus analysis; no chain.
//
// The candidate's proposed fix is "mirror the keycap rule": refuse
//   (a) VS-16 immediately after VS-16,
//   (b) VS-16 opening the name,
//   (c) a SECOND VS-16 inside one emoji unit.
// (c) is the dangerous clause. Measure it.
import { readFileSync } from 'fs';

const ROOT = new URL('../../../', import.meta.url).pathname;
const TABLE = JSON.parse(readFileSync(`${ROOT}wrappers/emoji-table.json`, 'utf-8'));

function fromHexKey(k: string): string {
    // "1f441-fe0f-200d-1f5e8-fe0f"  or  "U+2764"
    if (k.startsWith('U+')) return String.fromCodePoint(parseInt(k.slice(2), 16));
    return k.split('-').map(h => String.fromCodePoint(parseInt(h, 16))).join('');
}

const units: { key: string; s: string }[] = [
    ...TABLE.codepoints.map((k: string) => ({ key: k, s: fromHexKey(k) })),
    ...TABLE.sequences.map((k: string) => ({ key: k, s: fromHexKey(k) })),
];
console.log('frozen units:', units.length);

// ---- the canonical registrable form, straight from the shipped normalizer ----
const { normalizeEmojiName } = await import(`${ROOT}wrappers/normalization.ts`);

let ok = 0, rejected = 0;
const canon: { key: string; canonical: string; cps: number[] }[] = [];
for (const u of units) {
    const r = normalizeEmojiName(u.s);
    if (!r.ok) { rejected++; continue; }
    ok++;
    canon.push({ key: u.key, canonical: r.canonical, cps: [...r.canonical].map(c => c.codePointAt(0)!) });
}
console.log('normalizeEmojiName ok:', ok, 'rejected:', rejected);

// ---- FE0F census over the CANONICAL forms ----
const withFe0f = canon.filter(c => c.cps.includes(0xfe0f));
console.log('canonical forms containing >=1 FE0F:', withFe0f.length);

const twoPlus = canon.filter(c => c.cps.filter(x => x === 0xfe0f).length >= 2);
console.log('canonical forms containing >=2 FE0F (ONE UNIT):', twoPlus.length);
for (const c of twoPlus) {
    console.log('   ', c.key, '->', c.cps.map(x => x.toString(16)).join(' '), c.canonical);
}

const adjacent = canon.filter(c => {
    for (let i = 1; i < c.cps.length; i++) if (c.cps[i] === 0xfe0f && c.cps[i - 1] === 0xfe0f) return true;
    return false;
});
console.log('canonical forms with FE0F immediately after FE0F:', adjacent.length);

const leading = canon.filter(c => c.cps[0] === 0xfe0f);
console.log('canonical forms OPENING with FE0F:', leading.length);

// keycap check: does the canonical keycap keep its FE0F?
for (const probe of ['1⃣', '1️⃣', '#️⃣', '*️⃣']) {
    const r = normalizeEmojiName(probe);
    console.log('keycap probe', [...probe].map(c => c.codePointAt(0)!.toString(16)).join(' '),
        '->', r.ok ? [...r.canonical].map(c => c.codePointAt(0)!.toString(16)).join(' ') : 'REJECTED ' + r.reason);
}

// idempotence of the doubling attack under the normalizer
for (const k of [0, 1, 2, 3, 8]) {
    const s = '❤' + '️'.repeat(k);
    const r = normalizeEmojiName(s);
    console.log(`❤ + ${k}x FE0F ->`, r.ok
        ? [...r.canonical].map(c => c.codePointAt(0)!.toString(16)).join(' ') + `  count=${r.emojiCount}`
        : 'REJECTED ' + r.reason);
}
