import { announceMinterBody } from '../wrappers/EmojiNft';
// R8NonBounceable.spec.ts — R8-12. The bounce flag is the SENDER's, not ours.
//
// VERIFIED ON A LIVE LOCAL NETWORK, 2026-07-31. OpenMask — the wallet this
// project forked for its own demo — was handed the EQ (bounceable) form of an
// address and sent the message NON-bounceable anyway. 0.05 TON to an
// uninitialised address stayed there instead of bouncing:
//
//     "balance":"50000000"  "state":"uninitialized"
//
// Every guard in the paid handlers used to be `assert … throw`, which refunds
// ONLY on a bounceable inbound. So a buyer revealing one second early lost the
// whole registration payment, and a bidder losing a race lost their bid.
//
// "Require bounceable" cannot fix it — the throw that would enforce it is
// defeated by the same bit. The fix is to refund and return.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { deployStack, GRAM, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody, placeBidBody,
} from '../wrappers/EmojiRegistrarV4';

const OP_REJECTED_REFUND = 0x7e3a11c5;
const ERR_COMMIT_TOO_NEW = 414;      // emoji_registrar_v4.tolk:272
const ERR_NO_AUCTION = 429;          // emoji_registrar_v4.tolk:295
let s: Stack;
let buyer: SandboxContract<TreasuryContract>;
const NAME = '\u{1F680}\u{1F319}';

/** Exactly what OpenMask does: bounce = false. */
function nonBounceable(to: Address, value: bigint, body: Cell) {
    return internal({ from: buyer.address, to, value, body, bounce: false });
}

function refundOf(r: { transactions: any[] }, to: Address) {
    for (const t of r.transactions) {
        for (const m of (t.outMessages?.values?.() ?? [])) {
            const info: any = (m as any).info;
            if (info?.dest?.toString() !== to.toString()) continue;
            const b = (m as any).body as Cell;
            const sl = b.beginParse();
            if (sl.remainingBits < 32) continue;
            if (sl.loadUint(32) !== OP_REJECTED_REFUND) continue;
            sl.loadUint(64);
            return { value: info.value.coins as bigint, reason: sl.loadUint(32) };
        }
    }
    return null;
}

beforeEach(async () => {
    s = await deployStack();
    buyer = await s.bc.treasury('buyer');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
});

describe('R8-12 · a rejected registration returns the money, bounceable or not', () => {
    it('revealing too early from a NON-BOUNCEABLE wallet refunds the payment', async () => {
        const h = regNameHash(NAME);
        const salt = 0xfeedn;
        const content = uriSuffixCell(NAME);
        await s.bc.sendMessage(nonBounceable(s.registrar, GRAM('0.1'),
            commitBody(commitmentHash(h, salt, buyer.address))));

        // no waiting: this is the most likely failure in the system
        const before = await buyer.getBalance();
        const r = await s.bc.sendMessage(nonBounceable(s.registrar, GRAM('110'),
            revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NAME, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar,
                                             buyer.address) })));   // R24-1: bound to the payer

        const refund = refundOf(r, buyer.address);
        expect(refund, 'the buyer must get a refund message').not.toBeNull();
        expect(refund!.reason, 'and it must say why').toBe(ERR_COMMIT_TOO_NEW);
        // nearly all of it comes back — only the gas actually burned is kept
        expect(refund!.value).toBeGreaterThan(GRAM('109'));
        expect(await buyer.getBalance()).toBeGreaterThan(before - GRAM('1'));

        // and nothing was issued
        const reg = await s.bc.runGetMethod(s.registrar, 'isRegistered', [{ type: 'int', value: h } as any]);
        expect(reg.stackReader.readBoolean()).toBe(false);
    });

    it('a losing bid from a NON-BOUNCEABLE wallet is returned, not kept', async () => {
        const h = regNameHash(NAME);
        // no auction exists for this name
        const before = await buyer.getBalance();
        const r = await s.bc.sendMessage(nonBounceable(s.registrar, GRAM('300'), placeBidBody(h)));
        const refund = refundOf(r, buyer.address);
        expect(refund, 'a bid on a lot that does not exist must be returned').not.toBeNull();
        expect(refund!.reason).toBe(ERR_NO_AUCTION);
        expect(refund!.value).toBeGreaterThan(GRAM('299'));
        expect(await buyer.getBalance()).toBeGreaterThan(before - GRAM('1.5'));
    });

    it('a BOUNCEABLE wallet is unaffected — the refund path is additive', async () => {
        const h = regNameHash(NAME);
        const salt = 0xbeadn;
        const content = uriSuffixCell(NAME);
        await buyer.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, salt, buyer.address)) });
        const r = await buyer.send({ to: s.registrar, value: GRAM('110'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NAME, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
        const refund = refundOf(r, buyer.address);
        expect(refund).not.toBeNull();
        expect(refund!.reason).toBe(ERR_COMMIT_TOO_NEW);
    });

    it('a VALID reveal still succeeds — the happy path is untouched', async () => {
        const h = regNameHash(NAME);
        const salt = 0xc0den;
        const content = uriSuffixCell(NAME);
        await buyer.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, salt, buyer.address)) });
        s.bc.now! += 120;
        await buyer.send({ to: s.registrar, value: GRAM('120'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NAME, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
        const reg = await s.bc.runGetMethod(s.registrar, 'isRegistered', [{ type: 'int', value: h } as any]);
        expect(reg.stackReader.readBoolean()).toBe(true);
    });
});
