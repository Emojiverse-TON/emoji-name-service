// r8_expiry.spec.ts — LENS: the R8-2 UpdateNameExpiry DROP.
//
// R8-2 made the resolver DELETE a name entry that is past expiresAt + GRACE
// instead of re-arming it. Silent, no throw. This suite asks whether that fix
// introduced a NEW way to lose a LIVE name.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, GRACE, exitOf, Stack } from './../_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody, renewV2Body,
    makePermanentBody, adminMintBody,
} from '../../wrappers/EmojiRegistrarV4';
import {
    setRecordBody, walletRecordCell, CATEGORY_WALLET, updateNameExpiryBody,
    syncNameOwnerBody,
} from '../../wrappers/EmojiResolverV2';
import { resyncOwnerBody, transferBody , announceMinterBody } from '../../wrappers/EmojiNft';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;

const NAME = '\u{1F680}\u{1F319}';               // 🚀🌙, 2 emoji
const q = (n = NAME) => Buffer.concat([Buffer.from(n, 'utf8'), Buffer.from([0])]);

async function ask(bytes: Buffer) {
    const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
        { type: 'int', value: CATEGORY_WALLET } as any,
    ]);
    if (r.exitCode !== 0) return { bits: -1, addr: null as Address | null };
    const bits = Number((r.stack[0] as any).value);
    const e: any = r.stack[1];
    const c: Cell | null = e?.type === 'cell' ? e.cell : null;
    let addr: Address | null = null;
    if (c) { const p = c.beginParse(); if (p.loadUint(16) === 0x9fd3) addr = p.loadAddress(); }
    return { bits, addr };
}
const nameOwner = async (h: bigint) =>
    (await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: h } as any]))
        .stackReader.readAddressOpt();
/** raw (expiresAt, resolvable) straight out of the resolver, ignoring liveness */
async function nameTerm(h: bigint) {
    const r = await s.bc.runGetMethod(s.resolver, 'name_term', [{ type: 'int', value: h } as any]);
    return { expiresAt: Number(r.stackReader.readBigNumber()), resolvable: r.stackReader.readBoolean() };
}
const regExpiry = async (h: bigint) =>
    Number((await s.bc.runGetMethod(s.registrar, 'expiryOf', [{ type: 'int', value: h } as any]))
        .stackReader.readBigNumber());
const regOwner = async (h: bigint) =>
    (await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
        .stackReader.readAddressOpt();
async function itemTerm(h: bigint) {
    const r = await s.bc.runGetMethod(s.itemAddr(h), 'get_name_record', []);
    return { expiresAt: Number(r.stackReader.readBigNumber()),
             reserved: r.stackReader.readBoolean(),
             withinGrace: r.stackReader.readBoolean() };
}

async function register(who: SandboxContract<TreasuryContract>, name = NAME, count = 2, years = 1) {
    const nameHash = regNameHash(name);
    const salt = BigInt('0x' + Buffer.from(name + who.address.toString()).toString('hex').slice(0, 24));
    const content = uriSuffixCell(name);
    await who.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, who.address)) });
    s.bc.now! += 120;
    const res = await who.send({ to: s.registrar, value: GRAM('200'),
        body: revealBody({ nameHash, salt, emojiCount: count, numYears: years, newOwner: who.address,
            name, content,
            signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, 4102444800, s.registrar, who.address) }) });
    return { nameHash, exit: exitOf(res, s.registrar) };
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    bob = await s.bc.treasury('bob');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
});

// ---------------------------------------------------------------------------
// 0. baseline / orientation
// ---------------------------------------------------------------------------
describe('orientation', () => {
    it('happy path: register, set a record, renew, still resolves', async () => {
        const { nameHash, exit } = await register(alice);
        expect(exit).toBe(0);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        expect((await ask(q())).addr?.toString()).toBe(alice.address.toString());

        const e0 = await regExpiry(nameHash);
        const t0 = await nameTerm(nameHash);
        const i0 = await itemTerm(nameHash);
        console.log('reg/res/item expiry', e0, t0.expiresAt, i0.expiresAt);
        expect(t0.expiresAt).toBe(e0);
        expect(i0.expiresAt).toBe(e0);
    });
});

