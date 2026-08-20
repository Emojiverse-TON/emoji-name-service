import { announceMinterBody } from '../../../wrappers/EmojiNft';
// R18-B — ADDRESS AND INPUT GUARDS: B1 (SetNftCollection), B2 (SetFeeDestination),
// B3 (zero hashes across the family), B4 (WithdrawFees.to).
//
// Every one of these is a one-line refusal, so the interesting half of the file is
// the OVER-FIX CONTROLS: the honest value must still be accepted on every setter,
// and an ordinary registration/withdrawal must still work end to end afterwards.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    deployStack, Stack, GRAM, ERR, exitOf, refusal, getInt, balanceOf, totalReceived, regNameHash,
    uriSuffixCell, signAttestationV2, ATT_PURPOSE, sigUntil, genName,
} from './_r18r';
import {
    setNftCollectionBody, setFeeDestinationBody, addResolverBody, setPartnerBody,
    setReferrerRateBody, initiateAdminTransferBody, withdrawFeesBody, commitBody,
    commitmentHash, revealBody, RegV4Op,
} from '../../../wrappers/EmojiRegistrarV4';

const zeroAddr = (wc = 0) => new Address(wc, Buffer.alloc(32, 0));
const wcAddr = (wc: number, fill = 0x11) => new Address(wc, Buffer.alloc(32, fill));

describe('B1 — SetNftCollection: zero, self, workchain (R17-9)', () => {
    it('refuses the zero hash (422), itself (467) and a non-basechain address (461)', async () => {
        const s = await deployStack({ withCollection: false });
        const z = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(zeroAddr()) });
        expect(exitOf(z, s.registrar)).toBe(ERR.zeroAddress);

        const self = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(s.registrar) });
        expect(exitOf(self, s.registrar)).toBe(ERR.selfReference);

        for (const wc of [-1, 5, 127]) {
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
                body: setNftCollectionBody(wcAddr(wc)) });
            expect(exitOf(r, s.registrar), `wc ${wc}`).toBe(ERR.badPartnerWc);
        }
        // none of the four may have landed
        expect((await s.bc.runGetMethod(s.registrar, 'nftCollection')).stackReader.readAddressOpt()).toBe(null);
    });

    it('OVER-FIX CONTROL: the real collection still wires, and a name still mints through it', async () => {
        const s = await deployStack({ withCollection: true });
        const w = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        expect(exitOf(w, s.registrar)).toBe(0);

        const alice = await s.bc.treasury('b1alice');
        const name = genName(3);
        const h = regNameHash(name);
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
                           body: commitBody(commitmentHash(h, 1n, alice.address)) });
        s.bc.now = (s.bc.now as number) + 120;
        const until = sigUntil(s.bc);
        const c = uriSuffixCell(name);
        const r = await alice.send({ to: s.registrar, value: GRAM('30'), body: revealBody({
            nameHash: h, salt: 1n, emojiCount: 2, numYears: 1, sigValidUntil: until,
            newOwner: alice.address, name, content: c,
            signature: signAttestationV2(h, 2, c, s.signer.secretKey, until, s.registrar, alice.address),
        }) });
        expect(exitOf(r, s.registrar)).toBe(0);
        expect(await getInt(s.bc, s.registrar, 'isRegistered', [{ type: 'int', value: h } as any])).toBe(-1n);
        // the item really exists
        const item = await s.bc.getContract(s.itemAddr(h));
        expect(item.accountState?.type).toBe('active');
    });
});

describe('B2 — SetFeeDestination: zero, workchain, siblings (R17-20)', () => {
    it('refuses zero (422), wc 5 / masterchain (461), self and the collection (467)', async () => {
        const s = await deployStack();
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });

        const cases: [string, Address, number][] = [
            ['zero', zeroAddr(), ERR.zeroAddress],
            ['wc 5', wcAddr(5), ERR.badPartnerWc],
            ['masterchain', wcAddr(-1), ERR.badPartnerWc],
            ['self', s.registrar, ERR.selfReference],
            ['collection', s.collection, ERR.selfReference],
        ];
        for (const [tag, addr, want] of cases) {
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setFeeDestinationBody(addr) });
            expect(exitOf(r, s.registrar), tag).toBe(want);
        }
        const fd = (await s.bc.runGetMethod(s.registrar, 'feeDestination')).stackReader.readAddress();
        expect(fd.toString()).toBe(s.admin.address.toString());
    });

    it('OVER-FIX CONTROL: an ordinary treasury rotation still works and a withdrawal reaches it', async () => {
        const s = await deployStack();
        const treasury = await s.bc.treasury('b2treasury');
        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setFeeDestinationBody(treasury.address) });
        expect(exitOf(r, s.registrar)).toBe(0);

        const free = await getInt(s.bc, s.registrar, 'freeBalance');
        expect(free).toBeGreaterThan(GRAM('1'));
        const before = await balanceOf(s.bc, treasury.address);
        const w = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
            body: withdrawFeesBody(GRAM('1'), treasury.address) });
        expect(exitOf(w, s.registrar)).toBe(0);
        const after = await balanceOf(s.bc, treasury.address);
        expect(after - before).toBeGreaterThan(GRAM('0.99'));
    });
});

