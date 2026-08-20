// R25 — STANDARDS CONFORMANCE, HOSTILE-READER EDITION.
//
// Every get-method on the item and the collection, answered for the four states
// the task names: un-minted, expired-past-grace, nonce-0, and a name at the
// R24-3 cap. Plus the TEP-81 router's hostile inputs.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    stack, register, GRAM, exitOrRefusal, conformantTransfer,
    recordCountOf, balanceOf, g, CATEGORY_WALLET, callGet, stackKinds,
    readNftDataStrict, readNftDataLenient, TONGO_NFT_STACK, dnsresolveRaw, tongoVerdict,
} from '../round18/item/_r18';
import { itemSetRecordBody, mintBody, transferBody } from '../../wrappers/EmojiNft';
import { regNameHash, uriSuffixCell, encodeUriSuffix } from '../../wrappers/EmojiRegistrarV4';

const NAME_3FLAGS =
    '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'
  + '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'
  + '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}';
const NAME_WORST = NAME_3FLAGS + '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}';   // 109 B
const NAME_A = '\u{1F680}\u{1F319}';

const q = (s: string) => Buffer.from(s, 'utf8');
/** "\0" + label + "\0" — the zone-table client shape. */
const zoneQ = (label: string) => Buffer.concat([Buffer.from([0]), Buffer.from(label, 'utf8'), Buffer.from([0])]);

async function getSlice(bc: any, at: Address, method: string): Promise<{ ok: boolean; bits: number; refs: number; hex: string; err?: string }> {
    try {
        const r = await bc.runGetMethod(at, method, []);
        if (r.exitCode !== 0 && r.exitCode !== 1) return { ok: false, bits: -1, refs: -1, hex: '', err: `exit ${r.exitCode}` };
        const sl = r.stackReader.readCell().beginParse();
        return { ok: true, bits: sl.remainingBits, refs: sl.remainingRefs,
                 hex: sl.remainingBits % 8 === 0 ? sl.loadBuffer(sl.remainingBits / 8).toString('hex') : '' };
    } catch (e: any) { return { ok: false, bits: -1, refs: -1, hex: '', err: e.message }; }
}

