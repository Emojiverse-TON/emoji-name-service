// R26-5 / R26-6 — THE LAST TWO WALLET-REACHABLE CELL UNDERFLOWS.
//
// Found by the R26 arithmetic/shape fuzz campaign (audit/round26/arith), not by
// hand — which is the point. R21-2, R23-4, R26-3 and now these two are one bug
// repeated in five arms across four contracts:
//
//     Tolk's `lazy` load fires at FIRST FIELD ACCESS. If the first field read on
//     an arm sits behind no length guard, a short body underflows there — exit 9,
//     a bare cell-underflow that is in no error table, that no front end can
//     translate, and that fires BEFORE any sender or owner check, so anyone
//     reaches it. R8-12 measured a real wallet stripping the bounce bit, so the
//     attachment is absorbed rather than returned.
//
// R26-5 · emoji_nft_collection.tolk `SyncOwner`. `msg.index` is read on the line
// after the arm opens. Measured pre-fix on build 83BF3A15, 32-bit body, plain
// treasury wallet, 0.1 GRAM:
//
//     bounceable      exit 9, 0.099852599 returned
//     NON-bounceable  exit 9, 0.000000000 returned      <- absorbed
//
// Worse here than elsewhere: the collection is a one-way value sink — six sends,
// all mode 64 with value 0, no withdraw op, no RAWRESERVE, no setCode — so what
// it absorbs is burned, not merely misplaced. And its immediate neighbour
// `AskRoyaltyParams` takes exactly this guard, added by R23-4, for exactly this
// reason.
//
// R26-6 · emoji_resolver_v2.tolk `SetRecord`. Same shape; `ERR_BAD_BODY = 468`
// was declared in that file and never thrown. R23-3 swept the contract's `else`
// arm and not its known ops. The resolver is legacy and inert (preflight D-1
// pins `resolverCount() == 0`), but it ships as one of the four contracts.
import { describe, it, expect, beforeEach } from 'vitest';
import { beginCell, Address } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, Stack, exitOrRefusal, rejectionReason,
         totalReceived } from './_fixture';

const OP_SYNC_OWNER      = 0x4d92bb13;   // emoji_nft_collection.tolk:468
const OP_ASK_ROYALTY     = 0x693d3950;   // TEP-66, the R23-4-guarded neighbour
const OP_RES_SET_RECORD  = 0xd4255c7a;   // emoji_resolver_v2.tolk:196
const ERR_BAD_BODY       = 468;

let s: Stack;
let mallory: SandboxContract<TreasuryContract>;

beforeEach(async () => {
    s = await deployStack({ fund: '80', withResolver: true });
    mallory = await s.bc.treasury('mallory');
}, 200_000);

/** every body shape the fuzzer used to reach the underflow */
const shortBodies = (op: number) => [
    ['op only            ', beginCell().storeUint(op, 32).endCell()],
    ['op + 32 bits       ', beginCell().storeUint(op, 32).storeUint(0, 32).endCell()],
    ['op + queryId       ', beginCell().storeUint(op, 32).storeUint(0n, 64).endCell()],
    ['op + queryId + 128 ', beginCell().storeUint(op, 32).storeUint(0n, 64)
                                       .storeUint(0n, 128).endCell()],
] as [string, any][];

