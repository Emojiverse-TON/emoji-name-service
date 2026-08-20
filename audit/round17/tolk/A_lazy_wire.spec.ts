// R17 · TOLK LANGUAGE LAYER · A — `lazy` wire-format consequences, measured.
//
// The pinned stdlib says it outright
// (node_modules/@ton/tolk-js/dist/tolk-stdlib/common.tolk:451-458):
//
//     struct UnpackOptions {
//         /// after finished reading all fields ... call [slice.assertEnd] ...
//         /// note: `lazy` ignores this option, because it reads fields on demand
//         ///       or even skips them
//         assertEndAfterReading: bool = true
//     }
//
// Every one of the seven contracts routes with `lazy <Union>.fromSlice(in.body)`
// and none of them calls `forceLoadLazyObject().assertEnd()`. So on every path,
// (a) any declared field that is not READ is not validated and — if it is the
// trailing field — need not be present at all, and (b) arbitrary trailing bits
// and refs are accepted.
//
// These tests measure what that is worth on the real bytecode.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import {
    deployStack, GRAM, Stack, exitOf, rejectionReason, sigUntil, regNameHash,
    uriSuffixCell, attest,
} from '../../../tests/_fixture';
import {
    RegV4Op, withdrawFeesBody, setFeeDestinationBody, commitBody, commitmentHash,
    revealBody, lockPricesBody,
} from '../../../wrappers/EmojiRegistrarV4';

const NAME = '\u{1F680}\u{1F319}';          // 🚀🌙
const g = (n: bigint) => (Number(n) / 1e9).toFixed(9);

let s: Stack;
let admin: SandboxContract<TreasuryContract>;
let payee: SandboxContract<TreasuryContract>;
let decoy: SandboxContract<TreasuryContract>;
let user: SandboxContract<TreasuryContract>;

async function raw(from: Address, to: Address, value: bigint, body: Cell, bounce = true) {
    return s.bc.sendMessage(internal({ from, to, value, body, bounce }));
}
async function freeBalance(): Promise<bigint> {
    const r = await s.bc.runGetMethod(s.registrar, 'freeBalance', []);
    return r.stackReader.readBigNumber();
}

beforeEach(async () => {
    s = await deployStack({ withCollection: true, withResolver: false });
    admin = s.admin;
    payee = await s.bc.treasury('payee');
    decoy = await s.bc.treasury('decoy');
    user = await s.bc.treasury('user');
});

