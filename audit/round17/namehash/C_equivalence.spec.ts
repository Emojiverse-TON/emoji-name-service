/**
 * R17 / name→hash→index→resolution — CANONICAL-EQUIVALENCE ATTACKS.
 *
 * For each pair that a human (or any renderer) sees as ONE name but whose bytes
 * differ: does the CHAIN admit both? Do they hash to the same index? If not, is
 * the impostor mintable and live simultaneously with the original?
 *
 * The fixture's signer key models a signer that is COMPROMISED, COERCED, or
 * simply RUNNING AN OLDER `normalization.ts` — which is the exact threat model
 * emoji_registrar_v4.tolk:997-999 claims to defeat:
 *     "Both are enforced HERE, in TVM, after the raw bytes have been proven
 *      against nameHash — so neither depends on the off-chain signer. A
 *      compromised signer can no more mint 🙁 than it can mint 👍🏽."
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import {
    deployStack, Stack, GRAM, ITEM_CODE, nameCell, attest, ATT_PURPOSE, sigUntil,
    uriSuffixCell, exitOf,
} from '../../../tests/_fixture';
import { adminMintBody, setNftCollectionBody } from '../../../wrappers/EmojiRegistrarV4';
import { itemAddress , announceMinterBody } from '../../../wrappers/EmojiNft';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import { sha, hex, B } from './_corpus';

let s: Stack & { admin: any };
const L = (x: string) => beginCell().storeBuffer(Buffer.from(x, 'utf-8')).endCell();

interface Res { bits: number; addr: string | null; exit: number }
async function dnsres(at: Address, q: string, cat = 0n): Promise<Res> {
    try {
        const r = await s.bc.runGetMethod(at, 'dnsresolve',
            [{ type: 'slice', cell: L(q) } as any, { type: 'int', value: cat } as any]);
        if (r.exitCode !== 0) return { bits: -1, addr: null, exit: r.exitCode };
        const e: any = r.stack[1];
        const rec: Cell | null = e?.type === 'cell' ? e.cell : null;
        let addr: string | null = null;
        if (rec) { const p = rec.beginParse(); if (p.remainingBits >= 16) p.loadUint(16);
                   if (p.remainingBits >= 267) addr = p.loadAddress().toString(); }
        return { bits: Number((r.stack[0] as any).value), addr, exit: 0 };
    } catch (e: any) { return { bits: -1, addr: null, exit: e?.exitCode ?? -999 }; }
}
async function checkName(nm: string, count: number): Promise<number> {
    try {
        const r = await s.bc.runGetMethod(s.registrar, 'checkName',
            [{ type: 'cell', cell: nameCell(nm) } as any, { type: 'int', value: BigInt(count) } as any]);
        return r.exitCode;
    } catch (e: any) { return e?.exitCode ?? -999; }
}
async function unitsOf(nm: string): Promise<number> {
    try {
        const r = await s.bc.runGetMethod(s.registrar, 'emojiUnitsOf', [{ type: 'cell', cell: nameCell(nm) } as any]);
        return r.exitCode === 0 ? Number((r.stack[0] as any).value) : -r.exitCode;
    } catch (e: any) { return -(e?.exitCode ?? 999); }
}
/** Mint through AdminMint — the admin-funded issuance door. Returns the tx exit code. */
async function mint(nm: string, count: number, owner: Address) {
    const h = sha(nm);
    const content = uriSuffixCell('x' + h.toString(16).slice(0, 8));
    const su = sigUntil(s.bc);
    const sig = attest(h, count, content, s.signer.secretKey, su, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint);
    const r = await s.admin.send({
        to: s.registrar, value: GRAM('3'), sendMode: 1,
        body: adminMintBody({ nameHash: h, emojiCount: count, numYears: 1, sigValidUntil: su,
                              owner, rawName: nameCell(nm), content, signature: sig }),
    });
    return { exit: exitOf(r, s.registrar), item: itemAddress(ITEM_CODE(), h, s.collection) };
}
async function itemAlive(a: Address): Promise<boolean> {
    const c = await s.bc.getContract(a);
    return c.accountState?.type === 'active';
}

beforeAll(async () => {
    s = await deployStack({ fund: '300' });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
}, 300000);

