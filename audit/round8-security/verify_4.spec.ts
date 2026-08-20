// verify_4.spec.ts — ADVERSARIAL VERIFICATION of the R8-2 "silent drop kills a
// just-renewed name" claim.
//
// CLAIM: the registrar clears `nowTime < expiresAt + GRACE` at block T, emits
// UpdateNameExpiry, and the resolver re-evaluates the SAME predicate against its
// pre-renewal replica at block T+hop, finds it false, and DELETES the entry.
//
// Structure:
//   A. harness sanity  — prove bc.now really does advance between hops, and that
//                        a zero-hop renewal at the same instant is fine (so any
//                        difference is the hop, not my timing arithmetic).
//   B. the bad thing   — renew inside the last `hop` seconds of grace.
//   C. the good thing  — identical code path, further from the deadline.
//   D. consequence     — is it actually a loss, or self-correcting?

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { deployStack, GRAM, Stack, GRACE, YEAR } from '../_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody, renewV2Body,
    makePermanentBody, adminMintBody,
} from '../../wrappers/EmojiRegistrarV4';
import {
    setRecordBody, walletRecordCell, CATEGORY_WALLET, updateNameExpiryBody,
} from '../../wrappers/EmojiResolverV2';
import { resyncOwnerBody , announceMinterBody } from '../../wrappers/EmojiNft';

const NAME = '\u{1F680}\u{1F319}';
const query = () => Buffer.concat([Buffer.from(NAME, 'utf8'), Buffer.from([0])]);

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

async function fresh() {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
}

/** Register NAME to alice for `years` and give it a wallet record. */
async function register(years = 1) {
    const h = regNameHash(NAME);
    const salt = 0xbeefn;
    const content = uriSuffixCell(NAME);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, salt, alice.address)) });
    s.bc.now! += 120;
    await alice.send({ to: s.registrar, value: GRAM('400'),
        body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: years,
            newOwner: alice.address, name: NAME, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) });
    await alice.send({ to: s.resolver, value: GRAM('0.1'),
        body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET,
            record: walletRecordCell(alice.address) }) });
    return h;
}

// ---- readers ----
async function regExpiry(h: bigint) {
    const r = await s.bc.runGetMethod(s.registrar, 'expiryOf', [{ type: 'int', value: h } as any]);
    return Number(r.stackReader.readBigNumber());
}
async function regOwner(h: bigint) {
    const r = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]);
    return r.stackReader.readAddress();
}
async function resTerm(h: bigint) {
    const r = await s.bc.runGetMethod(s.resolver, 'name_term', [{ type: 'int', value: h } as any]);
    return { expiresAt: Number(r.stackReader.readBigNumber()), resolvable: r.stackReader.readBoolean() };
}
async function resOwner(h: bigint) {
    const r = await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: h } as any]);
    return r.stackReader.readAddressOpt();
}
async function ask() {
    const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(query()).endCell() } as any,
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

/**
 * Deliver `body` from `from` to `to` and walk the resulting message tree,
 * advancing bc.now by `hop` seconds each time the tree DEPTH increases.
 *
 * Depth-based, not per-transaction: on TON every out-message of one transaction
 * lands in the same next block, so all of a transaction's children share one
 * clock. (A per-transaction advance would inflate the window and overstate the
 * bug.) hop = 0 reproduces plain sendMessage.
 */
async function sendWithHops(from: Address, to: Address, value: bigint, body: Cell, hop: number) {
    const iter = await s.bc.sendMessageIter(internal({ from, to, value, body }));
    const txs: { dest: string; now: number; depth: number; exit: number | undefined; body: Cell | undefined }[] = [];
    const t0 = s.bc.now as number;
    // The sandbox drains its queue breadth-first, so counting the internal
    // out-messages of each level tells us exactly where the level boundary is.
    let depth = 0, remaining = 1, nextLevel = 0;
    for await (const tx of iter) {
        nextLevel += [...tx.outMessages.values()].filter(m => m.info.type === 'internal').length;
        remaining -= 1;
        txs.push({
            dest: (tx.inMessage?.info as any)?.dest?.toString() ?? '?',
            now: (tx as any).now, depth,
            exit: (tx.description as any)?.computePhase?.exitCode,
            body: tx.inMessage?.body,
        });
        if (remaining === 0) {
            depth += 1; remaining = nextLevel; nextLevel = 0;
            if (hop > 0 && remaining > 0) s.bc.now = t0 + depth * hop;
        }
    }
    return txs;
}

