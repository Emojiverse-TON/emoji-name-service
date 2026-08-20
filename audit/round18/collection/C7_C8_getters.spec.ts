// R18-C7/C8 — the read surface. VERIFICATION, NOT CHANGE.
//
//   C7 (tonapi #12) — `get_collection_data()` returns (-1, cell, address),
//        non-nullable, next_item_index = -1 for a non-sequential namespace. That
//        is exactly what `.ton` and `vipx.ton` ship, and a working zero-arg
//        `get_collection_data` is the ENTIRE requirement for `nft_collection`
//        interface detection. G1-G2 pin it so a later round cannot "tidy" it.
//        G3 is the wider sweep the brief asked for: which get methods can put a
//        TVM `null` on the stack, and does it matter.
//
//   C8 (tonapi #13) — `get_nft_address_by_index(index)` must equal the item's own
//        address for the index each item reports. That single round-trip is the
//        whole of tonapi's `verified` flag, and `verified` also gates the
//        `whitelist` trust upgrade. G4-G6 prove it across the index space,
//        including sha256-sized values, and G6 closes the loop through the item's
//        OWN reported index rather than the one the test happens to know.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, contractAddress } from '@ton/core';
import {
    deployStack, GRAM, YEAR, ITEM_CODE, N, Stack,
    exitOf, itemData, uriSuffixCell, regNameHash, accType,
} from './_r18';