// ---------------------------------------------------------------------------
describe('A. the equivalence table — same rendering, different bytes', () => {
    // [label, form1, form2, "renders identically?"]
    const PAIRS: [string, string, string][] = [
        ['VS-16 absent vs present',        '❤',                     '❤️'],
        ['VS-16 present vs doubled',       '❤️',               '❤️️'],
        ['VS-16 x1 vs x6',                 '❤️',               '❤' + '️'.repeat(6)],
        ['redundant VS-16 on a pres. base','\u{1F680}',                  '\u{1F680}️'],
        ['redundant VS-16 x3',             '\u{1F680}',                  '\u{1F680}️️️'],
        ['keycap without VS-16',           '1️⃣',              '1⃣'],
        ['(c) bare vs canonical',          '©',                     '©️'],
        ['tag decoration on a rocket',     '\u{1F680}',                  '\u{1F680}\u{E0067}'],
        ['cancel-tag decoration',          '\u{1F680}',                  '\u{1F680}\u{E007F}'],
        ['tag decoration x4',              '\u{1F680}',                  '\u{1F680}\u{E0062}\u{E0063}\u{E0065}\u{E007F}'],
        ['bogus subdivision flag',         '\u{1F3F4}',                  '\u{1F3F4}\u{E0062}\u{E007F}'],
        ['non-RGI ZWJ (V7-2 class)',       '\u{1F680}\u{1F319}',         '\u{1F680}‍\u{1F319}'],
        ['trailing ZWJ',                   '\u{1F680}',                  '\u{1F680}‍'],
    ];

    it('every impostor is a DIFFERENT hash, and the chain admits it', async () => {
        const rows: string[] = [];
        let admittedBoth = 0;
        for (const [label, a, b] of PAIRS) {
            const ua = await unitsOf(a), ub = await unitsOf(b);
            const ea = await checkName(a, ua), eb = await checkName(b, ub);
            const ha = sha(a), hb = sha(b);
            const tsA = normalizeEmojiName(a), tsB = normalizeEmojiName(b);
            const sameCanon = tsA.ok && tsB.ok && tsA.canonical === tsB.canonical;
            if (ea === 0 && eb === 0) admittedBoth++;
            rows.push(
                `${label.padEnd(32)} | A [${hex(a)}] chk=${ea} u=${ua}` +
                ` | B [${hex(b)}] chk=${eb} u=${ub}` +
                ` | sameHash=${ha === hb} | TS-collapses=${sameCanon}` +
                ` | TS(B)=${tsB.ok ? 'ok' : tsB.reason}`);
        }
        console.log('\n' + rows.join('\n'));
        console.log(`\nchain admits BOTH forms in ${admittedBoth}/${PAIRS.length} pairs; ` +
                    `no pair shares a hash.`);
        // The finding: the chain admits both forms of most pairs, at different hashes.
        expect(admittedBoth).toBeGreaterThan(0);
        for (const [, a, b] of PAIRS) expect(sha(a)).not.toBe(sha(b));
    }, 300000);

    it('VS-16 stacking is UNBOUNDED — 35 distinct chain-admitted impostors of one name', async () => {
        const base = '❤';
        const seen = new Set<string>();
        let admitted = 0;
        for (let k = 0; k <= 35; k++) {
            const nm = base + '️'.repeat(k);
            if (Buffer.byteLength(nm) > 111) break;
            const e = await checkName(nm, 1);
            if (e === 0) { admitted++; seen.add(sha(nm).toString(16)); }
        }
        console.log(`\n❤ + k x U+FE0F, k = 0..35 : ${admitted} accepted by checkName, ` +
                    `${seen.size} distinct sha256 indexes, all rendering "❤️".`);
        console.log(`   normalizeEmojiName collapses every one of them to [${hex(normalizeEmojiName(base + '️️').canonical)}].`);
        expect(admitted).toBeGreaterThan(30);
        expect(seen.size).toBe(admitted);
    }, 300000);

    it('R14B1-6 fixed U+20E3 stacking and left U+FE0F stacking open — same three lines', async () => {
        // the exact probes R14B1-6 measured, re-run
        const keycapStack = '0⃣⃣';
        const heartKeycap = '❤️⃣';
        const rocketKeycap = '\u{1F680}⃣';
        const heartVsStack = '❤️️';
        const rocketVs = '\u{1F680}️';
        const out = {
            '0030 20E3 20E3 (R14B1-6, fixed)':   await checkName(keycapStack, 1),
            '2764 FE0F 20E3 (R14B1-6, fixed)':   await checkName(heartKeycap, 1),
            '1F680 20E3    (R14B1-6, fixed)':    await checkName(rocketKeycap, 1),
            '2764 FE0F FE0F (same class, OPEN)': await checkName(heartVsStack, 1),
            '1F680 FE0F     (same class, OPEN)': await checkName(rocketVs, 1),
        };
        console.log('\n' + Object.entries(out).map(([k, v]) => `  ${k.padEnd(38)} -> ${v === 0 ? 'ACCEPTED' : 'exit ' + v}`).join('\n'));
        expect(out['0030 20E3 20E3 (R14B1-6, fixed)']).toBe(463);
        expect(out['2764 FE0F FE0F (same class, OPEN)']).toBe(0);   // the gap
        expect(out['1F680 FE0F     (same class, OPEN)']).toBe(0);   // the gap
    }, 300000);
});