describe('verify_4 · A. harness sanity', () => {
    beforeEach(fresh);

    it('sendMessageIter + bc.now really produces per-transaction clock advance', async () => {
        const h = await register();
        const before = s.bc.now as number;
        const txs = await sendWithHops(alice.address, s.registrar, GRAM('200'),
            renewV2Body({ nameHash: h, numYears: 1 }), 5);
        const nows = txs.map(t => t.now);
        console.log('hop trace:', JSON.stringify(txs.map(t => ({ to: t.dest.slice(0, 8), now: t.now, exit: t.exit }))));
        // registrar tx first, then the fan-out one hop later
        expect(nows[0]).toBe(before);
        expect(Math.max(...nows)).toBeGreaterThan(nows[0]);
        // and the resolver really is one of the later destinations
        expect(txs.some(t => t.dest === s.resolver.toString())).toBe(true);
        const resTx = txs.find(t => t.dest === s.resolver.toString())!;
        expect(resTx.now).toBeGreaterThan(nows[0]);
    });
});

describe('verify_4 · B/C. the hop race at the grace boundary', () => {
    beforeEach(fresh);

    it('CONTROL (good): renewing 1 hour before the grace deadline keeps the name and its record', async () => {
        const h = await register();
        const E = await regExpiry(h);
        const D = E + GRACE;                       // the shared deadline
        s.bc.now = D - 3600;

        const txs = await sendWithHops(alice.address, s.registrar, GRAM('200'),
            renewV2Body({ nameHash: h, numYears: 1 }), 5);
        const resTx = txs.find(t => t.dest === s.resolver.toString())!;
        console.log('control · resolver saw now =', resTx.now, 'deadline', D, 'exit', resTx.exit);

        expect(await regExpiry(h)).toBe(E + YEAR);
        expect((await resTerm(h)).expiresAt).toBe(E + YEAR);
        expect((await resOwner(h))?.toString()).toBe(alice.address.toString());
        expect((await ask()).addr?.toString()).toBe(alice.address.toString());
    });

    it('CONTROL (zero hop): renewing 3s before the deadline with NO hop is fine', async () => {
        const h = await register();
        const E = await regExpiry(h);
        const D = E + GRACE;
        s.bc.now = D - 3;

        await sendWithHops(alice.address, s.registrar, GRAM('200'),
            renewV2Body({ nameHash: h, numYears: 1 }), 0);

        expect(await regExpiry(h)).toBe(E + YEAR);
        expect((await resTerm(h)).expiresAt).toBe(E + YEAR);
        expect((await resOwner(h))?.toString()).toBe(alice.address.toString());
    });

    it('THE CLAIM: renewing 3s before the deadline with a 5s hop DELETES the resolver entry', async () => {
        const h = await register();
        const E = await regExpiry(h);
        const D = E + GRACE;
        s.bc.now = D - 3;

        const txs = await sendWithHops(alice.address, s.registrar, GRAM('200'),
            renewV2Body({ nameHash: h, numYears: 1 }), 5);
        const regTx = txs.find(t => t.dest === s.registrar.toString())!;
        const resTx = txs.find(t => t.dest === s.resolver.toString())!;
        console.log('race · registrar now', regTx.now, 'exit', regTx.exit,
                    '| resolver now', resTx.now, 'exit', resTx.exit, '| deadline', D);

        // the registrar accepted and charged
        expect(regTx.exit).toBe(0);
        expect(await regExpiry(h)).toBe(E + YEAR);
        expect((await regOwner(h)).toString()).toBe(alice.address.toString());

        // the resolver's compute phase exited clean...
        expect(resTx.exit).toBe(0);
        // ...and the message it processed was a genuine UpdateNameExpiry(E+YEAR)
        expect(resTx.body!.hash().toString('hex'))
            .toBe(updateNameExpiryBody({ labelHash: h, newExpiresAt: E + YEAR }).hash().toString('hex'));

        const t = await resTerm(h);
        console.log('race · resolver term after:', JSON.stringify(t), 'owner', (await resOwner(h))?.toString());
        // (0,false) is the "not found" signature of name_term
        expect(t).toEqual({ expiresAt: 0, resolvable: false });
        expect(await resOwner(h)).toBeNull();
        expect((await ask()).bits).toBe(0);
    });

    it('window sweep: which offsets from the deadline are destroyed, for hop=5', async () => {
        const offsets = [1, 3, 5, 6, 11, 30];
        const out: Record<number, string> = {};
        for (const off of offsets) {
            await fresh();
            const h = await register();
            const E = await regExpiry(h);
            s.bc.now = E + GRACE - off;
            await sendWithHops(alice.address, s.registrar, GRAM('200'),
                renewV2Body({ nameHash: h, numYears: 1 }), 5);
            const t = await resTerm(h);
            out[off] = t.expiresAt === 0 ? 'DELETED' : `kept(${t.expiresAt - E})`;
        }
        console.log('hop=5 sweep (seconds left in grace -> outcome):', JSON.stringify(out));
        // The far offsets must be safe or my whole harness is wrong.
        expect(out[30]).toBe(`kept(${YEAR})`);
        expect(out[11]).toBe(`kept(${YEAR})`);
    });
});