describe('A1 · WithdrawFees declares a `to` address on the wire that the contract never reads', () => {
    it('the money goes to cfg.feeDestination, NOT to the `to` field the wrapper insists on', async () => {
        // point feeDestination at `payee`
        await raw(admin.address, s.registrar, GRAM('0.2'), setFeeDestinationBody(payee.address));
        const free = await freeBalance();
        const amount = free / 2n;

        const payeeBefore = await s.bc.getContract(payee.address).then(c => c.balance);
        const decoyBefore = await s.bc.getContract(decoy.address).then(c => c.balance);

        // wrappers/EmojiRegistrarV4.ts:702 REQUIRES a `to`. Name a different address.
        const r = await raw(admin.address, s.registrar, GRAM('0.2'),
                            withdrawFeesBody(amount, decoy.address));
        expect(exitOf(r, s.registrar)).toBe(0);

        const payeeAfter = await s.bc.getContract(payee.address).then(c => c.balance);
        const decoyAfter = await s.bc.getContract(decoy.address).then(c => c.balance);

        console.log(`\n  free balance          ${g(free)} GRAM`);
        console.log(`  withdrawFeesBody(amount=${g(amount)}, to=decoy)`);
        console.log(`  decoy  (the \`to\` field) ${g(decoyBefore)} -> ${g(decoyAfter)}   delta ${g(decoyAfter - decoyBefore)}`);
        console.log(`  payee  (feeDestination) ${g(payeeBefore)} -> ${g(payeeAfter)}   delta ${g(payeeAfter - payeeBefore)}`);

        expect(decoyAfter - decoyBefore).toBe(0n);          // the named recipient gets nothing
        expect(payeeAfter - payeeBefore).toBeGreaterThan(amount - toNano('0.01'));
    });

    it('and the body is accepted with `to` OMITTED ENTIRELY — a money-moving op with a short body', async () => {
        await raw(admin.address, s.registrar, GRAM('0.2'), setFeeDestinationBody(payee.address));
        const free = await freeBalance();
        const amount = free / 2n;

        // op(32) + queryId(64) + amount(coins). NO address. 96 + varuint bits only.
        const short = beginCell().storeUint(RegV4Op.withdrawFees, 32).storeUint(0n, 64)
            .storeCoins(amount).endCell();
        const full = withdrawFeesBody(amount, decoy.address);
        console.log(`\n  full  body ${full.bits.length} bits  hash ${full.hash().toString('hex').slice(0, 16)}`);
        console.log(`  short body ${short.bits.length} bits  hash ${short.hash().toString('hex').slice(0, 16)}`);

        const before = await s.bc.getContract(payee.address).then(c => c.balance);
        const r = await raw(admin.address, s.registrar, GRAM('0.2'), short);
        const after = await s.bc.getContract(payee.address).then(c => c.balance);
        console.log(`  exit ${exitOf(r, s.registrar)}   payee delta ${g(after - before)} GRAM`);
        expect(exitOf(r, s.registrar)).toBe(0);
        expect(after - before).toBeGreaterThan(amount - toNano('0.01'));
    });

    it('and with 700 bits of attacker-chosen trailing garbage after `to`', async () => {
        await raw(admin.address, s.registrar, GRAM('0.2'), setFeeDestinationBody(payee.address));
        const free = await freeBalance();
        const amount = free / 2n;

        const junk = beginCell()
            .storeUint(RegV4Op.withdrawFees, 32).storeUint(0n, 64)
            .storeCoins(amount).storeAddress(decoy.address);
        // fill the rest of the cell with 1s
        const room = 1023 - junk.bits;
        for (let i = 0; i < room; i++) junk.storeBit(1);
        const body = junk.endCell();
        console.log(`\n  padded body ${body.bits.length} bits (cell max 1023), refs ${body.refs.length}`);

        const before = await s.bc.getContract(payee.address).then(c => c.balance);
        const r = await raw(admin.address, s.registrar, GRAM('0.2'), body);
        const after = await s.bc.getContract(payee.address).then(c => c.balance);
        console.log(`  exit ${exitOf(r, s.registrar)}   payee delta ${g(after - before)} GRAM`);
        expect(exitOf(r, s.registrar)).toBe(0);
        expect(after - before).toBeGreaterThan(amount - toNano('0.01'));
    });
});

describe('A2 · one-way irreversible admin ops accept a bare 32-bit body', () => {
    it('LockPrices freezes every buy-side price forever from a body carrying nothing but the opcode', async () => {
        const bare = beginCell().storeUint(RegV4Op.lockPrices, 32).endCell();
        console.log(`\n  wrapper body ${lockPricesBody().bits.length} bits; bare body ${bare.bits.length} bits`);
        const r = await raw(admin.address, s.registrar, GRAM('0.2'), bare);
        console.log(`  exit ${exitOf(r, s.registrar)}`);
        expect(exitOf(r, s.registrar)).toBe(0);
        const locked = await s.bc.runGetMethod(s.registrar, 'pricesLocked', []);
        expect(locked.stackReader.readBoolean()).toBe(true);
    });
});

