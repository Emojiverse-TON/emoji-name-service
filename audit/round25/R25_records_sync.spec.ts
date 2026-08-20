// R25 — RECORDS AND OWNERSHIP SYNC.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, Dictionary } from '@ton/core';
import {
    stack, register, GRAM, exitOrRefusal, conformantTransfer,
    recordCountOf, balanceOf, g, CATEGORY_WALLET, wireCollection, dnsresolveRaw, callGet,
} from '../round18/item/_r18';
import { itemSetRecordBody, mintBody, resyncOwnerBody } from '../../wrappers/EmojiNft';
import { regNameHash, uriSuffixCell, adoptItemBody, pushTermBody } from '../../wrappers/EmojiRegistrarV4';

const NAME_A = '\u{1F680}\u{1F319}';
const CAT_NEXT_RESOLVER =
    BigInt('0x' + require('crypto').createHash('sha256').update('dns_next_resolver').digest('hex'));
const MAXCAT = (1n << 256n) - 1n;

/** the wallet-family `change_dns_record#4eb1f0f9` body every real client builds */
function changeDnsBody(key: bigint, value: Cell | null, queryId = 0n): Cell {
    const b = beginCell().storeUint(0x4eb1f0f9, 32).storeUint(queryId, 64).storeUint(key, 256);
    if (value) b.storeRef(value);
    return b.endCell();
}
const rec = (bits: number, tag = 0x9fd3) => {
    if (bits === 0) return beginCell().endCell();
    if (bits < 16) return beginCell().storeUint(0, bits).endCell();
    return beginCell().storeUint(tag, 16).storeUint(0, bits - 16).endCell();
};

describe('R25-M — the record guards, reached through BOTH opcodes', () => {
    it('floor, category 0, dns_next_resolver, the count cap, and a 2^256-1 category', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('r25m');
        const bob = await s.bc.treasury('r25mb');
        const { item } = await register(s, NAME_A, 2, alice);
        const send = (body: Cell, from = alice, v = '0.05') =>
            from.send({ to: item, value: GRAM(v), body }).then(r => exitOrRefusal(r, item));

        const table: [string, number, number][] = [];
        const both = async (label: string, cat: bigint, value: Cell | null) => {
            const a = await send(itemSetRecordBody({ category: cat, record: value }));
            const b = await send(changeDnsBody(cat, value));
            table.push([label, a, b]);
        };
        await both('record 0 bits (R23-9)', 0x1001n, rec(0));
        await both('record 8 bits', 0x1002n, rec(8));
        await both('record 15 bits', 0x1003n, beginCell().storeUint(0, 15).endCell());
        await both('record 16 bits (the floor)', 0x1004n, rec(16));
        await both('category 0, WITH a value', 0n, rec(16));
        await both('category 0, NO value (delete)', 0n, null);
        await both('dns_next_resolver category', CAT_NEXT_RESOLVER, rec(16));
        await both('dns_next_resolver, delete', CAT_NEXT_RESOLVER, null);
        await both('category 2^256-1', MAXCAT, rec(272));
        await both('record 1024 bits (over MAX_RECORD_BITS)', 0x1005n,
                   beginCell().storeUint(0, 1023).storeRef(beginCell().endCell()).endCell());
        console.log(`\n  case                                     SetRecord(0x7e5a9c02)  change_dns_record(0x4eb1f0f9)`);
        for (const [l, a, b] of table) {
            console.log(`  ${l.padEnd(40)} ${String(a).padStart(10)}   ${String(b).padStart(22)}`
                      + `${a !== b ? '   <-- THE TWO DOORS DISAGREE' : ''}`);
        }
        // the two doors must agree on every guard, which is the whole point of
        // applyRecordWrite being one function
        for (const [l, a, b] of table) {
            if (l.startsWith('category 0, NO value')) continue;   // 477 vs 417 by design (R20-4)
            expect(a, `${l}: SetRecord and change_dns_record disagree`).toBe(b);
        }
        console.log(`\n  recordCount after the sweep: ${await recordCountOf(s.bc, item)}`);

        // a 2^256-1 category must round-trip through dnsresolve
        const dr = await dnsresolveRaw(s.bc, item, Buffer.from([0]), MAXCAT);
        console.log(`  dnsresolve(cat 2^256-1) -> bits=${dr.bits} kind=${dr.kind}`);
        expect(dr.kind).toBe('VmStkCell');

        // non-owner is refused on both doors
        const n1 = await send(itemSetRecordBody({ category: 0x2001n, record: rec(16) }), bob);
        const n2 = await send(changeDnsBody(0x2002n, rec(16)), bob);
        console.log(`  non-owner: SetRecord ${n1}, change_dns_record ${n2}`);
        expect(n1).toBe(401); expect(n2).toBe(401);
    }, 900_000);

    it('recordCount can never drift from the dict: 8 writes, deletes, re-adds, overwrites', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('r25m2');
        const { item } = await register(s, NAME_A, 2, alice);
        const cats = [...Array(9)].map((_, i) => BigInt(0x5000 + i));
        const send = (body: Cell) => alice.send({ to: item, value: GRAM('0.05'), body })
            .then(r => exitOrRefusal(r, item));
        const dictSize = async () => {
            const r = await s.bc.runGetMethod(item, 'get_records', []);
            r.stackReader.readNumber();
            const c = r.stackReader.readCellOpt();
            if (!c) return 0;
            // the RAW dict root, read as a reader would: Hashmap 256 -> ^DNSRecord
            const d = Dictionary.loadDirect(Dictionary.Keys.BigUint(256),
                Dictionary.Values.Cell(), c);
            return d.size;
        };
        const check = async (where: string) => {
            const rc = await recordCountOf(s.bc, item);
            const ds = await dictSize();
            console.log(`  ${where.padEnd(46)} recordCount=${rc}  dict leaves=${ds}`);
            expect(rc, `${where}: recordCount drifted from the dict`).toBe(ds);
        };
        for (let i = 0; i < 8; i++) expect(await send(itemSetRecordBody({ category: cats[i], record: rec(64) }))).toBe(0);
        await check('8 written');
        expect(await send(itemSetRecordBody({ category: cats[8], record: rec(64) }))).toBe(407);
        await check('9th refused (407)');
        expect(await send(itemSetRecordBody({ category: cats[0], record: rec(128) }))).toBe(0);
        await check('overwrite of an existing category');
        expect(await send(changeDnsBody(cats[1], null))).toBe(0);
        await check('delete via change_dns_record');
        expect(await send(changeDnsBody(cats[1], null))).toBe(0);
        await check('delete of a category that is already gone');
        expect(await send(itemSetRecordBody({ category: cats[8], record: rec(64) }))).toBe(0);
        await check('re-add into the freed slot');
        for (const c of cats) await send(changeDnsBody(c, null));
        await check('all deleted');
        const gr = await s.bc.runGetMethod(item, 'get_records', []);
        gr.stackReader.readNumber();
        console.log(`  records dict after deleting the last entry: `
                  + `${gr.stackReader.readCellOpt() === null ? 'null (correct)' : 'NON-NULL EMPTY ROOT'}`);
        const dr = await dnsresolveRaw(s.bc, item, Buffer.from([0]), 0n);
        console.log(`  dnsresolve(cat 0) with an empty set -> bits=${dr.bits} kind=${dr.kind}`
                  + `  (must be VmStkNull, never an empty cell)`);
        expect(dr.kind).toBe('VmStkNull');
    }, 900_000);
});

