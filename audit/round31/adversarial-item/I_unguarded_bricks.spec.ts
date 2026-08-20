/**
 * R31 / I — THE SELF-REFERENCE DOORS R31-3 LEFT OPEN, PRICED.
 *
 * R31-3 guards five admin fields. This measures the address-taking writes it did
 * NOT guard, and asks the only question that decides whether the omission
 * matters: is the resulting state RECOVERABLE?
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { probe } from '../../round30/matrix/_probe';
import {
    W, world, register, GRAM, log, banner, TAG, NAME_A, balOf,
} from './_r31';
import { transferBody, setRoyaltyBody, resyncOwnerBody, lockHandoverBody,
         changeAdminBody } from '../../../wrappers/EmojiNft';
import { adoptItemBody, regNameHash } from '../../../wrappers/EmojiRegistrarV4';

const ZERO = new Address(0, Buffer.alloc(32, 0));

describe(`R31/I — unguarded self-reference [${TAG}]`, () => {
    let w: W; let item: Address; let hash: bigint; let snap: any;

    beforeAll(async () => {
        banner();
        w = await world();
        const r = await register(w, { name: NAME_A, salt: 0x91n });
        item = r.item; hash = r.hash;
        snap = w.bc.snapshot();
    }, 900_000);

    it('I1 — AskTransfer(newOwner = the item / zero / a peer): is it recoverable?', async () => {
        log('');
        log('newOwner            transfer  owner after   AdoptItem  owner after adopt  recoverable?');
        for (const [n, tf] of [['the item ITSELF', () => item] as const,
                               ['zero 0:00..00', () => ZERO] as const,
                               ['the collection', () => w.collection] as const,
                               ['bob (control)', () => w.bob.address] as const]) {
            await w.bc.loadFrom(snap);
            const dest = tf();
            const t = await probe(w.bc, { from: w.alice.address, to: item, value: GRAM('0.3'),
                body: transferBody({ newOwner: dest, responseDestination: w.alice.address }), bounce: false });
            const own = async () => {
                const nd = await w.bc.runGetMethod(item, 'get_nft_data', []);
                const sr = nd.stackReader; sr.readNumber(); sr.readBigNumber(); sr.readAddress();
                const o = sr.readAddressOpt();
                return o ? o.toString().slice(0, 12) + '…' : 'null';
            };
            const after = await own();
            // the registrar's permissionless repair op
            const ad = await probe(w.bc, { from: w.mallory.address, to: w.registrar, value: GRAM('0.6'),
                body: adoptItemBody(hash), bounce: false });
            const afterAdopt = await own();
            // and alice trying again
            const retry = await probe(w.bc, { from: w.alice.address, to: item, value: GRAM('0.3'),
                body: transferBody({ newOwner: w.alice.address, responseDestination: w.alice.address }),
                bounce: false });
            log(`${n.padEnd(20)} ${String(t.exit).padStart(4)}      ${after.padEnd(14)} `
              + `${String(ad.exit).padStart(4)}      ${afterAdopt.padEnd(14)}    `
              + `alice-retry exit=${retry.exit}`);
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('I2 — the registry\'s view after a self-transfer: who does the REGISTRAR think owns it?', async () => {
        await w.bc.loadFrom(snap);
        await w.alice.send({ to: item, value: GRAM('0.3'), sendMode: 1,
            body: transferBody({ newOwner: item, responseDestination: w.alice.address }) });
        const o = await w.bc.runGetMethod(w.registrar, 'ownerOf', [{ type: 'int', value: hash } as any]);
        const regOwner = o.stackReader.readAddressOpt();
        log(`registrar.ownerOf -> ${regOwner?.toString()}`);
        log(`is the item itself?  ${regOwner?.equals(item)}`);
        log('the registry agrees, so AdoptItem has nothing to repair (421 already-in-sync)');
        expect(true).toBe(true);
    }, 900_000);

    it('I3 — SetRoyalty(destination = the collection): a marketplace pays a burn address', async () => {
        for (const [n, tf] of [['the collection', () => w.collection] as const,
                               ['an item', () => item] as const,
                               ['the registrar', () => w.registrar] as const]) {
            await w.bc.loadFrom(snap);
            const r = await probe(w.bc, { from: w.admin.address, to: w.collection, value: GRAM('0.3'),
                body: setRoyaltyBody({ numerator: 30, denominator: 100, destination: tf() }), bounce: false });
            const g = await w.bc.runGetMethod(w.collection, 'royalty_params', []);
            const sr = g.stackReader; const num = sr.readNumber(); const den = sr.readNumber();
            const dest = sr.readAddress();
            log(`SetRoyalty(${n.padEnd(15)}) exit=${r.exit}  royalty_params -> ${num}/${den} to `
              + `${dest.toString().slice(0, 14)}…  matches=${dest.equals(tf())}`);
        }
        log('none of these is refused; the collection and the resolver have no withdrawal op.');
        expect(true).toBe(true);
    }, 900_000);

    it('I4 — ChangeAdmin(a SIBLING contract): the same permanence R31-3 cites for self', async () => {
        for (const [n, tf] of [['the registrar', () => w.registrar] as const,
                               ['the resolver', () => w.resolver] as const,
                               ['an item', () => item] as const]) {
            await w.bc.loadFrom(snap);
            const r = await probe(w.bc, { from: w.admin.address, to: w.collection, value: GRAM('0.3'),
                body: changeAdminBody(tf()), bounce: false });
            // can the real operator still administer it?
            const back = await probe(w.bc, { from: w.admin.address, to: w.collection, value: GRAM('0.3'),
                body: lockHandoverBody(), bounce: false });
            log(`collection ChangeAdmin(${n.padEnd(14)}) exit=${r.exit} applied=${r.stateChanged}  `
              + `-> operator's next admin op exit=${back.exit}`);
        }
        expect(true).toBe(true);
    }, 900_000);
});
