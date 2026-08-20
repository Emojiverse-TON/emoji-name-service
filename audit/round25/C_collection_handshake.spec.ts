// R25/C — R24-4's stage/confirm/cancel state machine, and the refund discipline
// of the new PERMISSIONLESS handler it introduced.
import { describe, it, expect } from 'vitest';
import { Address, Cell, toNano } from '@ton/core';
import { internal } from '@ton/sandbox';
import { deployStack, GRAM, Stack, exitOf, wireCollection, sigUntil,
         ADMIN_PATH_VALUE, rejectionReason } from '../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    setNftCollectionBody, confirmNftCollectionBody, cancelNftCollectionBody,
    adoptItemBody, signAttestationV2, ATT_PURPOSE,
} from '../../wrappers/EmojiRegistrarV4';
import { announceMinterBody } from '../../wrappers/EmojiNft';

async function bal(bc: any, a: Address): Promise<bigint> {
    return (await bc.getContract(a)).balance;
}
async function pending(s: Stack): Promise<string | null> {
    const r = await s.bc.runGetMethod(s.registrar, 'pendingNftCollection', []);
    const a = r.stackReader.readAddressOpt();
    return a ? a.toString() : null;
}
async function live(s: Stack): Promise<string | null> {
    const r = await s.bc.runGetMethod(s.registrar, 'nftCollection', []);
    const a = r.stackReader.readAddressOpt();
    return a ? a.toString() : null;
}
async function buy(s: Stack, who: any, name: string, salt: bigint) {
    const nh = regNameHash(name), content = uriSuffixCell(name);
    await who.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nh, salt, who.address)) });
    s.bc.now = (s.bc.now as number) + 120;
    const sv = sigUntil(s.bc);
    const sig = signAttestationV2(nh, 2, content, s.signer.secretKey, sv,
        s.registrar, who.address, 0n, ATT_PURPOSE.reveal);
    return who.send({ to: s.registrar, value: GRAM('60'),
        body: revealBody({ nameHash: nh, salt, emojiCount: 2, numYears: 1, sigValidUntil: sv,
            newOwner: who.address, name, content, signature: sig }) });
}