// ---------------------------------------------------------------------------
// 1. the grace boundary: registrar / item / resolver must agree TO THE SECOND
// ---------------------------------------------------------------------------
describe('grace boundary agreement (V7-7 / F-10 regression check)', () => {
    it('all three contracts flip at exactly expiresAt + GRACE', async () => {
        const { nameHash } = await register(alice);
        const E = await regExpiry(nameHash);
        const rows: any[] = [];
        for (const off of [-2, -1, 0, 1]) {
            s.bc.now = E + GRACE + off;
            rows.push({
                off,
                regAvailable: (await s.bc.runGetMethod(s.registrar, 'isAvailable',
                    [{ type: 'int', value: nameHash } as any])).stackReader.readBoolean(),
                itemWithinGrace: (await itemTerm(nameHash)).withinGrace,
                resResolvable: (await nameTerm(nameHash)).resolvable,
            });
        }
        console.table(rows);
        for (const r of rows) {
            // registrar "available" must be the exact complement of the other two
            expect(r.regAvailable, `off=${r.off}`).toBe(!r.itemWithinGrace);
            expect(r.regAvailable, `off=${r.off}`).toBe(!r.resResolvable);
        }
        expect(rows.map(r => r.regAvailable)).toEqual([false, false, true, true]);
    });

    it('the registrar refuses a renewal at exactly expiresAt + GRACE', async () => {
        const { nameHash } = await register(alice);
        const E = await regExpiry(nameHash);
        s.bc.now = E + GRACE;
        const r = await alice.send({ to: s.registrar, value: GRAM('60'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(exitOf(r, s.registrar)).toBe(408);   // ERR_NAME_EXPIRED
    });

    it('the registrar ACCEPTS a renewal at expiresAt + GRACE - 1 (last legal second)', async () => {
        const { nameHash } = await register(alice);
        const E = await regExpiry(nameHash);
        s.bc.now = E + GRACE - 1;
        const r = await alice.send({ to: s.registrar, value: GRAM('60'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(exitOf(r, s.registrar)).toBe(0);
        expect(await regExpiry(nameHash)).toBe(E + YEAR);
    });
});

// ---------------------------------------------------------------------------
// 2. THE HOP. On TON an internal message is ALWAYS processed in a later block
//    than the one that emitted it, so the registrar decides liveness at time T
//    and the resolver re-decides it at T + hop. `sendMessageIter` lets us step
//    the tx chain and advance the clock between hops, which is exactly what a
//    real shard does; the default `sendMessage` collapses the hop to zero.
// ---------------------------------------------------------------------------

/** Deliver `body` to `to` and advance the clock by `hop` seconds before every
 *  transaction after the first — i.e. put each hop in its own block. */
async function sendWithHops(from: SandboxContract<TreasuryContract>, to: Address,
                            value: bigint, body: Cell, hop: number) {
    const it = await s.bc.sendMessageIter(internal({
        from: from.address, to, value, body, bounce: true,
    }));
    const txs: any[] = [];
    for await (const tx of it) {
        txs.push(tx);
        s.bc.now = s.bc.now! + hop;         // next tx lands in a later block
    }
    return txs;
}

describe('R8-2 · one message hop across the grace boundary destroys a paid name', () => {
    it('the registrar emits UpdateNameExpiry carrying the NEW expiry (body captured)', async () => {
        const { nameHash } = await register(alice);
        const E = await regExpiry(nameHash);
        s.bc.now = E + GRACE - 1;
        const r = await alice.send({ to: s.registrar, value: GRAM('60'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        let sent: Cell | null = null;
        for (const t of r.transactions) {
            for (const m of t.outMessages.values()) {
                if (m.info.dest?.toString() === s.resolver.toString() && m.body.bits.length >= 32
                    && m.body.beginParse().preloadUint(32) === 0x9f81b3d2) sent = m.body;
            }
        }
        expect(sent).not.toBeNull();
        // byte-identical to the wrapper builder used in the repro below
        expect(sent!.equals(updateNameExpiryBody({ labelHash: nameHash, newExpiresAt: E + YEAR })))
            .toBe(true);
    });

    it('REPRO: a legal last-second renewal is paid for, then silently deleted at the resolver',
       async () => {
        const { nameHash } = await register(alice);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        const E = await regExpiry(nameHash);
        expect((await ask(q())).addr?.toString()).toBe(alice.address.toString());

        // Alice renews in the last legal second of her 90-day grace window.
        // Each hop of the resulting chain lands one block (5s) later, as on TON.
        s.bc.now = E + GRACE - 1;
        const txs = await sendWithHops(alice, s.registrar, GRAM('60'),
            renewV2Body({ nameHash, numYears: 1 }), 5);
        const regTx = txs.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === s.registrar.toString());
        expect(regTx.description.computePhase.exitCode, 'the renewal is ACCEPTED and PAID').toBe(0);

        const resTx = txs.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === s.resolver.toString());
        console.log('resolver processed the renewal push at now=%d (deadline was %d), exit=%d',
            resTx.now, E + GRACE, resTx.description.computePhase.exitCode);

        // registry + NFT: Alice owns it for another year
        expect((await regOwner(nameHash))?.toString()).toBe(alice.address.toString());
        expect(await regExpiry(nameHash)).toBe(E + YEAR);
        expect((await itemTerm(nameHash)).expiresAt).toBe(E + YEAR);
        expect((await itemTerm(nameHash)).withinGrace).toBe(true);

        // resolver: the entry is GONE
        console.log('resolver name_term:', await nameTerm(nameHash),
                    '| name_owner:', (await nameOwner(nameHash))?.toString() ?? null);
        expect(await nameOwner(nameHash), 'the paid-up name was deleted').toBeNull();
        expect((await ask(q())).bits, 'dnsresolve no longer resolves it').toBe(0);
    });

    it('the paid-up owner cannot repair it — SetRecord returns 404 name-unknown', async () => {
        const { nameHash } = await register(alice);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        const E = await regExpiry(nameHash);
        s.bc.now = E + GRACE - 1;
        await sendWithHops(alice, s.registrar, GRAM('60'), renewV2Body({ nameHash, numYears: 1 }), 5);
        expect(await nameOwner(nameHash)).toBeNull();

        s.bc.now = E + GRACE + 100;
        const r = await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        console.log('SetRecord exit for the rightful, paid-up owner:', exitOf(r, s.resolver));
        expect(exitOf(r, s.resolver)).toBe(404);
    });

    it('a later, entirely normal renewal cannot heal it — isFound is false forever', async () => {
        const { nameHash } = await register(alice);
        const E = await regExpiry(nameHash);
        s.bc.now = E + GRACE - 1;
        await sendWithHops(alice, s.registrar, GRAM('60'), renewV2Body({ nameHash, numYears: 1 }), 5);
        expect(await nameOwner(nameHash)).toBeNull();

        s.bc.now = E + GRACE + 100000;
        const r = await alice.send({ to: s.registrar, value: GRAM('60'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        expect(exitOf(r, s.registrar)).toBe(0);
        console.log('after a second, fully normal renewal — resolver owner:',
            (await nameOwner(nameHash))?.toString() ?? null);
        expect(await nameOwner(nameHash)).toBeNull();
        expect((await ask(q())).bits).toBe(0);
    });

    it('CONTROL: renewing 2 blocks earlier is completely fine', async () => {
        const { nameHash } = await register(alice);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        const E = await regExpiry(nameHash);
        s.bc.now = E + GRACE - 20;
        await sendWithHops(alice, s.registrar, GRAM('60'), renewV2Body({ nameHash, numYears: 1 }), 5);
        expect((await nameOwner(nameHash))?.toString()).toBe(alice.address.toString());
        expect((await ask(q())).addr?.toString()).toBe(alice.address.toString());
    });
});

// ---------------------------------------------------------------------------
// 3. how wide is the window, and can the holder get out of it?
// ---------------------------------------------------------------------------
describe('R8-2 · window width and recovery', () => {
    it('WINDOW: sweep the renewal instant against the hop latency', async () => {
        const rows: any[] = [];
        for (const hop of [1, 2, 5]) {
            for (const off of [-1, -2, -3, -5, -11, -21]) {
                s = await deployStack();            // fresh stack per cell
                alice = await s.bc.treasury('alice');
                await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
                // R24-4: staging is only half the wiring — the collection must acknowledge.
                await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
                await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
                const { nameHash } = await register(alice);
                const E = await regExpiry(nameHash);
                s.bc.now = E + GRACE + off;
                await sendWithHops(alice, s.registrar, GRAM('60'),
                    renewV2Body({ nameHash, numYears: 1 }), hop);
                rows.push({ hop, secondsLeft: -off,
                            entryDeleted: (await nameTerm(nameHash)).expiresAt === 0 });
            }
        }
        console.table(rows);
        // the window is exactly the round trip: user -> registrar -> resolver.
        // One hop of 5s (a normal TON block) makes it the last ~10 seconds of a
        // 90-day grace period; the deadline is a public getter, so it is timeable.
        const win = (h: number) => Math.max(...rows.filter(r => r.hop === h && r.entryDeleted)
                                                   .map(r => r.secondsLeft));
        expect(win(1)).toBe(2);
        expect(win(2)).toBe(3);
        expect(win(5)).toBe(5);
        expect(rows.filter(r => r.secondsLeft === 21 && r.entryDeleted).length).toBe(0);
    }, 300000);

    it('RECOVERY: the permissionless ResyncOwner re-creates the entry, minus every record',
       async () => {
        const { nameHash } = await register(alice);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        const E = await regExpiry(nameHash);
        s.bc.now = E + GRACE - 1;
        await sendWithHops(alice, s.registrar, GRAM('60'), renewV2Body({ nameHash, numYears: 1 }), 5);
        expect(await nameOwner(nameHash)).toBeNull();

        // anyone may drive the item's permissionless heal
        const healer = await s.bc.treasury('healer');
        const r = await healer.send({ to: s.itemAddr(nameHash), value: GRAM('0.3'),
            body: resyncOwnerBody() });
        console.log('ResyncOwner item exit:', exitOf(r, s.itemAddr(nameHash)),
                    '| resolver owner after heal:', (await nameOwner(nameHash))?.toString() ?? null);
        console.log('wallet record after heal:', (await ask(q())).addr?.toString() ?? null);
        // the OWNER binding comes back...
        expect((await nameOwner(nameHash))?.toString()).toBe(alice.address.toString());
        expect((await nameTerm(nameHash)).expiresAt).toBe(E + YEAR);
        // ...but every record the holder had is gone for good: SyncNameOwner only
        // preserves records when it finds an existing entry, and there is none.
        expect((await ask(q())).addr, 'the wallet record is NOT restored').toBeNull();
    });

    it('MakePermanent has the same shape: a last-second upgrade also deletes the entry', async () => {
        // singles are auction/AdminMint only, so mint one to Alice
        const SINGLE = '\u{1F680}';
        const nameHash = regNameHash(SINGLE);
        const content = uriSuffixCell(SINGLE);
        await s.admin.send({ to: s.registrar, value: GRAM('2'),
            body: adminMintBody({ nameHash, owner: alice.address, emojiCount: 1, numYears: 1,
                name: SINGLE, content,
                signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) });
        const E = await regExpiry(nameHash);
        expect(E).toBeGreaterThan(0);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });

        s.bc.now = E + GRACE - 1;
        const txs = await sendWithHops(alice, s.registrar, GRAM('1100'), makePermanentBody(nameHash), 5);
        const regTx = txs.find((t: any) => t.inMessage?.info?.dest?.toString() === s.registrar.toString());
        console.log('MakePermanent exit:', regTx.description.computePhase.exitCode,
                    '| registrar isPermanent:',
                    (await s.bc.runGetMethod(s.registrar, 'isPermanent',
                        [{ type: 'int', value: nameHash } as any])).stackReader.readBoolean(),
                    '| resolver owner:', (await nameOwner(nameHash))?.toString() ?? null);
        expect(regTx.description.computePhase.exitCode).toBe(0);
    });
});

// ---------------------------------------------------------------------------
// 4. orderings, accounting, and things I tried that did NOT break
// ---------------------------------------------------------------------------
describe('R8-2 · orderings and accounting (negative results)', () => {
    it('a permanent name deleted this way is also only recoverable via ResyncOwner', async () => {
        const SINGLE = '\u{1F680}';
        const nameHash = regNameHash(SINGLE);
        const content = uriSuffixCell(SINGLE);
        await s.admin.send({ to: s.registrar, value: GRAM('2'),
            body: adminMintBody({ nameHash, owner: alice.address, emojiCount: 1, numYears: 1,
                name: SINGLE, content,
                signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) });
        const E = await regExpiry(nameHash);
        s.bc.now = E + GRACE - 1;
        await sendWithHops(alice, s.registrar, GRAM('1100'), makePermanentBody(nameHash), 5);
        expect(await nameOwner(nameHash)).toBeNull();

        // a permanent name can never be renewed again, so no future UpdateNameExpiry
        // can ever be emitted for it. Renew is refused outright.
        const rr = await alice.send({ to: s.registrar, value: GRAM('60'),
            body: renewV2Body({ nameHash, numYears: 1 }) });
        console.log('renew-a-permanent exit (no further expiry push is ever possible):',
            exitOf(rr, s.registrar));
        expect(await nameOwner(nameHash)).toBeNull();

        const healer = await s.bc.treasury('healer');
        await healer.send({ to: s.itemAddr(nameHash), value: GRAM('0.3'), body: resyncOwnerBody() });
        console.log('after ResyncOwner, permanent name owner:',
            (await nameOwner(nameHash))?.toString() ?? null);
        expect((await nameOwner(nameHash))?.toString()).toBe(alice.address.toString());
    });

    it('recordCount survives a drop + re-create: the 8-category cap still holds exactly', async () => {
        const { nameHash } = await register(alice);
        // fill all 8 categories
        for (let i = 0; i < 8; i++) {
            await alice.send({ to: s.resolver, value: GRAM('0.1'),
                body: setRecordBody({ labelHash: nameHash, category: BigInt(1000 + i),
                    record: walletRecordCell(alice.address) }) });
        }
        const over = await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: 9999n,
                record: walletRecordCell(alice.address) }) });
        expect(exitOf(over, s.resolver)).toBe(407);

        const E = await regExpiry(nameHash);
        s.bc.now = E + GRACE - 1;
        await sendWithHops(alice, s.registrar, GRAM('60'), renewV2Body({ nameHash, numYears: 1 }), 5);
        expect(await nameOwner(nameHash)).toBeNull();
        const healer = await s.bc.treasury('healer');
        await healer.send({ to: s.itemAddr(nameHash), value: GRAM('0.3'), body: resyncOwnerBody() });
        expect((await nameOwner(nameHash))?.toString()).toBe(alice.address.toString());

        // after the heal the counter must read 0, so 8 fresh categories fit again
        for (let i = 0; i < 8; i++) {
            const r = await alice.send({ to: s.resolver, value: GRAM('0.1'),
                body: setRecordBody({ labelHash: nameHash, category: BigInt(2000 + i),
                    record: walletRecordCell(alice.address) }) });
            expect(exitOf(r, s.resolver), `slot ${i}`).toBe(0);
        }
        const r9 = await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: 8888n,
                record: walletRecordCell(alice.address) }) });
        expect(exitOf(r9, s.resolver)).toBe(407);
    });

    it('ORDER: a delayed UpdateNameExpiry landing AFTER a re-registration cannot hurt the buyer',
       async () => {
        const { nameHash } = await register(alice);
        const E = await regExpiry(nameHash);
        s.bc.now = E + GRACE + 10;
        // bob takes the lapsed name
        const salt = 0xbeefn;
        const content = uriSuffixCell(NAME);
        await bob.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, salt, bob.address)) });
        s.bc.now! += 120;
        await bob.send({ to: s.registrar, value: GRAM('200'),
            body: revealBody({ nameHash, salt, emojiCount: 2, numYears: 1, newOwner: bob.address,
                name: NAME, content,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, 4102444800, s.registrar, bob.address) }) });
        expect((await nameOwner(nameHash))?.toString()).toBe(bob.address.toString());

        // a stale expiry push from alice's era arrives late
        await s.bc.sendMessage(internal({ from: s.registrar, to: s.resolver, value: GRAM('0.012'),
            body: updateNameExpiryBody({ labelHash: nameHash, newExpiresAt: E + YEAR }) }));
        expect((await nameOwner(nameHash))?.toString()).toBe(bob.address.toString());
    });

    it('ORDER: a transfer whose relay crosses the grace boundary does NOT trip the drop', async () => {
        const { nameHash } = await register(alice);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        const E = await regExpiry(nameHash);
        s.bc.now = E + GRACE - 1;
        await sendWithHops(alice, s.itemAddr(nameHash), GRAM('1'),
            transferBody({ newOwner: bob.address, responseDestination: alice.address,
                forwardTonAmount: 0n }), 5);
        console.log('after a boundary-crossing transfer — resolver owner:',
            (await nameOwner(nameHash))?.toString() ?? null,
            '| name_term:', await nameTerm(nameHash),
            '| registrar owner:', (await regOwner(nameHash))?.toString());
        // SyncNameOwner has no liveness gate, so the entry is (re)written, not dropped
        expect(await nameTerm(nameHash)).toEqual({ expiresAt: E, resolvable: false });
    });

    it('a SHORTENING push on a live entry is still refused with 408, not silently dropped', async () => {
        const { nameHash } = await register(alice);
        const E = await regExpiry(nameHash);
        const r = await s.bc.sendMessage(internal({ from: s.registrar, to: s.resolver,
            value: GRAM('0.012'),
            body: updateNameExpiryBody({ labelHash: nameHash, newExpiresAt: E - 1000 }) }));
        const tx: any = r.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === s.resolver.toString());
        expect(tx.description.computePhase.exitCode).toBe(408);
        expect((await nameTerm(nameHash)).expiresAt).toBe(E);
    });

    it('an UpdateNameExpiry for a name the resolver has never seen is a clean no-op', async () => {
        const r = await s.bc.sendMessage(internal({ from: s.registrar, to: s.resolver,
            value: GRAM('0.012'),
            body: updateNameExpiryBody({ labelHash: 0xdeadn, newExpiresAt: s.bc.now! + YEAR }) }));
        const tx: any = r.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === s.resolver.toString());
        expect(tx.description.computePhase.exitCode).toBe(0);
        expect(await nameOwner(0xdeadn)).toBeNull();
    });

    it('non-registrar cannot drive the drop: 402', async () => {
        const { nameHash } = await register(alice);
        const E = await regExpiry(nameHash);
        s.bc.now = E + GRACE + 1;
        const r = await bob.send({ to: s.resolver, value: GRAM('0.1'),
            body: updateNameExpiryBody({ labelHash: nameHash, newExpiresAt: s.bc.now! + YEAR }) });
        expect(exitOf(r, s.resolver)).toBe(402);
        expect((await nameTerm(nameHash)).expiresAt).toBe(E);   // entry untouched
    });
});