// ---------------------------------------------------------------------------
describe('B. end to end — two names, one rendering, two live owners', () => {
    it('the canonical name and its VS-16-stacked impostor both mint and both resolve', async () => {
        const victim = await s.bc.treasury('victim');
        const attacker = await s.bc.treasury('attacker');
        const real = '❤️\u{1F680}';           // ❤️🚀 — canonical, 2 units
        const fake = '❤️️\u{1F680}';     // one extra, invisible, VS-16

        expect(normalizeEmojiName(real).canonical).toBe(real);
        expect(normalizeEmojiName(fake).canonical).toBe(real);   // TS says they are ONE name
        expect(sha(real)).not.toBe(sha(fake));                   // the chain says two

        const m1 = await mint(real, 2, victim.address);
        const m2 = await mint(fake, 2, attacker.address);
        expect(m1.exit).toBe(0);
        expect(m2.exit).toBe(0);
        expect(await itemAlive(m1.item)).toBe(true);
        expect(await itemAlive(m2.item)).toBe(true);
        expect(m1.item.toString()).not.toBe(m2.item.toString());

        const r1 = await dnsres(s.collection, '\0' + real + '\0');
        const r2 = await dnsres(s.collection, '\0' + fake + '\0');
        console.log(`\n  real  [${hex(real)}]  ${Buffer.byteLength(real)}B  -> ${r1.addr}`);
        console.log(`  fake  [${hex(fake)}]  ${Buffer.byteLength(fake)}B  -> ${r2.addr}`);
        console.log(`  BOTH LIVE. Rendered identically by every conformant renderer:`);
        console.log(`    real "${real}"   owner ${victim.address.toString().slice(0, 10)}…`);
        console.log(`    fake "${fake}"   owner ${attacker.address.toString().slice(0, 10)}…`);
        expect(r1.addr).toBe(m1.item.toString());
        expect(r2.addr).toBe(m2.item.toString());
        expect(r1.addr).not.toBe(r2.addr);

        // ...and the owners really do differ
        const own = async (a: Address) => {
            const r = await s.bc.runGetMethod(a, 'get_nft_data');
            const rd = r.stackReader; rd.readNumber(); rd.readBigNumber(); rd.readAddress();
            return rd.readAddress().toString();
        };
        expect(await own(m1.item)).toBe(victim.address.toString());
        expect(await own(m2.item)).toBe(attacker.address.toString());
    }, 300000);

    it('the tag-decorated impostor of a plain emoji mints too', async () => {
        const attacker = await s.bc.treasury('attacker2');
        const real = '\u{1F680}\u{1F319}';                  // 🚀🌙
        const fake = '\u{1F680}\u{E0067}\u{1F319}';         // 🚀+TAG g, then 🌙
        expect(normalizeEmojiName(fake).ok).toBe(false);    // signer refuses
        const m = await mint(fake, 2, attacker.address);
        console.log(`\n  🚀<TAG g>🌙  [${hex(fake)}]  mint exit=${m.exit}, item ${m.item.toString().slice(0, 12)}…`);
        console.log(`  normalizeEmojiName -> ${normalizeEmojiName(fake).reason}; the chain accepted it anyway.`);
        expect(m.exit).toBe(0);
        expect(await itemAlive(m.item)).toBe(true);
        const r = await dnsres(s.collection, '\0' + fake + '\0');
        expect(r.addr).toBe(m.item.toString());
        expect(sha(fake)).not.toBe(sha(real));
    }, 300000);
});

// ---------------------------------------------------------------------------
describe('C. the honest-signer direction — registered, and unresolvable', () => {
    it('a name registered in canonical form does not resolve from its unqualified spelling', async () => {
        const holder = await s.bc.treasury('holder');
        const canonical = '☎️\u{1F680}';    // ☎️🚀 — what the signer attests
        const typed = '☎\u{1F680}';              // ☎🚀  — what a keyboard / IDNA emits
        expect(normalizeEmojiName(typed).canonical).toBe(canonical);

        const m = await mint(canonical, 2, holder.address);
        expect(m.exit).toBe(0);

        const good = await dnsres(s.collection, '\0' + canonical + '\0');
        const bad = await dnsres(s.collection, '\0' + typed + '\0');
        const ghostAlive = bad.addr ? await itemAlive(Address.parse(bad.addr)) : false;
        console.log(`\n  canonical [${hex(canonical)}] -> bits=${good.bits} ${good.addr!.slice(0, 12)}…  LIVE`);
        console.log(`  typed     [${hex(typed)}] -> bits=${bad.bits} ${bad.addr!.slice(0, 12)}…  alive=${ghostAlive}`);
        console.log(`  The router reports RESOLVED (${bad.bits} bits, dns_next_resolver) and hands the`);
        console.log(`  client an address with no code. Only the SECOND hop fails.`);
        expect(good.addr).not.toBe(bad.addr);
        expect(bad.bits).toBeGreaterThan(0);       // the router claims success
        expect(ghostAlive).toBe(false);            // pointing at nothing

        // and the name is NOT registrable in the typed spelling either — so the
        // user cannot even fix it by registering the other form
        const e = await checkName(typed, 2);
        console.log(`  checkName(typed, 2) = ${e === 0 ? 'ACCEPTED (registrable as a second name)' : 'exit ' + e}`);
    }, 300000);
});
