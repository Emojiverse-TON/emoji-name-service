/**
 * R30/S4 — THE STATES AN EXPLORER ACTUALLY SPENDS ITS TIME ON.
 *
 * Explorers do not mostly look at healthy minted NFTs. They probe derived
 * addresses that were never deployed, accounts that received value but no
 * state-init, collections with no items yet, and they run EVERY detector
 * against EVERY account. This file covers those.
 *
 * Reference points, from source:
 *   Tokens.cpp:184  `if (code_cell_.is_null() || data_cell_.is_null())` — an
 *                   account with no code (uninit, or FROZEN after the storage
 *                   debt eats the balance) is rejected before any get-method.
 *   Tokens.cpp:190  the type gate; a THROW is "get_nft_data failed".
 *   InterfacesDetector.h:57-67 — a detector that errors just doesn't add an
 *                   interface; it never aborts the others. So a contract that
 *                   throws on the WRONG getter is invisible, not fatal.
 *   tongo abi/inspect.go:172-181 — same shape: `if err != nil { continue }`,
 *                   unless it is a liteclient transport error, which aborts the
 *                   whole inspection of that account.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { Blockchain, internal } from '@ton/sandbox';
import { build19, C19, GRAM, ITEM_CODE } from '../../round19/conformance/_c19';
import { deployStack } from '../../../tests/_fixture';
import { itemAddress, itemInitStateCell } from '../../../wrappers/EmojiNft';
import { regNameHash } from '../../../wrappers/EmojiRegistrarV4';
import {
    workerNftItem, workerNftCollection, get, TONGO_GATES, tongoGate, log, row, short,
} from './_scan';

let c: C19;
beforeAll(async () => { c = await build19(); }, 900_000);

describe('R30/S4 — failure shapes', () => {

    it('S4-1 — a NEVER-DEPLOYED item address: the answer is "no account", not a bad shape', async () => {
        const h = regNameHash('🦖🦕');
        const addr = itemAddress(ITEM_CODE(), h, c.s.collection);
        const r = await workerNftItem(c.bc, addr);
        const raw = await get(c.bc, addr, 'get_nft_data');
        log();
        log(`  derived address   ${short(addr)}`);
        log(`  get_nft_data      ${raw.error}`);
        log(`  worker verdict    detected=${r.detected}  stage=${r.stage}`);
        log();
        log('  On a real node this is liteServer.runSmcMethod exit_code -256 /');
        log('  tongo liteapi/client.go:535 ErrAccountNotFound, and in ton-index-worker');
        log('  the account never enters the scanner at all (it is not in the shard');
        log('  accounts dict). Nothing to display, nothing to get wrong. This is the');
        log('  CORRECT outcome for an unregistered name and it is what every client');
        log('  that computes an item address speculatively will see.');
        expect(r.detected).toBe(false);
        expect(r.stage).toBe('get_nft_data');
    });

    it('S4-2 — an address that received value but no state-init', async () => {
        // Someone sends TON to the computed address of a name they intend to buy.
        // The account exists with a balance and NO code. This is common enough
        // that toncenter has a dedicated branch for it.
        const h = regNameHash('🛸👽');
        const addr = itemAddress(ITEM_CODE(), h, c.s.collection);
        await c.bc.sendMessage(internal({
            from: c.stranger.address, to: addr, value: GRAM('0.5'),
            body: beginCell().endCell(), bounce: false,
        }));
        const st = await c.bc.getContract(addr);
        const r = await workerNftItem(c.bc, addr);
        log();
        log(`  account state     ${st.accountState?.type ?? 'none'}`);
        log(`  balance           ${st.balance}`);
        log(`  worker verdict    detected=${r.detected}  stage=${r.stage}  (${r.error})`);
        log();
        log('  Tokens.cpp:184 rejects it on `code_cell_.is_null()` before running');
        log('  anything, so toncenter stores no nft_items row and the address renders');
        log('  as a plain wallet with a balance. Correct.');
        expect(r.detected).toBe(false);
    });

    it('S4-3 — a FRESH collection, before the first mint, still indexes', async () => {
        const s = await deployStack({ withResolver: false });
        const r = await workerNftCollection(s.bc, s.collection);
        log();
        log(`  detected           ${r.detected}`);
        log(`  next_item_index    ${r.next_item_index}`);
        log(`  owner_address      ${short(r.owner_address)}`);
        log(`  collection_content ${JSON.stringify(r.collection_content)}`);
        log();
        log('  A collection with zero items is the state every collection is in for');
        log('  its first block, and it is the state an explorer sees when the deploy');
        log('  lands. get_collection_data does not touch item state, so nothing here');
        log('  depends on a mint having happened.');
        expect(r.detected).toBe(true);
        expect(r.next_item_index).toBe(-1n);
        expect(r.collection_content!.uri).toContain('http');
    });

    it('S4-4 — cross-probing: no contract of ours is mistaken for another interface', async () => {
        // InterfacesDetector runs EVERY detector on EVERY account. A collection
        // that accidentally satisfied DecodeGetNftDataResult, or a registrar that
        // satisfied DecodeGetCollectionDataResult, would be filed under the wrong
        // type and rendered with the wrong page.
        const targets: [string, Address][] = [
            ['collection', c.s.collection],
            ['item', c.states.minted.addr],
            ['registrar', c.s.registrar],
        ];
        const probes = ['get_nft_data', 'get_collection_data', 'royalty_params',
                        'get_domain', 'get_full_domain'];
        log();
        log('  ' + row(['contract', ...probes], [12, 13, 20, 15, 11, 16]));
        log('  ' + '-'.repeat(92));
        for (const [name, addr] of targets) {
            const cells: string[] = [name];
            for (const p of probes) {
                const r = await get(c.bc, addr, p);
                const v = tongoGate(TONGO_GATES[p], r.kinds);
                cells.push(!r.ok ? 'absent' : v.ok ? 'DECODES' : 'wrong shape');
            }
            log('  ' + row(cells, [12, 13, 20, 15, 11, 16]));
        }
        log();
        log('  Reading down the columns: exactly one contract answers get_nft_data');
        log('  (the item) and exactly one answers get_collection_data + royalty_params');
        log('  (the collection). The registrar answers none of them, so it is filed as');
        log('  an unknown contract rather than a broken NFT — which is what we want:');
        log('  a registrar that half-decoded as an NFT collection would get an NFT');
        log('  collection page with no items.');
        const colNft = await get(c.bc, c.s.collection, 'get_nft_data');
        const itemCol = await get(c.bc, c.states.minted.addr, 'get_collection_data');
        const regAny = await get(c.bc, c.s.registrar, 'get_nft_data');
        expect(colNft.ok).toBe(false);
        expect(itemCol.ok).toBe(false);
        expect(regAny.ok).toBe(false);
    });

    it('S4-5 — the item never returns a TVM null in a TEP-62 slot, in any of nine states', async () => {
        // R17-1/R18's original defect, re-checked from the indexer side. A null
        // in slot 3 or 4 is `nft owner address parsing failed` in toncenter
        // (Tokens.cpp:223) and `invalid stack format` in tongo (get_methods.go:4802):
        // in both cases the item vanishes from the index.
        log();
        log('  ' + row(['state', 'slot0 init', 'slot1 index', 'slot2 coll', 'slot3 owner', 'slot4 content'],
                       [12, 12, 13, 12, 14, 14]));
        for (const id of c.order) {
            const r = await get(c.bc, c.states[id].addr, 'get_nft_data');
            expect(r.ok, id).toBe(true);
            log('  ' + row([id, ...r.kinds!.map((k) => k.replace('VmStk', ''))], [12, 12, 13, 12, 14, 14]));
            expect(r.kinds!.includes('VmStkNull'), `${id} has a null in get_nft_data`).toBe(false);
        }
    });

    it('S4-6 — a get-method that throws removes only itself, not the account', async () => {
        // Proof of the InterfacesDetector.h:57-67 / inspect.go:176-180 semantics
        // against our own surface: get_nft_address_by_index(-1) throws, and the
        // collection is still fully detected.
        const bad = await get(c.bc, c.s.collection, 'get_nft_address_by_index',
            [{ type: 'int', value: -1n } as any]);
        const col = await workerNftCollection(c.bc, c.s.collection);
        log();
        log(`  get_nft_address_by_index(-1)   exit ${bad.exit}  (${bad.error})`);
        log(`  collection still detected?     ${col.detected}`);
        log();
        log('  tongo abi/inspect.go:176 `if err != nil { ... continue }` and');
        log('  InterfacesDetector.h:65 `promise.set_value(td::Unit())` on error mean a');
        log('  throwing getter costs you that getter and nothing else. The one');
        log('  exception is inspect.go:177 `if liteclient.IsClientError(err) { return');
        log('  nil, err }` — a TRANSPORT error aborts the whole account. Out-of-gas');
        log('  is not a transport error; it comes back as exit_code != 0 in a');
        log('  successful liteserver response.');
        expect(bad.ok).toBe(false);
        expect(col.detected).toBe(true);
    });

    it('S4-7 — mid-transfer: owner moves atomically, and the out-of-sync item still indexes', async () => {
        // TON has no persistent "mid-transfer" item state: ownership changes in
        // the one transaction that handles op 0x5fcc3d14. What DOES persist is
        // the item being ahead of the registrar's registry until the SyncOwner
        // leg lands. Explorers read the ITEM, so they see the new owner
        // immediately; anything reading the registrar sees the old one.
        const st = c.states.transferred;
        const item = await workerNftItem(c.bc, st.addr);
        const reg = await get(c.bc, c.s.registrar, 'ownerOf', [{ type: 'int', value: st.hash } as any]);
        const regOwner = reg.ok && reg.stack![0].type === 'slice'
            ? (reg.stack![0].cell as Cell).beginParse().loadAddress() : null;
        log();
        log(`  item.get_nft_data owner    ${short(item.owner_address)}`);
        log(`  registrar.ownerOf          ${short(regOwner)}`);
        log(`  agree?                     ${item.owner_address && regOwner && item.owner_address.equals(regOwner)}`);
        log();
        log('  Both toncenter (Tokens.cpp:218) and tongo (GetNftDataResult.OwnerAddress)');
        log('  read the ITEM, so the explorer view is the authoritative one and it is');
        log('  never stale. Good: an explorer showing the registrar\'s copy could lag');
        log('  a whole sync leg behind the truth.');
        expect(item.detected).toBe(true);
        expect(item.owner_address!.equals(c.bob.address)).toBe(true);
    });
});