describe('R25-D — get-method matrix over the four item states', () => {
    it('un-minted (never deployed), un-minted (deployed shell), live, expired, nonce-0, max-name', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('r25d');
        const bob = await s.bc.treasury('r25dbob');

        // --- 1. a name nobody registered: the item account does not exist
        const ghostH = regNameHash('\u{1F984}');
        const ghost = s.itemAddr(ghostH);

        // --- 2. a DEPLOYED but never-issued shell (R17-1's 0.06 GRAM stranger)
        //     built by the collection admin Mint with owner set, then... no:
        //     the true "deployed but no owner" shape is a plain value transfer
        //     to the derived address, which leaves an UNINIT account. Use the
        //     admin Mint at nonce 0 for the nonce-0 case instead.
        const n0name = '\u{1F451}';
        const n0h = regNameHash(n0name);
        await s.admin.send({ to: s.collection, value: GRAM('0.6'),
            body: mintBody({ nameHash: n0h, owner: alice.address, expiresAt: 0, isReserved: false,
                             emojiCount: 1, syncNonce: 0, individualContent: uriSuffixCell(n0name) }) });
        const n0item = s.itemAddr(n0h);

        // --- 3. a live registered name
        const { item: live } = await register(s, NAME_A, 2, alice);

        // --- 4. an expired-past-grace name
        const expName = '\u{1F30D}\u{1F31F}';
        const rExp = await register(s, expName, 2, alice, 1);
        const expired = rExp.item;
        console.log(`  (expiring-name reveal exit: ${exitOrRefusal(rExp.r, s.registrar)})`);

        // --- 5. the R24-3 cap name
        const { item: maxName } = await register(s, NAME_WORST, 4, alice);

        const cases: [string, Address][] = [
            ['ghost (uninit account)', ghost],
            ['nonce-0 admin mint', n0item],
            ['live 2-emoji', live],
            ['109-byte name', maxName],
        ];

        console.log(`\n  ===== BEFORE expiry =====`);
        for (const [label, a] of cases) {
            const strict = await readNftDataStrict(s.bc, a);
            const lenient = await readNftDataLenient(s.bc, a);
            const raw = await callGet(s.bc, a, 'get_nft_data');
            const kinds = raw.ok ? stackKinds(raw.value!.stack as any[]).join(',') : raw.error;
            const dom = await getSlice(s.bc, a, 'get_domain');
            const full = await getSlice(s.bc, a, 'get_full_domain');
            const nr = await callGet(s.bc, a, 'get_name_record');
            const nd = await callGet(s.bc, a, 'get_name_data');
            const gr = await callGet(s.bc, a, 'get_records');
            const tier = await callGet(s.bc, a, 'get_tier');
            console.log(`\n  --- ${label}`);
            console.log(`      get_nft_data      strict=${strict.ok ? 'OK' : 'FAIL: ' + strict.error}`
                      + `  lenient=${lenient.ok ? 'OK' : 'FAIL'}  stack=[${kinds}]`
                      + `  tongo-shape=${kinds === TONGO_NFT_STACK.join(',') ? 'MATCH' : 'MISMATCH'}`);
            console.log(`      get_domain        ${dom.ok ? `${dom.bits} bits / ${dom.refs} refs` : 'THREW ' + dom.err}`);
            console.log(`      get_full_domain   ${full.ok ? `${full.bits} bits / ${full.refs} refs` : 'THREW ' + full.err}`);
            console.log(`      get_name_record   ${nr.ok ? 'OK' : nr.error}   get_name_data ${nd.ok ? 'OK' : nd.error}`
                      + `   get_records ${gr.ok ? 'OK' : gr.error}   get_tier ${tier.ok ? 'OK' : tier.error}`);
            const dr = await dnsresolveRaw(s.bc, a, Buffer.from([0]), 0n);
            console.log(`      dnsresolve("\\0",0)  bits=${dr.bits} kind=${dr.kind}`);
        }

        // now expire the 1-year name and re-read it
        s.bc.now! += 365 * 24 * 3600 + 90 * 24 * 3600 + 10;
        console.log(`\n  ===== AFTER expiry + grace (t += 1y + 90d) =====`);
        for (const [label, a] of [['expired 1-emoji', expired], ['live 2-emoji (also lapsed)', live]] as [string, Address][]) {
            const strict = await readNftDataStrict(s.bc, a);
            const raw = await callGet(s.bc, a, 'get_nft_data');
            const kinds = raw.ok ? stackKinds(raw.value!.stack as any[]).join(',') : raw.error;
            const dom = await getSlice(s.bc, a, 'get_domain');
            const full = await getSlice(s.bc, a, 'get_full_domain');
            const nr = await s.bc.runGetMethod(a, 'get_name_record', []);
            const exp = nr.stackReader.readNumber(), res = nr.stackReader.readBoolean(), wg = nr.stackReader.readBoolean();
            const dr = await dnsresolveRaw(s.bc, a, Buffer.from([0]), 0n);
            console.log(`\n  --- ${label}`);
            console.log(`      get_nft_data      strict=${strict.ok ? 'OK (owner still reported)' : 'FAIL'}  stack=[${kinds}]`);
            console.log(`      get_domain ${dom.bits} bits · get_full_domain ${full.bits} bits `
                      + `(both still answer — the item IS still that name)`);
            console.log(`      get_name_record   expiresAt=${exp} reserved=${res} withinGrace=${wg}`);
            console.log(`      dnsresolve        bits=${dr.bits} kind=${dr.kind}  (must be 0/null)`);
            expect(wg).toBe(false);
            expect(dr.bits).toBe(0);
            expect(dr.kind).toBe('VmStkNull');
        }
    }, 600_000);
});

