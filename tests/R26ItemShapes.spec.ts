// R26 — REGRESSION PINS FOR THE TWO ITEM ARMS THAT ATE A WALLET'S ATTACHMENT.
//
// Both are the R17-35 rule, which this file states plainly and then broke twice:
// a refusal to a WALLET-ORIGINATED message must be `rejectAndRefund`, because a
// `throw` returns the attachment only if the sender set the bounce bit, and R8-12
// measured OpenMask stripping it live.
//
// R26-3 · SetRecord checked its BIT COUNT and not its REF.
//   `record: cell?` serialises as `Maybe ^Cell`. A body of exactly 353 bits with
//   the Maybe bit SET and ZERO refs satisfied `assert(remainingBitsCount() ==
//   353)`, and then Tolk's eager load of `msg.record` reached for a ref that was
//   not there. Measured pre-R26: EXIT 9 — a bare cell-underflow, in no error
//   table, untranslatable by any front end, and fired BEFORE any owner check so
//   any sender reached it. Its sibling `ChangeDnsRecord` checks its ref count on
//   the very next line; the R23-4 note in the contract claims both were closed.
//   One was.
//
// R26-4 · the Tonkeeper Renew button threw.
//   R20-4 identified the caller exactly: Tonkeeper's nft-encoder sends
//   `op|queryId|0:256`, no ref, at 0.02 GRAM, aimed at the ITEM; tonapi renders
//   it as "Domain Renew" in every explorer. The contract must refuse it — a
//   holder tapping Renew must not silently wipe every record they own — but the
//   refusal was a `throw`. Measured pre-R26:
//       bounceable      exit 477, 0.019764 of 0.02 returned
//       NON-bounceable  exit 477, 0.000000 returned      <- the whole attachment
//   Repeatable on every tap by a confused holder. The semantics do not change in
//   R26; only the receipt does.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, Stack, exitOrRefusal, rejectionReason,
         sigUntil, regNameHash, uriSuffixCell, totalReceived } from './_fixture';
import { commitBody, commitmentHash, revealBody, signAttestationV2,
         setNftCollectionBody } from '../wrappers/EmojiRegistrarV4';
import { announceMinterBody, itemSetRecordBody } from '../wrappers/EmojiNft';

const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;   // contracts/emoji_nft_item.tolk:772
const ERR_BAD_RECORD_BODY = 418;
const ERR_RENEW_AT_REGISTRAR = 477;

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

beforeEach(async () => {
    s = await deployStack({ fund: '80' });
    alice = await s.bc.treasury('alice');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
}, 200_000);

async function registerToAlice(): Promise<Address> {
    const name = '\u{1F680}\u{1F319}';
    const nameHash = regNameHash(name);
    const salt = 12345678901234567890n;
    const content = uriSuffixCell(name);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
    s.bc.now! += 120;
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any]))
        .stackReader.readBigNumber();
    await alice.send({ to: s.registrar, value: price + GRAM('0.9'),
        body: revealBody({ nameHash, salt, emojiCount: 2, numYears: 1, newOwner: alice.address,
            name, content,
            signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(),
                s.registrar, alice.address) }) });
    return s.itemAddr(nameHash);
}