describe('R25-N — ownership sync: can the item and the registrar disagree permanently?', () => {
    it('R23-5 — a PushTerm aimed at a different issuance leaves the stale item lapsed', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('r25n_a');
        const bob = await s.bc.treasury('r25n_b');
        const { h, item } = await register(s, NAME_A, 2, alice, 1);
        await alice.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: rec(272) }) });
        // rotate the minter away so the next mint cannot land, then lapse and re-sell
        const { setMinterBody, applyMinterBody } = await import('../../wrappers/EmojiNft');
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(s.admin.address) });
        s.bc.now! += 172800 + 10;
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: applyMinterBody() });
        s.bc.now! += 365 * 24 * 3600 + 90 * 24 * 3600 + 10;
        const { r: r2 } = await register(s, NAME_A, 2, bob, 1);
        console.log(`\n  bob re-registers after grace: registrar exit ${exitOrRefusal(r2, s.registrar)}`);
        const nr0 = await s.bc.runGetMethod(item, 'get_name_record', []);
        console.log(`  stale item: expiresAt=${nr0.stackReader.readNumber()} withinGrace=`
            + `${(nr0.stackReader.readBoolean(), nr0.stackReader.readBoolean())}`);
        // restore the minter and fire the permissionless PushTerm
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(s.registrar) });
        s.bc.now! += 172800 + 10;
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: applyMinterBody() });
        const pt = await bob.send({ to: s.registrar, value: GRAM('0.2'), body: pushTermBody(h) });
        console.log(`  PushTerm exit ${exitOrRefusal(pt, s.registrar)}`);
        const nr = await s.bc.runGetMethod(item, 'get_name_record', []);
        const exp = nr.stackReader.readNumber(); nr.stackReader.readBoolean();
        const wg = nr.stackReader.readBoolean();
        const nd = await s.bc.runGetMethod(item, 'get_nft_data', []);
        nd.stackReader.readBoolean(); nd.stackReader.readBigNumber(); nd.stackReader.readAddress();
        const owner = nd.stackReader.readAddress();
        console.log(`  after PushTerm: item owner=${owner.equals(alice.address) ? 'ALICE (stale)' : 'bob'}`
                  + ` withinGrace=${wg} recordCount=${await recordCountOf(s.bc, item)}`);
        expect(wg, 'R23-5 regression: the stale item was re-armed').toBe(false);
        // alice must NOT be able to sell it
        const sale = await alice.send({ to: item, value: GRAM('0.1'),
            body: conformantTransfer(bob.address, alice.address) });
        console.log(`  alice tries to sell the stale item: exit ${exitOrRefusal(sale, item)} (expect 410)`);
        expect(exitOrRefusal(sale, item)).toBe(410);
        // ...and AdoptItem is the repair
        const ad = await bob.send({ to: s.registrar, value: GRAM('0.5'), body: adoptItemBody(h) });
        console.log(`  AdoptItem exit ${exitOrRefusal(ad, s.registrar)}`);
        const nd2 = await s.bc.runGetMethod(item, 'get_nft_data', []);
        nd2.stackReader.readBoolean(); nd2.stackReader.readBigNumber(); nd2.stackReader.readAddress();
        console.log(`  item owner after adopt: `
                  + `${nd2.stackReader.readAddress().equals(bob.address) ? 'BOB (healed)' : 'still stale'}`);
    }, 900_000);

    it('a RESERVED admin seed that AdoptItem later re-owns is non-transferable for the new owner', async () => {
        // adopt deliberately leaves `isReserved` untouched (it has no truthful
        // source for it). AskTransfer throws 403 on a reserved item. So if the
        // divergence being repaired sits on an item an admin seeded as reserved,
        // the repair hands the registry's owner an asset they cannot move.
        const s = await stack(false);                 // registrar unwired: the mint will not land
        const alice = await s.bc.treasury('r25n2');
        const bob = await s.bc.treasury('r25n2b');
        const h = regNameHash(NAME_A);
        await s.admin.send({ to: s.collection, value: GRAM('0.6'),
            body: mintBody({ nameHash: h, owner: s.admin.address, expiresAt: 0, isReserved: true,
                             emojiCount: 2, syncNonce: 0, individualContent: uriSuffixCell(NAME_A) }) });
        const item = s.itemAddr(h);
        const { r } = await register(s, NAME_A, 2, alice, 1);
        console.log(`\n  alice registers the same name at the registrar: exit `
                  + `${exitOrRefusal(r, s.registrar)} (collection unwired, so no mint)`);
        await wireCollection(s);
        const ad = await alice.send({ to: s.registrar, value: GRAM('0.5'), body: adoptItemBody(h) });
        console.log(`  AdoptItem exit ${exitOrRefusal(ad, s.registrar)}`);
        const nd = await s.bc.runGetMethod(item, 'get_nft_data', []);
        nd.stackReader.readBoolean(); nd.stackReader.readBigNumber(); nd.stackReader.readAddress();
        const owner = nd.stackReader.readAddress();
        const nr = await s.bc.runGetMethod(item, 'get_name_record', []);
        nr.stackReader.readNumber();
        const reserved = nr.stackReader.readBoolean();
        console.log(`  item owner=${owner.equals(alice.address) ? 'ALICE (the registry owner)' : 'admin'}`
                  + `  isReserved=${reserved}`);
        const sale = await alice.send({ to: item, value: GRAM('0.1'),
            body: conformantTransfer(bob.address, alice.address) });
        const e = exitOrRefusal(sale, item);
        console.log(`  alice tries to sell her own registered name: exit ${e}`
                  + ` ${e === 403 ? '<-- ERR_RESERVED: she owns it, pays for it, and cannot move it' : ''}`);
        console.log(`  the registrar meanwhile: isRegistered/ownerOf name ALICE, renewable, priced`);
    }, 900_000);

    it('ResyncOwner from a nonce-0 item is dropped by F-12 and the healer gets nothing back', async () => {
        const s = await stack();
        const alice = await s.bc.treasury('r25n3');
        const healer = await s.bc.treasury('r25n3h');
        const name = '\u{1F451}';
        const h = regNameHash(name);
        await s.admin.send({ to: s.collection, value: GRAM('0.6'),
            body: mintBody({ nameHash: h, owner: alice.address, expiresAt: 0, isReserved: false,
                             emojiCount: 1, syncNonce: 0, individualContent: uriSuffixCell(name) }) });
        const item = s.itemAddr(h);
        const regBefore = await balanceOf(s.bc, s.registrar);
        const hBefore = (await s.bc.getContract(healer.address)).balance;
        const r = await healer.send({ to: item, value: GRAM('0.1'), body: resyncOwnerBody() });
        const hAfter = (await s.bc.getContract(healer.address)).balance;
        const regAfter = await balanceOf(s.bc, s.registrar);
        console.log(`\n  ResyncOwner on a nonce-0 item: item exit ${exitOrRefusal(r, item)}`);
        console.log(`  healer paid ${g(hBefore - hAfter)}, registrar banked ${g(regAfter - regBefore)}`);
        const own = await callGet(s.bc, s.registrar, 'ownerOf', [{ type: 'int', value: h }]);
        console.log(`  registrar ownerOf(name) -> `
                  + `${own.ok ? (own.value!.stackReader.readAddressOpt() ?? 'null (never registered)') : own.error}`);
        console.log(`  => the heal is silently a no-op: F-12 drops nonce 0, no bounce, no refund, no signal`);
    }, 900_000);
});