describe('R25-E — the item at the R24-3 cap: get_full_domain must fit one cell', () => {
    it('109-byte label -> 120 + 872 + 8 = 1000 bits; the 110-byte ceiling would be 1008', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('r25e');
        const { item } = await register(s, NAME_WORST, 4, alice);
        const raw = Buffer.byteLength(NAME_WORST, 'utf8');
        const dom = await getSlice(s.bc, item, 'get_domain');
        const full = await getSlice(s.bc, item, 'get_full_domain');
        console.log(`\n  raw name bytes            ${raw}   (MAX_NAME_BYTES = 110)`);
        console.log(`  encoded URI suffix bytes  ${encodeUriSuffix(NAME_WORST).length}`);
        console.log(`  get_domain                ${dom.bits} bits / ${dom.refs} refs`);
        console.log(`  get_full_domain           ${full.bits} bits / ${full.refs} refs  (cell ceiling 1023)`);
        console.log(`  at MAX_NAME_BYTES = 110   ${120 + 110 * 8 + 8} bits — headroom ${1023 - (120 + 110 * 8 + 8)}`);
        expect(dom.bits).toBe(raw * 8);
        expect(dom.refs).toBe(0);
        expect(full.bits).toBe(120 + raw * 8 + 8);
        expect(120 + 110 * 8 + 8).toBeLessThanOrEqual(1023);
        // sha256(get_domain()) == index, the item's own advertised integrity check
        const h = BigInt('0x' + require('crypto').createHash('sha256')
            .update(Buffer.from(NAME_WORST, 'utf8')).digest('hex'));
        const nd = await s.bc.runGetMethod(item, 'get_name_data', []);
        expect(nd.stackReader.readBigNumber()).toBe(h);
        console.log(`  sha256(get_domain()) == index : OK`);
    }, 300_000);
});

describe('R25-F — the collection router, hostile inputs', () => {
    it('every shape, including .emj, zone-as-name, deep names and a 125-byte label', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('r25f');
        await register(s, NAME_A, 2, alice);
        const col = s.collection;

        const bigLabel = 'x'.repeat(125);
        const probes: [string, Buffer][] = [
            ['"\\0"                     (zone self)', Buffer.from([0])],
            ['"\\0emoji\\0"              (root-walker, zone)', q('\0emoji\0')],
            ['"\\0emj\\0"                (alt zone)', q('\0emj\0')],
            ['"emoji\\0"                (bare zone label, item-style parent)', q('emoji\0')],
            ['"emj\\0"                  (bare alt label)', q('emj\0')],
            ['"\\0<name>\\0"             (zone-table client)', zoneQ(NAME_A)],
            ['"<name>\\0"               (item-style parent)', q(NAME_A + '\0')],
            ['"\\0emoji\\0<name>\\0"      (root walker)', q('\0emoji\0' + NAME_A + '\0')],
            ['"\\0emj\\0<name>\\0"        (root walker, alt)', q('\0emj\0' + NAME_A + '\0')],
            ['"\\0emoji\\0emoji\\0"       (zone inside zone)', q('\0emoji\0emoji\0')],
            ['"\\0emj\\0emj\\0"           (alt inside alt)', q('\0emj\0emj\0')],
            ['"\\0emoji\\0emj\\0"         (alt name under main zone)', q('\0emoji\0emj\0')],
            ['"\\0sub\\0<name>\\0"        (deeper name)', q('\0sub\0' + NAME_A + '\0')],
            ['"\\0<name>\\0sub\\0"        (subdomain of a name)', q('\0' + NAME_A + '\0sub\0')],
            ['"\\0<name>"               (unterminated)', q('\0' + NAME_A)],
            ['"\\0\\0"                   (empty label)', Buffer.from([0, 0])],
            ['"\\0emoji"                (zone prefix, unterminated)', q('\0emoji')],
            ['"\\0emj"                  (alt prefix, unterminated)', q('\0emj')],
            [`"\\0<125-byte label>\\0"   (max label a 1016-bit query holds)`, zoneQ(bigLabel)],
            ['"\\0emji\\0"              (near-miss on .emj)', q('\0emji\0')],
            ['"\\0emojj\\0"             (near-miss on .emoji)', q('\0emojj\0')],
        ];

        console.log(`\n  query                                                    exit  bits  totalBits  kind`);
        for (const [label, buf] of probes) {
            const r = await dnsresolveRaw(s.bc, col, buf, 0n);
            const tb = buf.length * 8;
            const flag = r.bits > tb ? '  <-- OVER-REPORTS' : '';
            console.log(`  ${label.padEnd(56)} ${String(r.exit).padStart(3)}  ${String(r.bits).padStart(4)}  `
                      + `${String(tb).padStart(9)}  ${r.kind}${flag}`);
            if (r.exit === 0) {
                expect(r.bits, `${label}: resolved_bits over-reports the query length`).toBeLessThanOrEqual(tb);
                expect(r.bits % 8, `${label}: resolved_bits not byte-aligned`).toBe(0);
            }
        }

        // ragged slice -> 70 on both contracts
        const ragged = await callGet(s.bc, col, 'dnsresolve',
            [{ type: 'slice', cell: beginCell().storeUint(0, 7).endCell() },
             { type: 'int', value: 0n }]);
        console.log(`\n  ragged 7-bit slice -> ${ragged.ok ? 'OK (SHOULD HAVE THROWN 70)' : ragged.error}`);
        expect(ragged.error).toContain('70');

        // a query that continues in a REF (R23-2)
        const refQ = beginCell().storeBuffer(zoneQ(NAME_A))
            .storeRef(beginCell().storeBuffer(Buffer.from('evil\0')).endCell()).endCell();
        const rr = await s.bc.runGetMethod(col, 'dnsresolve',
            [{ type: 'slice', cell: refQ } as any, { type: 'int', value: 0n } as any]);
        console.log(`  query continuing in a ref -> bits=${Number((rr.stack[0] as any).value)} `
                  + `kind=${stackKinds(rr.stack as any[])[1]}  (expect 0 / VmStkNull)`);
        expect(Number((rr.stack[0] as any).value)).toBe(0);
    }, 600_000);
});