// ===========================================================================
describe('R26-3 · SetRecord: Maybe set with no ref is a legible refusal, not exit 9', () => {
    it('353 bits, Maybe = 1, zero refs -> refunded 418, NOT exit 9', async () => {
        const item = await registerToAlice();
        // the real opcode, taken from the shipped wrapper rather than a literal
        const op = itemSetRecordBody({ category: 1n, record: beginCell().endCell() })
            .beginParse().loadUint(32);

        const evil = beginCell().storeUint(op, 32).storeUint(0n, 64)
            .storeUint(1n, 256).storeBit(true).endCell();
        expect(evil.bits.length).toBe(353);
        expect(evil.refs.length).toBe(0);

        const r = await alice.send({ to: item, value: GRAM('0.1'), body: evil });
        expect(exitOrRefusal(r, item)).not.toBe(9);
        expect(rejectionReason(r, alice.address)).toBe(ERR_BAD_RECORD_BODY);
    }, 200_000);

    it('a bounce-stripping wallet gets its value back rather than losing it', async () => {
        const item = await registerToAlice();
        const op = itemSetRecordBody({ category: 1n, record: beginCell().endCell() })
            .beginParse().loadUint(32);
        const evil = beginCell().storeUint(op, 32).storeUint(0n, 64)
            .storeUint(1n, 256).storeBit(true).endCell();

        const r = await alice.send({ to: item, value: GRAM('0.1'), body: evil, bounce: false });
        // pre-R26 this path was exit 9 with the whole attachment absorbed
        expect(totalReceived(r, alice.address)).toBeGreaterThan(GRAM('0.09'));
    }, 200_000);

    it('the WELL-FORMED body still writes, so the guard is not an over-fix', async () => {
        const item = await registerToAlice();
        const rec = beginCell().storeUint(0x9fd3, 16)
            .storeAddress(alice.address).storeUint(0, 8).endCell();
        const r = await alice.send({ to: item, value: GRAM('0.1'),
            body: itemSetRecordBody({ category: 1n, record: rec }) });
        expect(exitOrRefusal(r, item)).toBe(0);
        expect(rejectionReason(r, alice.address)).toBeNull();
    }, 200_000);

    it('Maybe = 0 with no ref (a DELETE) is still accepted', async () => {
        const item = await registerToAlice();
        const r = await alice.send({ to: item, value: GRAM('0.1'),
            body: itemSetRecordBody({ category: 1n, record: null }) });
        expect(exitOrRefusal(r, item)).toBe(0);
        expect(rejectionReason(r, alice.address)).toBeNull();
    }, 200_000);
});

// ===========================================================================
describe('R26-4 · the Renew button is refused WITH a refund', () => {
    const renewBody = () => beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32)
        .storeUint(0n, 64).storeUint(0n, 256).endCell();

    it('key == 0 with no ref still refuses — the semantics do not change', async () => {
        const item = await registerToAlice();
        const r = await alice.send({ to: item, value: GRAM('0.02'), body: renewBody() });
        // the refusal is now a RejectedRefund body rather than a throw
        expect(rejectionReason(r, alice.address)).toBe(ERR_RENEW_AT_REGISTRAR);
    }, 200_000);

    it('a BOUNCE-STRIPPING wallet no longer loses the whole 0.02', async () => {
        const item = await registerToAlice();
        const r = await alice.send({ to: item, value: GRAM('0.02'),
            body: renewBody(), bounce: false });
        // pre-R26: exactly 0 returned. This is the entire point of the change.
        expect(totalReceived(r, alice.address)).toBeGreaterThan(0n);
        expect(rejectionReason(r, alice.address)).toBe(ERR_RENEW_AT_REGISTRAR);
    }, 200_000);

    it('a NON-owner is refused too, and still gets the refund', async () => {
        const item = await registerToAlice();
        const mallory = await s.bc.treasury('mallory');
        const r = await mallory.send({ to: item, value: GRAM('0.02'),
            body: renewBody(), bounce: false });
        expect(totalReceived(r, mallory.address)).toBeGreaterThan(0n);
    }, 200_000);

    it('a real ChangeDnsRecord write is unaffected', async () => {
        const item = await registerToAlice();
        const rec = beginCell().storeUint(0x9fd3, 16)
            .storeAddress(alice.address).storeUint(0, 8).endCell();
        const body = beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0n, 64)
            .storeUint(1n, 256).storeRef(rec).endCell();
        const r = await alice.send({ to: item, value: GRAM('0.1'), body });
        expect(exitOrRefusal(r, item)).toBe(0);
        expect(rejectionReason(r, alice.address)).toBeNull();
    }, 200_000);
});
