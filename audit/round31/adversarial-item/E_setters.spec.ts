/**
 * R31 / E — THE SELF-REFERENCE ASSERTS, AND EVERY SETTER THAT STILL HAS NONE.
 *
 * R31-3 guards three fields on the collection (admin, minter, resolver) and two
 * on the resolver (admin, registrar). This enumerates EVERY address-taking
 * setter on all four contracts, points each one at (a) its own contract,
 * (b) a sibling contract in the system, and records what happens — including
 * whether the staged path can still land a value the instant path refuses.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { internal } from '@ton/sandbox';
import { probe } from '../../round30/matrix/_probe';
import {
    W, world, register, GRAM, log, banner, TAG, NAME_A, balOf,
} from './_r31';
import {
    changeAdminBody, setMinterBody, setResolverBody, setRoyaltyBody, setContentBody,
    applyMinterBody, applyResolverBody, lockHandoverBody, acceptAdminBody, announceMinterBody,
    mintBody, transferBody, offchainContentCell, uriPrefixCell, applyRoyaltyBody,
    COLLECTION_HANDOVER_TIMELOCK,
} from '../../../wrappers/EmojiNft';
import { ADMIN_PATH_VALUE } from '../../../tests/_fixture';

const RES_OP = {
    changeAdmin: 0x94e81068, acceptAdmin: 0x94e81069, cancelAdmin: 0x94e8106a,
    setRegistrar: 0xe5366d8b, applyRegistrar: 0xe5366d8c, cancelRegistrar: 0xe5366d8d,
    lockHandover: 0xe5366d8e,
};
const addrBody = (op: number, a: Address, qid = 0n) =>
    beginCell().storeUint(op, 32).storeUint(qid, 64).storeAddress(a).endCell();
const bareBody = (op: number, qid = 0n) =>
    beginCell().storeUint(op, 32).storeUint(qid, 64).endCell();

const REG_OP = {
    withdrawFees: 0x00000004, setNftCollection: 0x0000000a, addResolver: 0x0000000b,
    removeResolver: 0x0000000c, setFeeDestination: 0x0000000e, initiateAdminTransfer: 0x00000020,
    setPartner: 0x0000004a, setReferrerRate: 0x00000025,
};

describe(`R31/E — address-taking setters [${TAG}]`, () => {
    let w: W; let item: Address; let snap: any;

    beforeAll(async () => {
        banner();
        w = await world();
        item = (await register(w, { name: NAME_A, salt: 0xe1n })).item;
        snap = w.bc.snapshot();
    }, 900_000);

    it('E1 — COLLECTION setters pointed at every address in the system', async () => {
        const targets: [string, () => Address][] = [
            ['ITSELF', () => w.collection],
            ['the registrar', () => w.registrar],
            ['the resolver', () => w.resolver],
            ['an item', () => item],
            ['zero', () => new Address(0, Buffer.alloc(32, 0))],
            ['a wallet (control)', () => w.bob.address],
        ];
        const setters: [string, (a: Address) => Cell][] = [
            ['ChangeAdmin', (a) => changeAdminBody(a)],
            ['SetMinter', (a) => setMinterBody(a)],
            ['SetResolver', (a) => setResolverBody(a)],
            ['SetRoyalty(dest)', (a) => setRoyaltyBody({ numerator: 5, denominator: 100, destination: a })],
            ['Mint(owner)', (a) => mintBody({ nameHash: 0x5151n, owner: a, expiresAt: 2_000_000_000,
                isReserved: false, individualContent: beginCell().storeStringTail('x').endCell() })],
        ];
        log('');
        log('collection setter    target                exit   applied?');
        for (const [sn, mk] of setters) {
            for (const [tn, tf] of targets) {
                await w.bc.loadFrom(snap);
                const r = await probe(w.bc, { from: w.admin.address, to: w.collection,
                                              value: GRAM('0.8'), body: mk(tf()), bounce: false });
                log(`${sn.padEnd(20)} ${tn.padEnd(20)} ${String(r.exit).padStart(5)}   ${r.stateChanged}`);
            }
            log('');
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('E2 — RESOLVER setters pointed at every address in the system', async () => {
        const targets: [string, () => Address][] = [
            ['ITSELF', () => w.resolver],
            ['the registrar', () => w.registrar],
            ['the collection', () => w.collection],
            ['an item', () => item],
            ['zero', () => new Address(0, Buffer.alloc(32, 0))],
            ['a wallet (control)', () => w.bob.address],
        ];
        log('');
        log('resolver setter      target                exit   applied?');
        for (const [sn, op] of [['ChangeAdmin', RES_OP.changeAdmin] as const,
                                ['SetRegistrar', RES_OP.setRegistrar] as const]) {
            for (const [tn, tf] of targets) {
                await w.bc.loadFrom(snap);
                const r = await probe(w.bc, { from: w.admin.address, to: w.resolver,
                                              value: GRAM('0.3'), body: addrBody(op, tf()), bounce: false });
                log(`${sn.padEnd(20)} ${tn.padEnd(20)} ${String(r.exit).padStart(5)}   ${r.stateChanged}`);
            }
            log('');
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('E3 — REGISTRAR setters pointed at itself and at siblings', async () => {
        const targets: [string, () => Address][] = [
            ['ITSELF', () => w.registrar],
            ['the collection', () => w.collection],
            ['the resolver', () => w.resolver],
            ['a wallet (control)', () => w.bob.address],
        ];
        const setters: [string, (a: Address) => Cell][] = [
            ['SetNftCollection', (a) => addrBody(REG_OP.setNftCollection, a)],
            ['AddResolver', (a) => addrBody(REG_OP.addResolver, a)],
            ['SetFeeDestination', (a) => addrBody(REG_OP.setFeeDestination, a)],
            ['InitiateAdminTransfer', (a) => addrBody(REG_OP.initiateAdminTransfer, a)],
            ['SetPartner(bps=100)', (a) => beginCell().storeUint(REG_OP.setPartner, 32)
                .storeUint(0, 64).storeAddress(a).storeUint(100, 16).endCell()],
            ['SetReferrerRate(bps=100)', (a) => beginCell().storeUint(REG_OP.setReferrerRate, 32)
                .storeUint(0, 64).storeAddress(a).storeUint(100, 16).endCell()],
        ];
        log('');
        log('registrar setter        target                exit   applied?');
        for (const [sn, mk] of setters) {
            for (const [tn, tf] of targets) {
                await w.bc.loadFrom(snap);
                const r = await probe(w.bc, { from: w.admin.address, to: w.registrar,
                                              value: ADMIN_PATH_VALUE, body: mk(tf()), bounce: false });
                log(`${sn.padEnd(23)} ${tn.padEnd(20)} ${String(r.exit).padStart(5)}   ${r.stateChanged}`);
            }
            log('');
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('E4 — the ITEM: AskTransfer newOwner = self / a peer, and what it costs', async () => {
        log('');
        log('new_owner          exit  owner after                    can it ever move again?');
        for (const [name, tf] of [['ITSELF', () => item] as const,
                                  ['the collection', () => w.collection] as const,
                                  ['the registrar', () => w.registrar] as const,
                                  ['the resolver', () => w.resolver] as const,
                                  ['bob (control)', () => w.bob.address] as const]) {
            await w.bc.loadFrom(snap);
            const dest = tf();
            const r = await probe(w.bc, { from: w.alice.address, to: item, value: GRAM('0.3'),
                body: transferBody({ newOwner: dest, responseDestination: w.alice.address }), bounce: false });
            const nd = await w.bc.runGetMethod(item, 'get_nft_data', []);
            const sr = nd.stackReader; sr.readNumber(); sr.readBigNumber(); sr.readAddress();
            const owner = sr.readAddressOpt();
            // can alice (or anyone) move it back?
            const back = await probe(w.bc, { from: w.alice.address, to: item, value: GRAM('0.3'),
                body: transferBody({ newOwner: w.alice.address, responseDestination: w.alice.address }),
                bounce: false });
            log(`${name.padEnd(18)} ${String(r.exit).padStart(4)}  ${(owner?.toString() ?? 'null').slice(0, 26).padEnd(28)}  `
              + `retry-by-alice exit=${back.exit}`);
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('E5 — the STAGED path: can a self-address land through Apply*?', async () => {
        // lock the handover so every setter stages instead of applying
        await w.bc.loadFrom(snap);
        await w.admin.send({ to: w.collection, value: GRAM('0.2'), body: lockHandoverBody() });
        const locked = w.bc.snapshot();

        for (const [sn, mk, applyOp] of [
            ['SetMinter', (a: Address) => setMinterBody(a), applyMinterBody()] as const,
            ['SetResolver', (a: Address) => setResolverBody(a), applyResolverBody()] as const,
        ]) {
            await w.bc.loadFrom(locked);
            const st = await probe(w.bc, { from: w.admin.address, to: w.collection, value: GRAM('0.3'),
                                           body: mk(w.collection), bounce: false });
            log(`${sn}(self) while LOCKED: exit=${st.exit} staged=${st.stateChanged}`);
            w.bc.now! += COLLECTION_HANDOVER_TIMELOCK + 10;
            const ap = await probe(w.bc, { from: w.mallory.address, to: w.collection, value: GRAM('0.3'),
                                           body: applyOp, bounce: false });
            log(`  permissionless Apply 48h later: exit=${ap.exit} applied=${ap.stateChanged}`);
        }
        // resolver side
        await w.bc.loadFrom(snap);
        await w.admin.send({ to: w.resolver, value: GRAM('0.2'), body: bareBody(RES_OP.lockHandover) });
        const st = await probe(w.bc, { from: w.admin.address, to: w.resolver, value: GRAM('0.3'),
                                       body: addrBody(RES_OP.setRegistrar, w.resolver), bounce: false });
        log(`SetRegistrar(self) while LOCKED: exit=${st.exit} staged=${st.stateChanged}`);
        w.bc.now! += COLLECTION_HANDOVER_TIMELOCK + 10;
        const ap = await probe(w.bc, { from: w.mallory.address, to: w.resolver, value: GRAM('0.3'),
                                       body: bareBody(RES_OP.applyRegistrar), bounce: false });
        log(`  permissionless ApplyRegistrar 48h later: exit=${ap.exit} applied=${ap.stateChanged}`);
        expect(true).toBe(true);
    }, 1_800_000);

    it('E6 — does any Apply* CONSTRUCT an address rather than copy one?', async () => {
        // read the storage before/after each permissionless apply with nothing
        // staged, so a constructed address would show as a state change
        await w.bc.loadFrom(snap);
        for (const [n, body, to] of [
            ['ApplyMinter (nothing staged)', applyMinterBody(), w.collection] as const,
            ['ApplyResolver (nothing staged)', applyResolverBody(), w.collection] as const,
            ['ApplyRoyalty (nothing staged)', applyRoyaltyBody(), w.collection] as const,
            ['ApplyRegistrar (nothing staged)', bareBody(RES_OP.applyRegistrar), w.resolver] as const,
        ]) {
            const r = await probe(w.bc, { from: w.mallory.address, to, value: GRAM('0.2'), body, bounce: false });
            log(`${n.padEnd(34)} exit=${String(r.exit).padStart(4)} state=${r.stateChanged}`);
        }
        expect(true).toBe(true);
    }, 900_000);

    it('E7 — SetRoyalty(destination = the collection): what a marketplace then pays', async () => {
        await w.bc.loadFrom(snap);
        const r = await probe(w.bc, { from: w.admin.address, to: w.collection, value: GRAM('0.3'),
            body: setRoyaltyBody({ numerator: 30, denominator: 100, destination: w.collection }), bounce: false });
        log(`SetRoyalty(dest = the collection): exit=${r.exit} applied=${r.stateChanged}`);
        const g = await w.bc.runGetMethod(w.collection, 'royalty_params', []);
        const sr = g.stackReader;
        const num = sr.readNumber(); const den = sr.readNumber(); const dest = sr.readAddress();
        log(`  royalty_params -> ${num}/${den} to ${dest.toString()}`);
        log(`  collection === destination ? ${dest.equals(w.collection)}   `
          + `(collection has no withdraw op -> 30% of every secondary sale is burned)`);
        expect(true).toBe(true);
    }, 900_000);
});
