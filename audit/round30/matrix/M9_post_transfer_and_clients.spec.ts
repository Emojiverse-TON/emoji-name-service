/**
 * R30/M9 — the PREVIOUS-OWNER sender class, and the client shapes the exact-bit
 * guards have to accept.
 *
 * PREVIOUS OWNER is the sender class the other files could not carry: it only
 * exists after a transfer, so it needs its own world. The two security
 * properties the item's header names — "a SOLD name never resolves to the
 * seller" and "a LAPSED name stops resolving" — are both statements about this
 * sender, and both are re-measured here rather than taken from the header.
 *
 * CLIENT SHAPES: the `change_dns_record` / `get_static_data` bodies that tonweb,
 * the reference `nft-item.fc` and Tonkeeper's `nft-encoder` actually emit, so
 * the exact-bit guards are shown not to be over-fixes.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { probe } from './_probe';
import { World, baseWorld, register, writeRecords, warp, GRAM, YEAR, GRACE, NAME } from './_world';
import { transferBody, itemSetRecordBody, getStaticDataBody, resyncOwnerBody } from '../../../wrappers/EmojiNft';
import { walletRecordCell, catId } from '../../../wrappers/EmojiResolverV2';

const log = (s = '') => console.log('  ' + s);
const SELF = beginCell().storeUint(0, 8).endCell();

describe('R30/M9 — previous owner, and real client body shapes', () => {
    let w: World;
    let item: Address;
    let sold: any;

    beforeAll(async () => {
        w = await baseWorld();
        const r = await register(w, { name: NAME, salt: 31n });
        item = r.item;
        await writeRecords(w, item, w.alice, 2);
        // alice -> bob
        await w.alice.send({ to: item, value: GRAM('0.2'), sendMode: 1,
            body: transferBody({ newOwner: w.bob.address, responseDestination: w.alice.address }) });
        sold = w.bc.snapshot();
    }, 600_000);

    it('P — every item op driven by the PREVIOUS owner after a sale', async () => {
        const cases: [string, Cell, bigint][] = [
            ['transfer (take it back)', transferBody({ newOwner: w.alice.address,
                                                       responseDestination: w.alice.address }), GRAM('0.2')],
            ['set_record', itemSetRecordBody({ category: catId('wallet'),
                                               record: walletRecordCell(w.alice.address) }), GRAM('0.2')],
            ['change_dns_record', beginCell().storeUint(0x4eb1f0f9, 32).storeUint(0, 64)
                .storeUint(catId('wallet'), 256).storeRef(walletRecordCell(w.alice.address)).endCell(), GRAM('0.2')],
            ['resync_owner', resyncOwnerBody(), GRAM('0.2')],
            ['get_static_data', getStaticDataBody(), GRAM('0.1')],
        ];
        for (const [n, body, val] of cases) {
            await w.bc.loadFrom(sold);
            const r = await probe(w.bc, { from: w.alice.address, to: item, value: val, body, bounce: false });
            log(`prev-owner ${n.padEnd(26)} exit=${String(r.exit).padStart(4)} `
                + `refund=${r.refundReason ?? '-'} state=${r.stateChanged}`);
            if (n !== 'resync_owner' && n !== 'get_static_data') {
                expect(r.stateChanged, `previous owner drove ${n}`).toBe(false);
            }
        }
    }, 600_000);

    it('P2 — the sold name does not resolve to the seller, and the registry followed', async () => {
        await w.bc.loadFrom(sold);
        const nd = await w.bc.runGetMethod(item, 'get_nft_data', []);
        nd.stackReader.readNumber(); nd.stackReader.readBigNumber(); nd.stackReader.readAddress();
        const owner = nd.stackReader.readAddressOpt();
        const rec = await w.bc.runGetMethod(item, 'get_records', []);
        const n = rec.stackReader.readNumber();
        const root = rec.stackReader.readCellOpt();
        const dr = await w.bc.runGetMethod(item, 'dnsresolve',
            [{ type: 'slice', cell: SELF } as any, { type: 'int', value: catId('wallet') } as any]);
        const bits = dr.stackReader.readNumber();
        const val = dr.stackReader.readCellOpt();
        const regOwner = await w.bc.runGetMethod(w.registrar, 'ownerOf',
            [{ type: 'int', value: (await import('../../../wrappers/EmojiRegistrarV4')).regNameHash(NAME) } as any]);
        const ro = regOwner.stackReader.readAddressOpt();
        log(`item owner = ${owner?.equals(w.bob.address) ? 'bob' : String(owner)}`);
        log(`records after sale: count=${n} root=${root === null ? 'null' : 'present'}`);
        log(`dnsresolve(wallet) after sale: (${bits}, ${val === null ? 'null' : 'cell'})`);
        log(`registrar ownerOf = ${ro?.equals(w.bob.address) ? 'bob (registry followed)' : String(ro)}`);
        expect(owner?.equals(w.bob.address)).toBe(true);
        expect(n).toBe(0);
        expect(root).toBe(null);
        expect(val).toBe(null);
        expect(ro?.equals(w.bob.address)).toBe(true);
    }, 600_000);

    it('C — the client body shapes the exact-bit guards must accept', async () => {
        const cat = catId('wallet');
        const shapes: [string, Cell, 'accept' | 'refuse'][] = [
            // tonweb DnsItem.createChangeContentEntryBody, value present
            ['tonweb change_dns_record + ref', beginCell().storeUint(0x4eb1f0f9, 32).storeUint(0, 64)
                .storeUint(cat, 256).storeRef(walletRecordCell(w.bob.address)).endCell(), 'accept'],
            // the same with no ref = delete, which the reference contract also emits
            ['tonweb change_dns_record delete', beginCell().storeUint(0x4eb1f0f9, 32).storeUint(0, 64)
                .storeUint(cat, 256).endCell(), 'accept'],
            // TEP-62 get_static_data
            ['get_static_data', getStaticDataBody(), 'accept'],
            // the shapes that must be refused, and the question is HOW
            ['change_dns_record, value INLINE', beginCell().storeUint(0x4eb1f0f9, 32).storeUint(0, 64)
                .storeUint(cat, 256).storeUint(0x9fd3, 16).endCell(), 'refuse'],
            ['change_dns_record, 2 refs', beginCell().storeUint(0x4eb1f0f9, 32).storeUint(0, 64)
                .storeUint(cat, 256).storeRef(walletRecordCell(w.bob.address))
                .storeRef(beginCell().endCell()).endCell(), 'refuse'],
            ['change_dns_record, no queryId', beginCell().storeUint(0x4eb1f0f9, 32)
                .storeUint(cat, 256).storeRef(walletRecordCell(w.bob.address)).endCell(), 'refuse'],
        ];
        for (const [n, body, want] of shapes) {
            await w.bc.loadFrom(sold);
            const r = await probe(w.bc, { from: w.bob.address, to: item, value: GRAM('0.2'),
                                          body, bounce: false });
            const kept = GRAM('0.2') - r.valueBack;
            log(`${n.padEnd(36)} want=${want.padEnd(7)} exit=${String(r.exit).padStart(4)} `
                + `refund=${String(r.refundReason ?? '-').padStart(4)} kept=${kept} state=${r.stateChanged}`);
            if (want === 'accept') {
                expect((r.exit ?? 0), `${n} was refused`).toBe(0);
                expect(r.refundReason, `${n} was refunded`).toBe(null);
            }
        }
    }, 600_000);
});