describe('A3 · a body TOO SHORT to parse defeats the R8-12 refundAndStop conversion', () => {
    it('Reveal truncated by one bit throws exit 9 BEFORE any guard runs — full payment confiscated', async () => {
        const nameHash = regNameHash(NAME);
        const salt = 0x1234n;
        const cmt = commitmentHash(nameHash, salt, user.address);
        await raw(user.address, s.registrar, GRAM('0.1'), commitBody(cmt));
        s.bc.now! += 120;

        const content = uriSuffixCell('a.json');
        const sig = attest(nameHash, 2, content, s.signer.secretKey, sigUntil(s.bc), s.registrar,
                           user.address);   // R24-1: `user` sends the reveal
        const good = revealBody({
            nameHash, salt, emojiCount: 2, numYears: 1, name: NAME,
            newOwner: user.address, content, signature: sig, sigValidUntil: sigUntil(s.bc),
        });

        // rebuild the SAME body one bit short of `sigValidUntil` (the compiler
        // loads all ten fields in one block at the first field access, see the
        // Fift at emoji_registrar_v4 opcode 0x00000011)
        const b = beginCell().storeUint(RegV4Op.reveal, 32).storeUint(0n, 64)
            .storeUint(nameHash, 256).storeUint(salt, 256)
            .storeUint(2, 16).storeUint(1, 16)
            .storeUint(BigInt(sigUntil(s.bc)) >> 1n, 63);        // ONE BIT SHORT
        for (const r of good.refs) b.storeRef(r);
        const truncated = b.endCell();
        console.log(`\n  well-formed Reveal ${good.bits.length} bits / ${good.refs.length} refs`);
        console.log(`  truncated Reveal   ${truncated.bits.length} bits / ${truncated.refs.length} refs`);

        // control: the SAME payment against the WELL-FORMED body but a policy the
        // contract refuses (single-emoji tier) comes back via RejectedRefund.
        const value = GRAM('30');
        const regBefore = await s.bc.getContract(s.registrar).then(c => c.balance);
        const r = await raw(user.address, s.registrar, value, truncated, /* bounce */ false);
        const regAfter = await s.bc.getContract(s.registrar).then(c => c.balance);

        const exit = exitOf(r, s.registrar);
        const refusal = rejectionReason(r, user.address);
        // did anything at all leave the registrar?
        const out = r.transactions.flatMap((t: any) => t.outMessages
            ? [...t.outMessages.values()] : [])
            .filter((m: any) => m.info?.dest?.equals?.(user.address));
        console.log(`  registrar exit ${exit}   RejectedRefund reason ${refusal}   outbound msgs to sender ${out.length}`);
        console.log(`  registrar balance ${g(regBefore)} -> ${g(regAfter)}   KEPT ${g(regAfter - regBefore)} of the ${g(value)} sent`);

        expect(exit).toBe(9);                 // cell underflow, not a catalogued ERR_*
        expect(refusal).toBeNull();           // NO RejectedRefund: the parse died first
        expect(out.length).toBe(0);           // nothing goes home
        expect(regAfter - regBefore).toBeGreaterThan(GRAM('29'));   // the payment stays
    });
});

describe('A4 · trailing garbage on a user-facing op', () => {
    it('Commit accepts 600 bits of trailing data and a stray ref; the body hash is attacker-controlled', async () => {
        const cmt = 0xdeadbeefn;
        const clean = commitBody(cmt);
        const padded = (() => {
            const b = beginCell().storeUint(RegV4Op.commit, 32).storeUint(0n, 64).storeUint(cmt, 256);
            for (let i = 0; i < 600; i++) b.storeBit(i % 3 === 0);
            b.storeRef(beginCell().storeUint(0xbadc0de, 32).endCell());
            return b.endCell();
        })();
        console.log(`\n  clean  ${clean.bits.length} bits / ${clean.refs.length} refs  hash ${clean.hash().toString('hex').slice(0, 16)}`);
        console.log(`  padded ${padded.bits.length} bits / ${padded.refs.length} refs  hash ${padded.hash().toString('hex').slice(0, 16)}`);
        expect(clean.hash().equals(padded.hash())).toBe(false);

        const r = await raw(user.address, s.registrar, GRAM('0.1'), padded);
        console.log(`  exit ${exitOf(r, s.registrar)}`);
        expect(exitOf(r, s.registrar)).toBe(0);
        // the commitment really landed
        const got = await s.bc.runGetMethod(s.registrar, 'commitmentAt', [{ type: 'int', value: cmt }]);
        expect(got.stackReader.readNumber()).toBeGreaterThan(0);
    });
});