describe('B3 — zero-hash guards across the payout family (R17-21)', () => {
    it('AddResolver / SetPartner / SetReferrerRate refuse the zero hash (422)', async () => {
        const s = await deployStack();
        const a = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(zeroAddr()) });
        expect(exitOf(a, s.registrar)).toBe(ERR.zeroAddress);
        expect(await getInt(s.bc, s.registrar, 'resolverCount')).toBe(0n);

        const p = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(zeroAddr(), 3000) });
        expect(exitOf(p, s.registrar)).toBe(ERR.zeroAddress);
        const share = await s.bc.runGetMethod(s.registrar, 'partnerShare');
        expect(share.stackReader.readBigNumber()).toBe(0n);

        const rr = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setReferrerRateBody(zeroAddr(), 3300) });
        expect(exitOf(rr, s.registrar)).toBe(ERR.zeroAddress);
    });

    it('InitiateAdminTransfer refuses zero (422) and non-basechain (461)', async () => {
        const s = await deployStack();
        const z = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: initiateAdminTransferBody(zeroAddr()) });
        expect(exitOf(z, s.registrar)).toBe(ERR.zeroAddress);
        const m = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: initiateAdminTransferBody(wcAddr(-1)) });
        expect(exitOf(m, s.registrar)).toBe(ERR.badPartnerWc);
    });

    it('OVER-FIX CONTROL: real addresses are still accepted on all four', async () => {
        const s = await deployStack();
        const r1 = await s.bc.treasury('b3res');
        const p1 = await s.bc.treasury('b3partner');
        const k1 = await s.bc.treasury('b3kol');
        const n1 = await s.bc.treasury('b3next');
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: addResolverBody(r1.address) }), s.registrar)).toBe(0);
        expect(await getInt(s.bc, s.registrar, 'resolverCount')).toBe(1n);
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setPartnerBody(p1.address, 1000) }), s.registrar)).toBe(0);
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setReferrerRateBody(k1.address, 2000) }), s.registrar)).toBe(0);
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: initiateAdminTransferBody(n1.address) }), s.registrar)).toBe(0);
    });
});

describe('B4 — WithdrawFees.to is loaded and cross-checked (R17-37)', () => {
    it('a stale destination is a loud 476 with the money still in the contract', async () => {
        const s = await deployStack();
        const other = await s.bc.treasury('b4other');
        const balBefore = await balanceOf(s.bc, s.registrar);
        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
            body: withdrawFeesBody(GRAM('1'), other.address) });
        expect(exitOf(r, s.registrar)).toBe(ERR.wrongFeeDestination);
        expect(totalReceived(r, other.address)).toBe(0n);
        // nothing left the contract (bar this message's own gas)
        expect(await balanceOf(s.bc, s.registrar)).toBeGreaterThan(balBefore - GRAM('0.1'));
    });

    it('a SHORT body no longer "succeeds" — the field is really read now', async () => {
        const s = await deployStack();
        // op + queryId + amount, `to` omitted. The Fift used to be
        // `64 LDU / NIP / LDGRAMS / DROP`, so this was a working withdrawal.
        const short = beginCell().storeUint(RegV4Op.withdrawFees, 32).storeUint(0, 64)
            .storeCoins(GRAM('1')).endCell();
        const before = await balanceOf(s.bc, s.admin.address);
        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.05'), body: short });
        expect(exitOf(r, s.registrar)).toBe(9);       // cell underflow: the field is required
        const after = await balanceOf(s.bc, s.admin.address);
        expect(after).toBeLessThan(before);           // nothing was paid out
    });

    it('OVER-FIX CONTROL: the matching destination still withdraws at mainnet fees', async () => {
        const s = await deployStack();
        const before = await balanceOf(s.bc, s.admin.address);
        const free = await getInt(s.bc, s.registrar, 'freeBalance');
        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
            body: withdrawFeesBody(free, s.admin.address) });
        expect(exitOf(r, s.registrar)).toBe(0);
        const after = await balanceOf(s.bc, s.admin.address);
        expect(after - before).toBeGreaterThan(free - GRAM('0.2'));
        // what is left is the unspent remainder of THIS message's own 0.05 value:
        // `freeBalanceOf` nets the inbound out, so it was never withdrawable.
        expect(await getInt(s.bc, s.registrar, 'freeBalance')).toBeLessThan(GRAM('0.05'));
    });
});
