import { announceMinterBody } from '../../../wrappers/EmojiNft';
/**
 * TsaShortBody.spec.ts — sandbox reproduction of the three TSA findings from
 * the fresh-slate round (tsa-analysis/uncaught-exit-triage.fc, exit9 variant).
 *
 * TSA reported, for a RANDOM (non-privileged) sender against driven storage:
 *   registrar   op 0x00000006 ApplySigner       body 32 bits -> exit 9
 *   collection  op 0x693d3950 AskRoyaltyParams  body 32 bits -> exit 9
 *   item        op 0x2fcb26a2 AskStaticData     body 64 bits -> exit 9
 *
 * All three opcodes are PERMISSIONLESS by design. Exit 9 in the compute phase
 * rolls the transaction back, and on a NON-BOUNCEABLE message (which real
 * wallets send: this repo measured OpenMask doing it) the inbound value is not
 * returned. These asserts measure what the sender actually gets back.
 *
 * ---------------------------------------------------------------------------
 * R23-4 FIXED ALL THREE, SO THIS FILE IS KEPT AND INVERTED as their regression
 * pin rather than left as a red demonstration. The finding above is unchanged and
 * is why the fix exists; what changed is the measurement.
 *
 * Each of the three arms now tests `remainingBitsCount()` against the op's own
 * body length BEFORE any field is touched — the same discipline nine other
 * registrar arms already carried (R17-7 / R21-2) — and answers a short body with
 * a `RejectedRefund` carrying **468** `ERR_BAD_BODY`, returning the value with
 * `CARRY_ALL_REMAINING_MESSAGE_VALUE`. So the compute phase is exit 0, the
 * refusal is in the reply, and the sender is out only their own fees instead of
 * the whole payment. `ApplySigner` is the one that mattered most: it is
 * permissionless by design, so its callers are competing keeper bots, and a
 * keeper with a malformed body used to lose its funding silently and repeatedly.
 *
 * Both halves are asserted below: the refusal CODE (so the guard is the one that
 * fired, not some later accident) and the REFUND (the property the finding was
 * about).
 */
import { describe, it, expect } from 'vitest';
import { beginCell, toNano, Address } from '@ton/core';
import { deployStack, GRAM, exitOf, exitOrRefusal } from '../../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, defaultSigValidUntil, setNftCollectionBody, addResolverBody,
} from '../../../wrappers/EmojiRegistrarV4';

const opOnly = (op: number) => beginCell().storeUint(op, 32).endCell();
const opPlus32 = (op: number) => beginCell().storeUint(op, 32).storeUint(0, 32).endCell();

async function probe(to: Address, body: any, value: bigint, s: any, who = 'stranger') {
    const sender = await s.bc.treasury(who);
    const before = await sender.getBalance();
    const res = await sender.send({ to, value, body, bounce: false });
    const after = await sender.getBalance();
    return { exit: exitOf(res, to), code: exitOrRefusal(res, to), spent: before - after, res };
}

describe('TSA fresh round — short-body on permissionless opcodes: R23-4 refunds, no abort', () => {
    it('registrar ApplySigner (0x06) with a 32-bit body: 468 + full refund (was exit 9, absorbed)', async () => {
        const s = await deployStack({ fund: '400', partners: [] });
        const r = await probe(s.registrar, opOnly(0x06), GRAM('0.1'), s, 'p1');
        console.log('  registrar ApplySigner  exit', r.exit, ' code', r.code,
            ' sender net cost', Number(r.spent) / 1e9, 'TON');
        // was: exit 9, and "nothing came back: the whole 0.1 TON (minus the
        // sender's own fees) is gone" (r.spent > 0.09).
        expect(r.exit, 'R23-4: no abort — the guard runs before any field load').toBe(0);
        expect(r.code, 'R23-4: refused with ERR_BAD_BODY').toBe(468);
        expect(r.spent, 'R23-4: the payment comes back; only the sender\'s own fees are spent')
            .toBeLessThan(toNano('0.02'));
    });

    it('collection AskRoyaltyParams (0x693d3950) with a 32-bit body: 468 + full refund (was exit 9, absorbed)', async () => {
        const s = await deployStack({ fund: '400', partners: [] });
        const r = await probe(s.collection, opOnly(0x693d3950), GRAM('0.1'), s, 'p2');
        console.log('  collection AskRoyaltyParams  exit', r.exit, ' code', r.code,
            ' sender net cost', Number(r.spent) / 1e9, 'TON');
        // was: exit 9, r.spent > 0.09 (the whole payment absorbed).
        expect(r.exit, 'R23-4: no abort').toBe(0);
        expect(r.code, 'R23-4: refused with ERR_BAD_BODY (468, the number the siblings use)').toBe(468);
        expect(r.spent, 'R23-4: the payment comes back').toBeLessThan(toNano('0.02'));
    });

    it('item AskStaticData (0x2fcb26a2) with a 64-bit body: 468 + full refund (was exit 9, absorbed)', async () => {
        const s = await deployStack({ fund: '400', partners: [] });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });

        const name = '\u{1F680}\u{1F319}';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const buyer = await s.bc.treasury('b0');
        const salt = 1000n;
        await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
        s.bc.now! += 120;
        await buyer.send({
            to: s.registrar, value: GRAM('60'),
            body: revealBody({
                nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address, name, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, defaultSigValidUntil(), s.registrar, buyer.address),
            }),
        });
        const item = s.itemAddr(h);
        expect((await s.bc.getContract(item)).accountState?.type).toBe('active');

        const r = await probe(item, opPlus32(0x2fcb26a2), GRAM('0.25'), s, 'p3');
        console.log('  item AskStaticData  exit', r.exit, ' code', r.code,
            ' sender net cost', Number(r.spent) / 1e9, 'TON');
        // was: exit 9, r.spent > 0.24 (the whole 0.25 absorbed by the item).
        expect(r.exit, 'R23-4: no abort').toBe(0);
        expect(r.code, 'R23-4: refused with ERR_BAD_BODY').toBe(468);
        expect(r.spent, 'R23-4: the payment comes back').toBeLessThan(toNano('0.02'));
    });
});