// ===========================================================================
describe('R26-5 · collection SyncOwner refuses a short body legibly', () => {
    it('no short body produces a bare exit 9, on either bounce setting', async () => {
        for (const [label, body] of shortBodies(OP_SYNC_OWNER)) {
            for (const bounce of [true, false]) {
                const r = await mallory.send({ to: s.collection, value: GRAM('0.1'), body, bounce });
                const exit = exitOrRefusal(r, s.collection);
                expect(exit, `${label} bounce=${bounce} must not be exit 9`).not.toBe(9);
                expect(rejectionReason(r, mallory.address),
                    `${label} bounce=${bounce}`).toBe(ERR_BAD_BODY);
            }
        }
    }, 300_000);

    it('a BOUNCE-STRIPPING sender gets its value back — this is the money half', async () => {
        const body = beginCell().storeUint(OP_SYNC_OWNER, 32).endCell();
        const r = await mallory.send({ to: s.collection, value: GRAM('0.1'), body, bounce: false });
        // pre-R26-5: exactly 0 returned, and burned, because the collection has
        // no path that can ever send its own balance out.
        expect(totalReceived(r, mallory.address)).toBeGreaterThan(GRAM('0.09'));
    }, 200_000);

    it('a WELL-FORMED SyncOwner from a stranger still reaches the sender check', async () => {
        // 651 bits, 0 refs — the only legitimate shape. The guard must let it
        // through so the arm can answer with its own code, not with 468.
        const body = beginCell().storeUint(OP_SYNC_OWNER, 32).storeUint(0n, 64)
            .storeUint(123n, 256).storeAddress(mallory.address).storeUint(0, 32).endCell();
        expect(body.bits.length).toBe(651);
        const r = await mallory.send({ to: s.collection, value: GRAM('0.1'), body });
        expect(exitOrRefusal(r, s.collection)).not.toBe(9);
        // it is not the item for that index, so it is refused as NOT_ITEM — the
        // pre-existing behaviour, deliberately unchanged by the shape guard.
        expect(rejectionReason(r, mallory.address)).not.toBe(ERR_BAD_BODY);
    }, 200_000);

    it('the R23-4 neighbour still behaves identically — the contrast that named this', async () => {
        const body = beginCell().storeUint(OP_ASK_ROYALTY, 32).endCell();
        for (const bounce of [true, false]) {
            const r = await mallory.send({ to: s.collection, value: GRAM('0.1'), body, bounce });
            expect(exitOrRefusal(r, s.collection)).not.toBe(9);
            expect(rejectionReason(r, mallory.address)).toBe(ERR_BAD_BODY);
        }
    }, 200_000);
});

// ===========================================================================
describe('R26-6 · resolver SetRecord refuses a short body legibly', () => {
    it('no short body produces a bare exit 9, on either bounce setting', async () => {
        const resolver = s.resolver;
        for (const [label, body] of shortBodies(OP_RES_SET_RECORD)) {
            for (const bounce of [true, false]) {
                const r = await mallory.send({ to: resolver, value: GRAM('0.1'), body, bounce });
                expect(exitOrRefusal(r, resolver), `${label} bounce=${bounce}`).not.toBe(9);
                expect(rejectionReason(r, mallory.address),
                    `${label} bounce=${bounce}`).toBe(ERR_BAD_BODY);
            }
        }
    }, 300_000);

    it('the R26-3 shape — full length, Maybe SET, no ref — is refused too', async () => {
        const resolver = s.resolver;
        // 609 bits exactly, Maybe bit set, ZERO refs: passes any length-only
        // assert and then underflows on the eager load. This is the mutation that
        // defeated the item's 353-bit assert in R26-3.
        const body = beginCell().storeUint(OP_RES_SET_RECORD, 32).storeUint(0n, 64)
            .storeUint(1n, 256).storeUint(1n, 256).storeBit(true).endCell();
        expect(body.bits.length).toBe(609);
        expect(body.refs.length).toBe(0);
        const r = await mallory.send({ to: resolver, value: GRAM('0.1'), body, bounce: false });
        expect(exitOrRefusal(r, resolver)).not.toBe(9);
        expect(rejectionReason(r, mallory.address)).toBe(ERR_BAD_BODY);
        expect(totalReceived(r, mallory.address)).toBeGreaterThan(GRAM('0.09'));
    }, 200_000);

    it('a WELL-FORMED SetRecord is not caught by the guard', async () => {
        const resolver = s.resolver;
        const rec = beginCell().storeUint(0x9fd3, 16).storeAddress(mallory.address)
            .storeUint(0, 8).endCell();
        const body = beginCell().storeUint(OP_RES_SET_RECORD, 32).storeUint(0n, 64)
            .storeUint(1n, 256).storeUint(1n, 256).storeMaybeRef(rec).endCell();
        expect(body.bits.length).toBe(609);
        const r = await mallory.send({ to: resolver, value: GRAM('0.1'), body });
        expect(exitOrRefusal(r, resolver)).not.toBe(9);
        // mallory owns no name here, so it is refused for THAT reason, not shape
        expect(rejectionReason(r, mallory.address)).not.toBe(ERR_BAD_BODY);
    }, 200_000);
});