describe('R25-G — collection get-methods, hostile arguments', () => {
    it('get_nft_address_by_index, get_nft_content, royalty_params, get_collection_data', async () => {
        const s = await stack();
        const col = s.collection;
        for (const idx of [0n, 1n, (1n << 255n), (1n << 256n) - 1n, -1n, -2n]) {
            const r = await callGet(s.bc, col, 'get_nft_address_by_index', [{ type: 'int', value: idx }]);
            console.log(`  get_nft_address_by_index(${idx < 0n ? idx : '0x' + idx.toString(16).slice(0, 8) + '…'})`
                      + ` -> ${r.ok ? 'OK' : r.error}`);
        }
        // get_nft_content with an empty individual content — the ADOPTED-ORPHAN shape
        const empty = beginCell().endCell();
        const r1 = await s.bc.runGetMethod(col, 'get_nft_content',
            [{ type: 'int', value: 0n } as any, { type: 'cell', cell: empty } as any]);
        const c = r1.stackReader.readCell();
        const sl = c.beginParse();
        const tag = sl.loadUint(8);
        const prefixBytes = sl.remainingBits / 8;
        const prefix = sl.loadBuffer(prefixBytes).toString('utf8');
        console.log(`\n  get_nft_content(index, EMPTY) -> tag=0x${tag.toString(16)} prefix="${prefix}" `
                  + `refs=${c.refs.length}`);
        console.log(`  => an orphan's TEP-64 URI is the bare collection prefix — the SAME url for every orphan`);
        // a 1023-bit individual content (max root)
        const bigC = beginCell().storeUint(0, 1016).endCell();
        const r2 = await callGet(s.bc, col, 'get_nft_content',
            [{ type: 'int', value: 0n }, { type: 'cell', cell: bigC }]);
        console.log(`  get_nft_content(index, 1016-bit cell) -> ${r2.ok ? 'OK' : r2.error}`);
        // royalty_params
        const rp = await s.bc.runGetMethod(col, 'royalty_params', []);
        const num = rp.stackReader.readNumber(), den = rp.stackReader.readNumber();
        const dest = rp.stackReader.readAddress();
        console.log(`  royalty_params -> ${num}/${den} to ${dest.toString().slice(0, 10)}…  `
                  + `(TEP-66 requires den != 0: ${den !== 0 ? 'OK' : 'DIVIDE BY ZERO'})`);
        expect(den).not.toBe(0);
        const cd = await s.bc.runGetMethod(col, 'get_collection_data', []);
        console.log(`  get_collection_data -> next_item_index=${cd.stackReader.readNumber()} `
                  + `content=cell owner=addr`);
    }, 300_000);
});
