/**
 * R30/M5 — THE NON-OP INBOUND SHAPES, AND THE COLLECTION / RESOLVER STATE AXES.
 *
 * The shapes every handler forgets, driven at all four contracts:
 *   empty body (0 bits) · op-only · `op == 0` text comment · unknown op ·
 *   a BOUNCED message · a bounced message carrying a real op ·
 *   `RejectedRefund` (0x7e3a11c5) arriving as an inbound op.
 *
 * The last one is not decoration. `refundAndStop` answers an unparseable body
 * with a `RejectedRefund`, and every one of these four contracts treats an
 * unknown op the same way — so two of them pointed at each other is a loop. The
 * REGISTRAR is explicitly written not to play (`opU != OP_REJECTED_REFUND`, plus
 * a `peerLoops` allowance for the collection). Nothing in the item, the
 * collection or the resolver has that guard, and this measures what happens.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { internal } from '@ton/sandbox';
import { ops, buildBody } from './_inventory';
import { probe, EMPTY_BODY, COMMENT, UNKNOWN_OP, OP_REJECTED_REFUND } from './_probe';
import { World, baseWorld, register, GRAM, NAME } from './_world';
import {
    lockHandoverBody, changeAdminBody, setMinterBody, setResolverBody, setContentBody,
    setRoyaltyBody, applyMinterBody, applyResolverBody, applyContentBody, applyRoyaltyBody,
    acceptAdminBody, cancelAdminBody, cancelMinterBody, cancelResolverBody, cancelContentBody,
    cancelRoyaltyBody, uriPrefixCell, offchainContentCell, announceMinterBody,
    getRoyaltyParamsBody, COLLECTION_HANDOVER_TIMELOCK,
} from '../../../wrappers/EmojiNft';
import {
    setRecordBody, syncNameOwnerBody, deleteNameBody, updateNameExpiryBody,
    resolverChangeAdminBody, setResolverRegistrarBody, resolverLockHandoverBody,
    walletRecordCell, catId,
} from '../../../wrappers/EmojiResolverV2';

const log = (s = '') => console.log('  ' + s);

describe('R30/M5 — non-op inbound shapes + collection/resolver state axes', () => {
    let w: World;
    let snap: any;
    let item: Address;

    beforeAll(async () => {
        w = await baseWorld();
        const r = await register(w);
        item = r.item;
        snap = w.bc.snapshot();
    }, 600_000);

    it('A — the six non-op shapes at all four contracts, bounceable and not', async () => {
        const targets: [string, Address][] = [
            ['registrar', w.registrar], ['collection', w.collection],
            ['item', item], ['resolver', w.resolver],
        ];
        const shapes: [string, Cell, boolean][] = [
            ['empty body', EMPTY_BODY, false],
            ['op only 32b', beginCell().storeUint(0x11, 32).endCell(), false],
            ['comment op0', COMMENT('gm'), false],
            ['unknown op', UNKNOWN_OP, false],
            ['RejectedRefund inbound', beginCell().storeUint(OP_REJECTED_REFUND, 32)
                .storeUint(0, 64).storeUint(468, 32).endCell(), false],
            ['BOUNCED empty', EMPTY_BODY, true],
            ['BOUNCED w/ op', beginCell().storeUint(0xffffffff, 32).storeUint(0x11, 32).endCell(), true],
        ];
        for (const [tn, to] of targets) {
            log(''); log(`### ${tn}`);
            for (const [sn, body, bounced] of shapes) {
                await w.bc.loadFrom(snap);
                const r = await probe(w.bc, { from: w.mallory.address, to, value: GRAM('0.4'),
                                              body, bounce: false, bounced });
                log(`  ${sn.padEnd(24)} exit=${String(r.exit).padStart(5)} `
                    + `refund=${String(r.refundReason ?? '-').padStart(5)} kept=${GRAM('0.4') - r.valueBack} `
                    + `out=${r.out.length}${r.stateChanged ? ' STATE' : ''}`);
                // a bounced message must never move storage or emit anything
                if (bounced) {
                    expect(r.stateChanged, `${tn}: bounced message wrote storage`).toBe(false);
                    expect(r.out.length, `${tn}: bounced message emitted a reply`).toBe(0);
                }
            }
        }
    }, 900_000);

    it('B — RejectedRefund loop: what happens when two peers each refund the other', async () => {
        // Drive the item to emit a RejectedRefund AT THE COLLECTION by sending it
        // an unknown op FROM the collection's address.
        await w.bc.loadFrom(snap);
        const res = await w.bc.sendMessage(internal({
            from: w.collection, to: item, value: GRAM('0.5'),
            body: UNKNOWN_OP, bounce: false,
        }));
        const hops = res.transactions.length;
        const burnt = res.transactions.reduce((a: bigint, t: any) => a + (t.totalFees?.coins ?? 0n), 0n);
        log(`item <- unknown op from the collection: ${hops} transactions, total fees ${burnt}`);
        const seq = res.transactions.map((t: any) => {
            const a = t.address.toString(16).padStart(64, '0');
            const who = a === item.hash.toString('hex') ? 'item'
                : a === w.collection.hash.toString('hex') ? 'coll' : 'other';
            return `${who}:${(t.description as any)?.computePhase?.exitCode ?? '-'}`;
        });
        log(`hop chain: ${seq.slice(0, 24).join(' -> ')}${seq.length > 24 ? ' ...' : ''}`);
        // the same probe against the registrar, which HAS the loop guard
        await w.bc.loadFrom(snap);
        const res2 = await w.bc.sendMessage(internal({
            from: w.collection, to: w.registrar, value: GRAM('0.5'),
            body: UNKNOWN_OP, bounce: false,
        }));
        log(`registrar <- unknown op from the collection: ${res2.transactions.length} transactions`);
        expect(res2.transactions.length).toBeLessThan(6);
        log(`LOOPS: item<->collection = ${hops} hops, registrar<->collection = ${res2.transactions.length} hops`);
    }, 600_000);

    it('C — the collection state axis: handoverLocked false vs true, every admin op', async () => {
        const open = w.bc.snapshot();
        await w.admin.send({ to: w.collection, value: GRAM('0.2'), body: lockHandoverBody() });
        const locked = w.bc.snapshot();
        const cases: [string, Cell][] = [
            ['ChangeAdmin', changeAdminBody(w.bob.address)],
            ['SetMinter', setMinterBody(w.bob.address)],
            ['SetResolver', setResolverBody(w.bob.address)],
            ['SetContent', setContentBody(offchainContentCell('https://x/c.json'), uriPrefixCell('https://x/i/'))],
            ['SetRoyalty', setRoyaltyBody({ numerator: 3, denominator: 100, destination: w.bob.address })],
            ['LockHandover', lockHandoverBody()],
            ['AcceptAdmin', acceptAdminBody()],
            ['CancelAdmin', cancelAdminBody()],
            ['ApplyMinter', applyMinterBody()],
            ['CancelMinter', cancelMinterBody()],
            ['ApplyResolver', applyResolverBody()],
            ['CancelResolver', cancelResolverBody()],
            ['ApplyContent', applyContentBody()],
            ['CancelContent', cancelContentBody()],
            ['ApplyRoyalty', applyRoyaltyBody()],
            ['CancelRoyalty', cancelRoyaltyBody()],
            ['AnnounceMinter', announceMinterBody()],
            ['AskRoyaltyParams', getRoyaltyParamsBody()],
        ];
        for (const [label, base] of [['handover OPEN', open] as const, ['handover LOCKED', locked] as const]) {
            log(''); log(`### collection, ${label}`);
            for (const [n, body] of cases) {
                for (const [who, from] of [
                    ['admin', w.admin.address] as const,
                    ['stranger', w.mallory.address] as const,
                ]) {
                    await w.bc.loadFrom(base);
                    const r = await probe(w.bc, { from, to: w.collection, value: GRAM('0.3'),
                                                  body, bounce: false });
                    log(`  ${n.padEnd(20)} ${who.padEnd(9)} exit=${String(r.exit).padStart(5)} `
                        + `refund=${String(r.refundReason ?? '-').padStart(4)} back=${r.valueBack}`
                        + `${r.stateChanged ? ' STATE' : ''}`);
                    if (who === 'stranger') {
                        expect(r.stateChanged, `stranger drove collection ${n} in ${label}`).toBe(false);
                    }
                }
            }
        }
        await w.bc.loadFrom(snap);
    }, 900_000);

    it('D — the collection with a staged handover, then the permissionless Apply', async () => {
        await w.bc.loadFrom(snap);
        await w.admin.send({ to: w.collection, value: GRAM('0.2'), body: lockHandoverBody() });
        await w.admin.send({ to: w.collection, value: GRAM('0.2'), body: setMinterBody(w.bob.address) });
        const staged = w.bc.snapshot();

        // before the timelock
        let r = await probe(w.bc, { from: w.mallory.address, to: w.collection,
                                    value: GRAM('0.2'), body: applyMinterBody(), bounce: false });
        log(`ApplyMinter by a stranger BEFORE the timelock: exit=${r.exit} state=${r.stateChanged}`);
        expect(r.stateChanged).toBe(false);

        // after
        await w.bc.loadFrom(staged);
        w.bc.now! += COLLECTION_HANDOVER_TIMELOCK + 1;
        r = await probe(w.bc, { from: w.mallory.address, to: w.collection,
                                value: GRAM('0.2'), body: applyMinterBody(), bounce: false });
        const minterNow = (await w.bc.runGetMethod(w.collection, 'minter', [])).stackReader.readAddress();
        log(`ApplyMinter by a STRANGER after the timelock: exit=${r.exit} state=${r.stateChanged} `
            + `minter now = ${minterNow.equals(w.bob.address) ? 'bob (APPLIED)' : 'unchanged'}`);
        // Recorded, not asserted: `Apply*` is permissionless by design, and the
        // question the report answers is whether the admin can still cancel.
        await w.bc.loadFrom(staged);
        w.bc.now! += COLLECTION_HANDOVER_TIMELOCK + 1;
        const c = await probe(w.bc, { from: w.admin.address, to: w.collection,
                                      value: GRAM('0.2'), body: cancelMinterBody(), bounce: false });
        log(`CancelMinter by the admin after the timelock: exit=${c.exit} state=${c.stateChanged}`);
        await w.bc.loadFrom(snap);
    }, 600_000);

    it('E — the resolver state axis: name absent / present / lapsed', async () => {
        const h = 0xfeedn;
        const absent = w.bc.snapshot();
        // the registrar is the only address that may sync a name in
        await w.bc.sendMessage(internal({
            from: w.registrar, to: w.resolver, value: GRAM('0.3'),
            body: syncNameOwnerBody({ labelHash: h, newOwner: w.alice.address,
                                      expiresAt: w.bc.now! + 1000 }), bounce: false }));
        const present = w.bc.snapshot();
        w.bc.now! += 1000 + 7776000 + 10;
        const lapsed = w.bc.snapshot();

        const cases: [string, Cell][] = [
            ['SetRecord', setRecordBody({ labelHash: h, category: catId('wallet'),
                                          record: walletRecordCell(w.alice.address) })],
            ['SetRecord delete', setRecordBody({ labelHash: h, category: catId('wallet'), record: null })],
            ['SyncNameOwner', syncNameOwnerBody({ labelHash: h, newOwner: w.bob.address,
                                                  expiresAt: 0 })],
            ['UpdateNameExpiry', updateNameExpiryBody({ labelHash: h, newExpiresAt: 0 })],
            ['DeleteName', deleteNameBody(h)],
        ];
        for (const [label, base] of [['absent', absent] as const, ['present', present] as const,
                                     ['lapsed', lapsed] as const]) {
            log(''); log(`### resolver, name ${label}`);
            for (const [n, body] of cases) {
                for (const [who, from] of [
                    ['owner(alice)', w.alice.address] as const,
                    ['registrar', w.registrar] as const,
                    ['stranger', w.mallory.address] as const,
                ]) {
                    await w.bc.loadFrom(base);
                    const r = await probe(w.bc, { from, to: w.resolver, value: GRAM('0.3'),
                                                  body, bounce: false });
                    log(`  ${n.padEnd(18)} ${who.padEnd(13)} exit=${String(r.exit).padStart(5)} `
                        + `refund=${String(r.refundReason ?? '-').padStart(4)} back=${r.valueBack}`
                        + `${r.stateChanged ? ' STATE' : ''}`);
                    if (who === 'stranger') expect(r.stateChanged).toBe(false);
                }
            }
        }
        await w.bc.loadFrom(snap);
    }, 900_000);
});
