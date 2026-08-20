/**
 * R17 / name→hash→index→resolution — LENGTH / COUNT SEMANTICS and NAMESPACE
 * COLLISIONS at the router.
 *
 *   4. is pricing driven by a count the contract can VERIFY, or by signer
 *      testimony? test the boundary: longest admissible byte string, largest
 *      emoji count, and every mismatch between them.
 *   5. can a registrable name collide with, or shadow, a `.ton` label, a
 *      subdomain the collection routes on, `dns_next_resolver`, a reserved
 *      label, or `emojiverse.ton`? \0 terminator, embedded dots, two labels.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    deployStack, Stack, GRAM, ITEM_CODE, nameCell, attest, ATT_PURPOSE, sigUntil,
    uriSuffixCell, exitOf,
} from '../../../tests/_fixture';
import { adminMintBody, setNftCollectionBody, encodeUriSuffix } from '../../../wrappers/EmojiRegistrarV4';
import { itemAddress , announceMinterBody } from '../../../wrappers/EmojiNft';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import { sha, hex } from './_corpus';

let s: Stack & { admin: any };
const raw = (b: Buffer) => beginCell().storeBuffer(b).endCell();
const L = (x: string) => raw(Buffer.from(x, 'utf-8'));

async function dnsresRaw(at: Address, q: Buffer, cat = 0n) {
    try {
        const r = await s.bc.runGetMethod(at, 'dnsresolve',
            [{ type: 'slice', cell: raw(q) } as any, { type: 'int', value: cat } as any]);
        if (r.exitCode !== 0) return { bits: -1, addr: null as string | null, exit: r.exitCode };
        const e: any = r.stack[1];
        const rec: Cell | null = e?.type === 'cell' ? e.cell : null;
        let addr: string | null = null;
        if (rec) { const p = rec.beginParse(); if (p.remainingBits >= 16) p.loadUint(16);
                   if (p.remainingBits >= 267) addr = p.loadAddress().toString(); }
        return { bits: Number((r.stack[0] as any).value), addr, exit: 0 };
    } catch (e: any) { return { bits: -1, addr: null as string | null, exit: e?.exitCode ?? -999 }; }
}
async function checkRaw(b: Buffer, count: number): Promise<number> {
    try {
        const r = await s.bc.runGetMethod(s.registrar, 'checkName',
            [{ type: 'cell', cell: raw(b) } as any, { type: 'int', value: BigInt(count) } as any]);
        return r.exitCode;
    } catch (e: any) { return e?.exitCode ?? -999; }
}
async function mintRaw(b: Buffer, count: number, owner: Address) {
    const h = sha(b);
    const content = uriSuffixCell('n' + h.toString(16).slice(0, 6));
    const su = sigUntil(s.bc);
    const sig = attest(h, count, content, s.signer.secretKey, su, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint);
    const r = await s.admin.send({
        to: s.registrar, value: GRAM('6'), sendMode: 1,
        body: adminMintBody({ nameHash: h, emojiCount: count, numYears: 1, sigValidUntil: su,
                              owner, rawName: raw(b), content, signature: sig }),
    });
    return { exit: exitOf(r, s.registrar), item: itemAddress(ITEM_CODE(), h, s.collection) };
}

beforeAll(async () => {
    s = await deployStack({ fund: '500' });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
}, 300000);

// ---------------------------------------------------------------------------
describe('D. the count is VERIFIED, not attested', () => {
    it('every wrong count on a 2-unit name is refused with 456 — the signature does not help', async () => {
        const nm = '\u{1F680}\u{1F319}';
        const out: Record<number, number> = {};
        for (let c = 0; c <= 9; c++) out[c] = await checkRaw(Buffer.from(nm, 'utf-8'), c);
        console.log('\n  checkName("🚀🌙", k):', JSON.stringify(out));
        expect(out[2]).toBe(0);
        for (const c of [1, 3, 4, 5, 6, 7]) expect(out[c]).toBe(456);   // byte-bound equality
        expect(out[0]).toBe(456);
        expect(out[8]).toBe(456);
    }, 300000);

    it('a signer that attests the WRONG tier cannot mint it — the chain re-derives from bytes', async () => {
        const buyer = await s.bc.treasury('b1');
        const nm = Buffer.from('\u{1F680}\u{1F319}\u{1F308}', 'utf-8');   // 3 units
        const good = await mintRaw(nm, 3, buyer.address);
        expect(good.exit).toBe(0);
        // now the same bytes attested as a 7-emoji (cheapest tier) name — different nameHash?
        // no: the hash is over the bytes, the count is a separate attested field.
        const h = sha(nm);
        const content = uriSuffixCell('zz');
        const su = sigUntil(s.bc);
        const sig = attest(h, 7, content, s.signer.secretKey, su, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint);
        const r = await s.admin.send({
            to: s.registrar, value: GRAM('6'), sendMode: 1,
            body: adminMintBody({ nameHash: h, emojiCount: 7, numYears: 1, sigValidUntil: su,
                                  owner: buyer.address, rawName: raw(nm), content, signature: sig }),
        });
        console.log(`\n  same bytes attested as tier 7 -> exit ${exitOf(r, s.registrar)} (456 = count mismatch)`);
        expect(exitOf(r, s.registrar)).toBe(456);
    }, 300000);

    it('the byte/count boundary: 111 bytes, 7 units, and every mismatch between them', async () => {
        const rocket = '\u{1F680}';        // 4 bytes, 1 unit
        const rows: string[] = [];
        // longest admissible: 7 units is the count cap, so bytes must be packed into 7 units
        // heaviest single unit inside the namespace floor: 🏴 + 5 tags + cancel = 28 bytes
        const subFlag = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
        for (const [label, nm, cnt] of [
            ['7 rockets (28B, 7u)',          rocket.repeat(7), 7],
            ['8 rockets (32B, 8u)',          rocket.repeat(8), 8],
            ['3 subdivision flags (84B, 3u)', subFlag.repeat(3), 3],
            ['4 subdivision flags (112B, 4u)', subFlag.repeat(4), 4],
            ['🚀 + 26 VS-16 (82B, 1u)',       rocket + '️'.repeat(26), 1],
            ['🚀 + 36 VS-16 (112B, 1u)',      rocket + '️'.repeat(36), 1],
        ] as [string, string, number][]) {
            const b = Buffer.from(nm, 'utf-8');
            const e = b.length > 127 ? -1 : await checkRaw(b, cnt);
            rows.push(`  ${label.padEnd(32)} raw=${String(b.length).padStart(3)}B enc=${encodeUriSuffix(nm).length}B -> ${e === 0 ? 'ACCEPTED' : 'exit ' + e}`);
        }
        // exact 111 / 112 boundary, built from a 3-byte unit
        const three = '\u{2764}\u{FE0F}';   // 6B, 1 unit  -> pad with VS-16 (3B each)
        for (const pad of [34, 35, 36]) {
            const nm = three + '️'.repeat(pad);
            const b = Buffer.from(nm, 'utf-8');
            const e = b.length > 127 ? -1 : await checkRaw(b, 1);
            rows.push(`  ${('❤️ + ' + pad + ' VS-16').padEnd(32)} raw=${String(b.length).padStart(3)}B -> ${e === 0 ? 'ACCEPTED' : 'exit ' + e}`);
        }
        // R14B1-8's encoded-URI probe, re-measured
        const hashChain = '\u{00A9}' + '\u{200D}\u{0023}'.repeat(27);
        const be = Buffer.from(hashChain, 'utf-8');
        rows.push(`  ${'00A9 + (200D 0023)x27'.padEnd(32)} raw=${be.length}B enc=${encodeUriSuffix(hashChain).length}B -> exit ${await checkRaw(be, 1)}`);
        console.log('\n' + rows.join('\n'));
        // the cap actually binds
        expect(await checkRaw(Buffer.from(rocket.repeat(8), 'utf-8'), 8)).toBe(435);
        expect(await checkRaw(Buffer.from(three + '️'.repeat(35), 'utf-8'), 1)).toBe(0);    // exactly 111
        expect(await checkRaw(Buffer.from(three + '️'.repeat(36), 'utf-8'), 1)).toBe(451);  // 114
    }, 300000);

    it('MAX_NAME_BYTES=111 vs the router: a 128-byte label overflows the label builder', async () => {
        // a name can never be 128 bytes (the cap is 111 and a cell holds 127), but the
        // ROUTER accepts any label an untrusted client sends.
        for (const n of [110, 124, 125]) {
            const label = Buffer.alloc(n, 0x41);   // 'A' * n, past MAX_NAME_BYTES
            const q = Buffer.concat([Buffer.from([0]), label, Buffer.from([0])]);
            const r = await dnsresRaw(s.collection, q);
            console.log(`  label ${String(n).padStart(3)}B (query ${q.length}B) -> bits=${r.bits} exit=${r.exit}`);
            expect(r.exit).toBe(0);
        }
        // A slice may carry refs, but dnsresolve reads remainingBitsCount() of the
        // ROOT only and never follows a ref, so the query can never exceed 1023 bits
        // and the 1023-bit `label` builder can never overflow.
        const withRef = beginCell()
            .storeBuffer(Buffer.concat([Buffer.from([0]), Buffer.alloc(120, 0x41), Buffer.from([0])]))
            .storeRef(beginCell().storeBuffer(Buffer.alloc(100, 0x42)).endCell()).endCell();
        const rr = await s.bc.runGetMethod(s.collection, 'dnsresolve',
            [{ type: 'slice', cell: withRef } as any, { type: 'int', value: 0n } as any]);
        console.log(`  120B label + a 100B REF -> exit ${rr.exitCode}, bits ${rr.exitCode === 0 ? Number((rr.stack[0] as any).value) : '-'}` +
                    ` (the ref is never read, so the builder cannot overflow)`);
        expect(rr.exitCode).toBe(0);
        expect(Number((rr.stack[0] as any).value)).toBe(121 * 8);
    }, 300000);
});

// ---------------------------------------------------------------------------
describe('E. namespace collisions at the router', () => {
    it('the zone label "emoji" answers DIFFERENTLY depending on the parent shape', async () => {
        const A = await dnsresRaw(s.collection, Buffer.from('\0emoji\0', 'latin1'));
        const C = await dnsresRaw(s.collection, Buffer.from('emoji\0', 'latin1'));
        const ghost = itemAddress(ITEM_CODE(), sha('emoji'), s.collection);
        console.log(`\n  "\\0emoji\\0"  -> bits=${A.bits} addr=${A.addr ?? 'null'}   (the ZONE itself)`);
        console.log(`  "emoji\\0"    -> bits=${C.bits} addr=${C.addr}`);
        console.log(`  sha256("emoji") item = ${ghost.toString()}`);
        expect(A.bits).toBe(56);
        expect(A.addr).toBe(null);
        // shape C routes the zone label as if it were a NAME
        expect(C.addr).toBe(ghost.toString());
        console.log(`  => under an item-style parent (R12b's emojiverse.ton delegation) the zone's`);
        console.log(`     own label is routed to a ghost item instead of being recognised.`);
    }, 300000);

    it('no registrable name can contain a separator, a dot, or read as two labels', async () => {
        const probes: [string, Buffer][] = [
            ['NUL inside',        Buffer.from([0xf0, 0x9f, 0x9a, 0x80, 0x00, 0xf0, 0x9f, 0x8c, 0x99])],
            ['dot inside',        Buffer.from('\u{1F680}.\u{1F319}', 'utf-8')],
            ['ASCII "ton"',       Buffer.from('ton', 'utf-8')],
            ['ASCII "emoji"',     Buffer.from('emoji', 'utf-8')],
            ['ASCII "emojiverse"',Buffer.from('emojiverse', 'utf-8')],
            ['"dns_next_resolver"', Buffer.from('dns_next_resolver', 'utf-8')],
            ['"wallet"',          Buffer.from('wallet', 'utf-8')],
            ['digits "1234567"',  Buffer.from('1234567', 'utf-8')],
        ];
        const rows: string[] = [];
        for (const [label, b] of probes) {
            const codes: number[] = [];
            for (let c = 1; c <= 7; c++) codes.push(await checkRaw(b, c));
            rows.push(`  ${label.padEnd(22)} [${b.toString('hex')}] -> ${[...new Set(codes)].join(',')}`);
            expect(codes.every(c => c !== 0)).toBe(true);
        }
        console.log('\n' + rows.join('\n'));
    }, 300000);

    it('the zone-prefix branch cannot be entered by a name, because no name byte is 0x00 or "e"', async () => {
        // ZONE_SELF_PREFIX = 00 65 6d 6f 6a 69 00. Emoji lead bytes are >= 0xC2,
        // ASCII bases are 0-9 # * and are only legal under a keycap.
        const worst = Buffer.from('\0\u{1F680}\0', 'utf-8');
        const r = await dnsresRaw(s.collection, worst);
        expect(r.bits).toBe(8 + 4 * 8);
        // and the CATEGORY is never derived from the label
        const catProbe = await dnsresRaw(s.collection, Buffer.from('\0\u{1F680}\0', 'utf-8'),
            BigInt('0x19f02441ee588fdb26ee24b2568dd035c3c9206e11ab979be62e55558a1d17ff'));
        expect(catProbe.addr).toBe(r.addr);
        console.log(`\n  dns_next_resolver category and category 0 give the same pointer: ${catProbe.addr === r.addr}`);
    }, 300000);
});
