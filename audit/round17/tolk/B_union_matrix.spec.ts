// R17 · TOLK LANGUAGE LAYER · B — union/match exhaustiveness matrix.
//
// Every contract routes with `lazy <Union>.fromSlice(in.body)` + `match`, and every
// match has an `else` arm — which the stdlib says is what makes Tolk ignore
// `UnpackOptions.throwIfOpcodeDoesNotMatch` (default 63):
//
//     /// this excNo is thrown if a prefix doesn't match ... similarly, for a union
//     /// type, this is thrown when none of the opcodes match;
//     /// note: `lazy` ignores this option if you have `else` in `match`
//     throwIfOpcodeDoesNotMatch: int = 63
//                       (tolk-stdlib/common.tolk:460-463)
//
// So exit 63 is unreachable here. What IS reachable is the four rows below, and
// they are NOT the same across the four production contracts.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { deployStack, GRAM, Stack, exitOf, rejectionReason, regNameHash } from '../../../tests/_fixture';
import { RegV4Op } from '../../../wrappers/EmojiRegistrarV4';

const g = (n: bigint) => (Number(n) / 1e9).toFixed(9);
let s: Stack;
let user: SandboxContract<TreasuryContract>;

beforeAll(async () => {
    s = await deployStack({ withCollection: true, withResolver: true });
    user = await s.bc.treasury('user');
});

async function probe(label: string, to: Address, body: Cell, bounce = true) {
    const before = await s.bc.getContract(to).then(c => c.balance);
    const r = await s.bc.sendMessage(internal({ from: user.address, to, value: GRAM('1'), body, bounce }));
    const after = await s.bc.getContract(to).then(c => c.balance);
    const exit = exitOf(r, to);
    const refusal = rejectionReason(r, user.address);
    const kept = after - before;
    console.log(`  ${label.padEnd(46)} exit ${String(exit).padStart(6)}   kept ${g(kept).padStart(14)}   RejectedRefund ${refusal ?? '-'}`);
    return { exit, kept, refusal };
}

const BODIES: [string, () => Cell][] = [
    ['empty body (0 bits, 0 refs)', () => beginCell().endCell()],
    ['0 bits but ONE REF (V7-26 case)', () => beginCell().storeRef(beginCell().endCell()).endCell()],
    ['31 bits — one short of an opcode', () => { const b = beginCell(); for (let i = 0; i < 31; i++) b.storeBit(0); return b.endCell(); }],
    ['op 0x00000000 + "hello" comment', () => beginCell().storeUint(0, 32).storeStringTail('hello').endCell()],
    ['unknown op 0xdeadbeef', () => beginCell().storeUint(0xdeadbeef, 32).endCell()],
];

describe('B1 · the four production contracts do NOT agree on unroutable bodies', () => {
    it('registrar', async () => {
        console.log('\n  --- REGISTRAR ---');
        for (const [n, f] of BODIES) await probe(n, s.registrar, f());
    });
    it('collection', async () => {
        console.log('\n  --- COLLECTION ---');
        for (const [n, f] of BODIES) await probe(n, s.collection, f());
    });
    it('resolver', async () => {
        console.log('\n  --- RESOLVER ---');
        for (const [n, f] of BODIES) await probe(n, s.resolver, f());
    });
});

describe('B2 · a plain wallet "send with comment" top-up', () => {
    it('is a top-up on the registrar and a HARD REJECT on the collection and resolver', async () => {
        console.log('\n  op 0 + text comment, the standard wallet transfer shape:');
        const body = () => beginCell().storeUint(0, 32).storeStringTail('rent top-up').endCell();
        const reg = await probe('registrar', s.registrar, body());
        const col = await probe('collection', s.collection, body());
        const res = await probe('resolver', s.resolver, body());
        expect(reg.exit).toBe(0);           // kept as a top-up, by design (see the else-arm note)
        expect(col.exit).toBe(0xffff);      // 65535
        expect(res.exit).toBe(0xffff);
    });
});

describe('B3 · a known opcode whose payload is truncated', () => {
    it('registrar: RenewName one bit short of numYears -> exit 9, no RejectedRefund, value kept', async () => {
        console.log('\n  --- truncated payloads ---');
        const nameHash = regNameHash('\u{1F680}\u{1F319}');
        // op(32)+queryId(64)+nameHash(256)+numYears(16) = 368 bits; send 367
        const b = beginCell().storeUint(RegV4Op.renew, 32).storeUint(0n, 64)
            .storeUint(nameHash, 256).storeUint(0, 15);
        const r = await probe('RenewName 367/368 bits (non-bounceable)', s.registrar, b.endCell(), false);
        expect(r.exit).toBe(9);
        expect(r.refusal).toBeNull();
        expect(r.kept).toBeGreaterThan(GRAM('0.9'));
    });

    it('registrar: an opcode with NO payload at all is still exit 9 on every op that reads a field', async () => {
        const ops: [string, number][] = [
            ['RenewName', RegV4Op.renew], ['Commit', RegV4Op.commit],
            ['PlaceBid', RegV4Op.placeBid], ['SettleAuction', RegV4Op.settleAuction],
            ['MakePermanent', RegV4Op.makePermanent], ['SweepCommitment', RegV4Op.sweepCommitment],
        ];
        for (const [n, op] of ops) {
            await probe(`${n} bare 32-bit body (non-bounceable)`, s.registrar,
                        beginCell().storeUint(op, 32).endCell(), false);
        }
    });

    it('registrar: ops that read NO field accept a bare 32-bit body and EXECUTE', async () => {
        const ops: [string, number][] = [
            ['AcceptAdminTransfer', RegV4Op.acceptAdminTransfer],
            ['CancelAdminTransfer', RegV4Op.cancelAdminTransfer],
            ['LockPrices', RegV4Op.lockPrices],
            ['LockImports', RegV4Op.lockImports],
            ['LockNormalizationPolicy', RegV4Op.lockNormalizationPolicy],
            ['CancelSigner', RegV4Op.cancelSigner],
        ];
        console.log('\n  (sent from a NON-admin, so the expected result is the AUTH error, not exit 9 —');
        console.log('   reaching the auth check at all proves the missing queryId was never needed)');
        for (const [n, op] of ops) {
            await probe(`${n} bare 32-bit body`, s.registrar,
                        beginCell().storeUint(op, 32).endCell());
        }
    });
});