describe('R18-C7/C8 — collection read surface', () => {
    let s: Stack & { admin: any };
    let alice: any;

    beforeAll(async () => {
        s = await deployStack();
        alice = await s.bc.treasury('alice');
    });

    it('G1 — get_collection_data is zero-arg, three-value, and next_item_index is -1', async () => {
        const r = await s.bc.runGetMethod(s.collection, 'get_collection_data', []);
        expect(r.exitCode).toBe(0);
        const st = r.stackReader;
        const next = st.readBigNumber();
        const content = st.readCell();
        const owner = st.readAddress();
        console.log(`[G1] get_collection_data -> next_item_index ${next}, content ${content.bits.length} bits, ` +
            `owner ${owner.toString().slice(0, 12)}… (wc ${owner.workChain})`);
        expect(next).toBe(-1n);
        expect(owner.toString()).toBe(s.admin.address.toString());
        // the three-item stack shape is the interface probe itself: a reader that
        // pops three values and reads the third as an address must not see a null.
        expect(r.stack.length).toBe(3);
    });

    it('G2 — the TEP-surfaced getters return NON-NULLABLE addresses (no TVM null on any standard path)', async () => {
        // The four methods a wallet / indexer / marketplace actually calls.
        const cd = await s.bc.runGetMethod(s.collection, 'get_collection_data', []);
        cd.stackReader.readBigNumber(); cd.stackReader.readCell();
        expect(() => cd.stackReader.readAddress()).not.toThrow();

        const rp = await s.bc.runGetMethod(s.collection, 'royalty_params', []);
        rp.stackReader.readNumber(); rp.stackReader.readNumber();
        expect(() => rp.stackReader.readAddress()).not.toThrow();

        const ai = await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
            [{ type: 'int', value: 12345n } as any]);
        expect(() => ai.stackReader.readAddress()).not.toThrow();

        const mi = await s.bc.runGetMethod(s.collection, 'minter', []);
        expect(() => mi.stackReader.readAddress()).not.toThrow();
        console.log('[G2] get_collection_data / royalty_params / get_nft_address_by_index / minter: ' +
            'all four return a readable address, none can be null');
    });

    it('G3 — AUDIT: the optional-address returns are all PROJECT-SPECIFIC, and readAddressOpt handles them', async () => {
        // Nothing is staged, so every optional field below is at its null. The
        // question the brief asked is whether that null is a TVM null (which a
        // strict `readAddress()` throws on) and whether any STANDARD reader ever
        // sees it. Measured: it is a TVM null, and no standard reader sees one —
        // these four methods exist for this repo's own wrappers and for an operator
        // watching a 48h timelock, and @ton/core's readAddressOpt decodes them.
        const probes: [string, number][] = [
            ['handover_dns', 1],        // (address, address?, int)
            ['collection_resolver', 1], // (address, address?, int)
            ['handover_royalty', 2],    // (int, int, address?, int)
            ['handover', 1],            // (address, address?, int, address, address?, int, bool)
        ];
        for (const [m, optAt] of probes) {
            const r = await s.bc.runGetMethod(s.collection, m, []);
            expect(r.exitCode).toBe(0);
            const items = r.stack.length;
            const types: string[] = [];
            const rd = r.stackReader;
            for (let i = 0; i < items; i++) types.push((rd.pop() as any).type);
            console.log(`[G3] ${m}() -> [${types.join(', ')}]  (optional address at index ${optAt})`);
            expect(types[optAt]).toBe('null');
        }
        // and the decode a caller actually performs works on every one of them
        const cr = await s.bc.runGetMethod(s.collection, 'collection_resolver', []);
        cr.stackReader.readAddress();
        expect(cr.stackReader.readAddressOpt()).toBeNull();
        const hr = await s.bc.runGetMethod(s.collection, 'handover_royalty', []);
        hr.stackReader.readNumber(); hr.stackReader.readNumber();
        expect(hr.stackReader.readAddressOpt()).toBeNull();
        console.log('[G3] VERDICT: no change. The stdlib\'s own note on createAddressNone says to use ' +
            'it for EXTERNAL addresses and `address?` + null for "internal or none"; no contract in ' +
            'this repo uses any_address; and swapping these four would be an ABI change on getters ' +
            'no standard reader calls.');
    });

    it('G3b — a STAGED optional address reads back as a real address (the null is absence, not breakage)', async () => {
        const bob = await s.bc.treasury('bob');
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: N.lockHandoverBody() });
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: N.setResolverBody(bob.address) });
        const r = await s.bc.runGetMethod(s.collection, 'collection_resolver', []);
        r.stackReader.readAddress();
        const pending = r.stackReader.readAddressOpt();
        console.log(`[G3b] collection_resolver after SetResolver -> pending ${pending?.toString().slice(0, 12)}…`);
        expect(pending!.toString()).toBe(bob.address.toString());
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: N.cancelResolverBody() });
    });

    it('G4 — C8: get_nft_address_by_index round-trips across the whole index space', async () => {
        const idx: [string, bigint][] = [
            ['0', 0n],
            ['1', 1n],
            ['2^31', 1n << 31n],
            ['2^63 - 1', (1n << 63n) - 1n],
            ['2^128', 1n << 128n],
            ['2^255', 1n << 255n],
            ['2^256 - 1 (max uint256)', (1n << 256n) - 1n],
        ];
        for (const nm of ['\u{1F680}', '\u{1F680}\u{1F319}', '\u{1F600}\u{1F601}\u{1F602}\u{1F603}',
                          '0️⃣', '\u{1F1FA}\u{1F1F8}']) {
            idx.push([`sha256(${nm})`, regNameHash(nm)]);
        }
        for (const [label, i] of idx) {
            const r = await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
                [{ type: 'int', value: i } as any]);
            expect(r.exitCode, label).toBe(0);
            const got = r.stackReader.readAddress();
            const want = N.itemAddress(ITEM_CODE(), i, s.collection);
            expect(got.toString(), label).toBe(want.toString());
            expect(got.workChain, label).toBe(0);
            console.log(`[G4] index ${label.padEnd(24)} -> ${got.toString().slice(0, 16)}…  match=true`);
        }
    });

    it('G5 — C8: the address the getter names is the address the item is DEPLOYED at', async () => {
        for (const nm of ['\u{1F680}\u{1F319}', '\u{1F947}\u{1F308}', '\u{1F31F}']) {
            const h = regNameHash(nm);
            const m = await s.admin.send({ to: s.collection, value: GRAM('0.3'),
                body: N.mintBody({ nameHash: h, owner: alice.address, expiresAt: s.bc.now! + YEAR,
                    isReserved: false, emojiCount: 2, individualContent: uriSuffixCell(nm) }) });
            expect(exitOf(m, s.collection)).toBe(0);
            const r = await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
                [{ type: 'int', value: h } as any]);
            const named = r.stackReader.readAddress();
            console.log(`[G5] ${nm}: getter -> ${named.toString().slice(0, 16)}…, ` +
                `account there = ${await accType(s.bc, named)}`);
            expect(await accType(s.bc, named)).toBe('active');
            const d = await itemData(s.bc, named);
            expect(d.collection.toString()).toBe(s.collection.toString());
            expect(d.index).toBe(h);
        }
    });

    it('G6 — C8: the tonapi `verified` loop closed the way tonapi closes it', async () => {
        // tonapi reads the ITEM's own index, asks the COLLECTION for the address of
        // that index, and compares it with the address it fetched the item from. If
        // that ever drifts, `verified` goes false and the whitelist trust upgrade
        // with it. Driven here from the item's reported index, not the test's.
        for (const nm of ['\u{1F680}\u{1F319}', '\u{1F947}\u{1F308}', '\u{1F31F}']) {
            const at = N.itemAddress(ITEM_CODE(), regNameHash(nm), s.collection);
            const d = await itemData(s.bc, at);                     // 1. item -> its index + collection
            const r = await s.bc.runGetMethod(d.collection, 'get_nft_address_by_index',
                [{ type: 'int', value: d.index } as any]);           // 2. collection -> address of that index
            const back = r.stackReader.readAddress();
            const verified = back.toString() === at.toString();      // 3. compare
            console.log(`[G6] ${nm}: item.index ${d.index.toString(16).slice(0, 12)}… -> ` +
                `${back.toString().slice(0, 16)}…  verified=${verified}`);
            expect(verified).toBe(true);
        }
    });

    it('G7 — the derivation is pure: same index + same collection => same address, twice', async () => {
        // A drift here is the only way G4-G6 could pass today and fail later, so it
        // is pinned against the wrapper's independent derivation as well as itself.
        const h = regNameHash('\u{1F680}\u{1F319}');
        const a = (await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
            [{ type: 'int', value: h } as any])).stackReader.readAddress();
        const b = (await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
            [{ type: 'int', value: h } as any])).stackReader.readAddress();
        const c = contractAddress(0, { code: ITEM_CODE(), data: N.itemInitStateCell(h, s.collection) });
        expect(a.toString()).toBe(b.toString());
        expect(a.toString()).toBe(c.toString());
        console.log(`[G7] chain, chain again, and an off-chain re-derivation all agree: ${a.toString()}`);
    });
});