describe('verify_4 · D. is it actually a loss?', () => {
    beforeEach(fresh);

    it('after the drop the paid-up owner cannot repair, and a later renewal is a no-op', async () => {
        const h = await register();
        const E = await regExpiry(h);
        s.bc.now = E + GRACE - 3;
        await sendWithHops(alice.address, s.registrar, GRAM('200'),
            renewV2Body({ nameHash: h, numYears: 1 }), 5);
        expect(await resOwner(h)).toBeNull();

        // 1. the rightful, paid-up owner tries to re-set their wallet record
        const r1 = await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        const setExit = r1.transactions
            .filter((t: any) => t.inMessage?.info?.dest?.toString() === s.resolver.toString())
            .map((t: any) => t.description?.computePhase?.exitCode).pop();
        console.log('repair · SetRecord exit for the paid-up owner:', setExit);
        expect(setExit).toBe(404);

        // 2. a second, perfectly normal renewal a month later
        s.bc.now = (s.bc.now as number) + 30 * 86400;
        await alice.send({ to: s.registrar, value: GRAM('200'),
            body: renewV2Body({ nameHash: h, numYears: 1 }) });
        console.log('repair · resolver owner after a normal second renewal:', (await resOwner(h))?.toString() ?? 'null');
        expect(await resOwner(h)).toBeNull();
        expect((await ask()).bits).toBe(0);

        // 3. registrar and NFT still say alice owns it, paid up
        expect((await regOwner(h)).toString()).toBe(alice.address.toString());
        expect(await regExpiry(h)).toBe(E + 2 * YEAR);
    });

    it('ResyncOwner heals resolution but every record is gone', async () => {
        const h = await register();
        const E = await regExpiry(h);
        s.bc.now = E + GRACE - 3;
        await sendWithHops(alice.address, s.registrar, GRAM('200'),
            renewV2Body({ nameHash: h, numYears: 1 }), 5);
        expect(await resOwner(h)).toBeNull();

        const item = s.itemAddr(h);
        const r = await alice.send({ to: item, value: GRAM('0.3'), body: resyncOwnerBody() });
        const itemExit = r.transactions
            .filter((t: any) => t.inMessage?.info?.dest?.toString() === item.toString())
            .map((t: any) => t.description?.computePhase?.exitCode).pop();
        console.log('heal · ResyncOwner item exit', itemExit,
                    '| resolver owner after', (await resOwner(h))?.toString() ?? 'null',
                    '| record after', JSON.stringify((await ask()).addr?.toString() ?? null));
        expect(await resOwner(h)).not.toBeNull();
        expect((await ask()).addr).toBeNull();     // the wallet record did not come back

        // ...and only after that manual, undocumented heal can the owner rebuild
        const r2 = await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        const setExit = r2.transactions
            .filter((t: any) => t.inMessage?.info?.dest?.toString() === s.resolver.toString())
            .map((t: any) => t.description?.computePhase?.exitCode).pop();
        console.log('heal · SetRecord after ResyncOwner:', setExit);
        expect(setExit).toBe(0);
        expect((await ask()).addr?.toString()).toBe(alice.address.toString());
    });

    // Candidate fix, validated without touching any .tolk: have RenewName /
    // MakePermanent fan out the EXISTING SyncNameOwner op (owner + new term,
    // same SYNC_VALUE) instead of the term-only UpdateNameExpiry. V7-14 makes
    // SyncNameOwner record-preserving when the owner is unchanged, so a normal
    // renewal still costs the holder nothing — and R8-2 keeps its teeth,
    // because a genuinely stale entry with a DIFFERENT owner is still wiped.
    it('FIX CHECK: the same push as SyncNameOwner survives the race with records intact', async () => {
        const h = await register();
        const E = await regExpiry(h);
        const D = E + GRACE;
        const before = (await ask()).addr!.toString();

        // exactly the race timing: the resolver is reached one hop PAST the
        // old deadline, carrying the new term.
        s.bc.now = D + 2;
        await s.bc.sendMessage(internal({
            from: s.registrar, to: s.resolver, value: GRAM('0.012'),
            body: beginCell().storeUint(0xb2033a58, 32).storeUint(0, 64)
                .storeUint(h, 256).storeAddress(alice.address).storeUint(E + YEAR, 32).endCell(),
        }));
        console.log('fix · term', JSON.stringify(await resTerm(h)),
                    '| owner', (await resOwner(h))?.toString() ?? 'null',
                    '| record', (await ask()).addr?.toString() ?? 'null');
        expect((await resTerm(h)).expiresAt).toBe(E + YEAR);
        expect((await resOwner(h))?.toString()).toBe(alice.address.toString());
        expect((await ask()).addr?.toString()).toBe(before);   // records survived

        // and the R8-2 property the delete existed to protect still holds:
        // a stale entry whose owner has changed loses its records.
        const bob = await s.bc.treasury('bob');
        await s.bc.sendMessage(internal({
            from: s.registrar, to: s.resolver, value: GRAM('0.012'),
            body: beginCell().storeUint(0xb2033a58, 32).storeUint(0, 64)
                .storeUint(h, 256).storeAddress(bob.address).storeUint(E + YEAR, 32).endCell(),
        }));
        expect((await resOwner(h))?.toString()).toBe(bob.address.toString());
        expect((await ask()).addr).toBeNull();
    });

    it('MakePermanent variant: the same race, on a name that can never be renewed again', async () => {
        // singles are auction/adminMint only
        const NAME1 = '\u{1F680}';
        const h = regNameHash(NAME1);
        const content = uriSuffixCell(NAME1);
        await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: adminMintBody({ nameHash: h, emojiCount: 1, numYears: 1, owner: alice.address,
                name: NAME1, content,
                signature: signAttestationV2(h, 1, content, s.signer.secretKey, 4102444800, s.registrar, s.admin.address) }) });
        const E = await regExpiry(h);
        expect(E).toBeGreaterThan(0);
        s.bc.now = E + GRACE - 3;

        const txs = await sendWithHops(alice.address, s.registrar, GRAM('2000'),
            makePermanentBody(h), 5);
        const regTx = txs.find(t => t.dest === s.registrar.toString())!;
        console.log('permanent · registrar exit', regTx.exit,
                    '| resolver term', JSON.stringify(await resTerm(h)));
        expect(regTx.exit).toBe(0);

        const permR = await s.bc.runGetMethod(s.registrar, 'isPermanent', [{ type: 'int', value: h } as any]);
        expect(permR.stackReader.readBoolean()).toBe(true);
        expect(await resOwner(h)).toBeNull();

        // and renewing a permanent name is refused, so no later push can heal it
        const r2 = await alice.send({ to: s.registrar, value: GRAM('200'),
            body: renewV2Body({ nameHash: h, numYears: 1 }) });
        const rExit = r2.transactions
            .filter((t: any) => t.inMessage?.info?.dest?.toString() === s.registrar.toString())
            .map((t: any) => t.description?.computePhase?.exitCode).pop();
        console.log('permanent · renew-a-permanent exit', rExit);
        expect(rExit).toBe(442);
    });
});