describe('R25/C — the collection handshake', () => {
    it('C1 re-stage supersedes: the previously staged address can no longer confirm', async () => {
        const s = await deployStack({ fund: '200' });
        const decoy = await s.bc.treasury('decoy');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        expect(await pending(s)).toBe(s.collection.toString());
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(decoy.address) });
        expect(await pending(s)).toBe(decoy.address.toString());
        // The real collection announces — it is no longer the staged one.
        //
        // R25-6 turned this arm from a `throw 411` into a refund, so the compute
        // exit is 0 and the reason travels in a RejectedRefund body instead.
        // R25-6b then stopped the registrar answering the collection's counter-
        // refusal, so the exchange is 5 transactions rather than the 388 measured
        // between the two fixes.
        const r = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        expect(exitOf(r, s.registrar)).toBe(0);
        expect(rejectionReason(r, s.collection)).toBe(411);     // ERR_NOT_COLLECTION
        expect(r.transactions.length).toBeLessThanOrEqual(6);
        expect(await live(s)).toBe(null);
        // re-stage the real one and it lands
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        const r2 = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        expect(exitOf(r2, s.registrar)).toBe(0);
        expect(await live(s)).toBe(s.collection.toString());
    }, 300_000);

    it('C2 a name registered during the staging window does not brick the wiring', async () => {
        const s = await deployStack({ fund: '300' });
        const buyer = await s.bc.treasury('c2buyer');
        // stage only — the operator forgets step 2 and opens registration
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        const name = '\u{1F680}\u{1F319}';
        const r = await buy(s, buyer, name, 41n);
        expect(exitOf(r, s.registrar)).toBe(0);
        const tn = await s.bc.runGetMethod(s.registrar, 'totalNames', []);
        expect(tn.stackReader.readNumber()).toBe(1);
        // now the handshake completes anyway (the gate is `nftCollection == null ||
        // totalNames == 0`, and the pointer was never live)
        const r2 = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        expect(exitOf(r2, s.registrar)).toBe(0);
        expect(await live(s)).toBe(s.collection.toString());
        // the orphaned name is repaired by the permissionless AdoptItem...
        const anyone = await s.bc.treasury('healer');
        // R25-4 raised AdoptItem's floor from 0.1 to MINT_VALUE_FUNDED +
        // PUSH_TERM_GAS = 0.52, so the 0.3 this test used to send is now refused
        // (exit 0, RejectedRefund 406) and NO ITEM IS CREATED. That refusal is
        // pinned first, because it is the trap an existing healer script walks
        // into: a `refundAndStop` refusal reports compute exit 0.
        const under = await anyone.send({ to: s.registrar, value: GRAM('0.3'),
            body: adoptItemBody(regNameHash(name)) });
        expect(exitOf(under, s.registrar)).toBe(0);
        expect(rejectionReason(under, anyone.address)).toBe(406);   // ERR_INSUFFICIENT_PAYMENT
        const ad = await anyone.send({ to: s.registrar, value: GRAM('0.6'),
            body: adoptItemBody(regNameHash(name)) });
        expect(exitOf(ad, s.registrar)).toBe(0);
        expect(rejectionReason(ad, anyone.address)).toBe(null);
        // ...but observe WHAT the repaired item carries (R17-1 residual)
        const item = s.itemAddr(regNameHash(name));
        const dom = await s.bc.runGetMethod(item, 'get_domain', []);
        const slice = dom.stackReader.readCell().beginParse();
        console.log(`  repaired item get_domain bits = ${slice.remainingBits} (a healthy mint has ${8 * Buffer.byteLength(name, 'utf8')})`);
    }, 300_000);

    it('C3 stage -> cancel -> announce is a clean retryable failure', async () => {
        const s = await deployStack({ fund: '200' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: cancelNftCollectionBody() });
        expect(await pending(s)).toBe(null);
        // R25-6 made this a refund (compute exit 0, reason 481 in the body) and
        // R25-6b made the exchange terminate. Between the two fixes this measured
        // 389 transactions ending at exit -14 with the operator's 0.2 GRAM burned;
        // the -14 was a genuine discovery, not a stale assertion, and this is what
        // it is now.
        const r = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        expect(exitOf(r, s.registrar)).toBe(0);
        expect(rejectionReason(r, s.collection)).toBe(481);     // ERR_NO_PENDING_COLLECTION
        expect(r.transactions.length).toBeLessThanOrEqual(6);
        expect(await live(s)).toBe(null);
        // retry works
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        const r2 = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        expect(exitOf(r2, s.registrar)).toBe(0);
    }, 300_000);

    it('C4 once live with names, re-staging is refused (V7-18b intact)', async () => {
        const s = await deployStack({ fund: '300' });
        await wireCollection(s);
        const buyer = await s.bc.treasury('c4buyer');
        expect(exitOf(await buy(s, buyer, '\u{1F31F}\u{1F984}', 55n), s.registrar)).toBe(0);
        const other = await s.bc.treasury('c4other');
        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(other.address) });
        expect(exitOf(r, s.registrar)).toBe(405);
    }, 300_000);

    // C5 was a FINDING DEMONSTRATION for R25-6 ("both arms keep essentially the
    // whole payment"). R25-6 fixed it, so it is INVERTED here rather than
    // quarantined: the same three probes, now asserting the refund.
    it('C5 ConfirmNftCollection is PERMISSIONLESS and REFUNDS a bounce-stripping sender', async () => {
        const s = await deployStack({ fund: '200' });
        const stranger = new Address(0, Buffer.alloc(32, 0x5c));
        const sent = GRAM('1');

        // (a) nothing staged -> 481
        const before = await bal(s.bc, s.registrar);
        const r1 = await s.bc.sendMessage(internal({
            from: stranger, to: s.registrar, value: sent,
            body: confirmNftCollectionBody(), bounce: false }));
        const kept1 = (await bal(s.bc, s.registrar)) - before;
        console.log(`  (a) nothing staged: exit ${exitOf(r1, s.registrar)}, registrar kept ${kept1} of ${sent}`);

        // (b) something staged, wrong sender -> 411
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        const before2 = await bal(s.bc, s.registrar);
        const r2 = await s.bc.sendMessage(internal({
            from: stranger, to: s.registrar, value: sent,
            body: confirmNftCollectionBody(), bounce: false }));
        const kept2 = (await bal(s.bc, s.registrar)) - before2;
        console.log(`  (b) wrong sender:   exit ${exitOf(r2, s.registrar)}, registrar kept ${kept2} of ${sent}`);

        // control: the SAME op with a bad body DOES refund (R17-7 guard is present)
        const before3 = await bal(s.bc, s.registrar);
        const r3 = await s.bc.sendMessage(internal({
            from: stranger, to: s.registrar, value: sent,
            body: (await import('@ton/core')).beginCell().storeUint(0x0000002a, 32).endCell(),
            bounce: false }));
        const kept3 = (await bal(s.bc, s.registrar)) - before3;
        console.log(`  (c) short body:     exit ${exitOf(r3, s.registrar)}, registrar kept ${kept3} of ${sent}`);

        // R25-6: both arms now refuse with a refund — compute exit 0, the reason
        // in the RejectedRefund body, and the payment returned. `stranger` is a
        // bare address with no code, so it cannot answer and no exchange starts.
        expect(exitOf(r1, s.registrar)).toBe(0);
        expect(exitOf(r2, s.registrar)).toBe(0);
        expect(rejectionReason(r1, stranger)).toBe(481);
        expect(rejectionReason(r2, stranger)).toBe(411);
        // was: kept > 0.9 on both. The confiscation is what R25-6 removed.
        expect(kept1).toBeLessThan(GRAM('0.1'));
        expect(kept2).toBeLessThan(GRAM('0.1'));
        // and the body-shape arm, which R17-7 did cover, is unchanged
        expect(kept3).toBeLessThan(GRAM('0.1'));
    }, 300_000);
});
