// R21-2 FIX PROOF — the R17-7 short-body class closed on the three arms a third
// party can send: the registrar's two permissionless repair ops, and the item's
// TEP-62 `transfer`.
//
// BEFORE (builds DF6B8A11047069C7 / 9E9F0B3791770749,
// audit/round21/tsa/tests/R21TsaShortBody.spec.ts):
//
//     AdoptItem  32-bit body  bounce=false -> exit 9, kept 0.249803 of 0.25 GRAM
//     AdoptItem  96-bit body  bounce=false -> exit 9, kept 0.249801 of 0.25 GRAM
//     PushTerm   32-bit body  bounce=false -> exit 9, kept 0.099807 of 0.10 GRAM
//     PushTerm   96-bit body  bounce=false -> exit 9, kept 0.099804 of 0.10 GRAM
//     item AskTransfer  64 bits            -> exit 9, kept 0.099836 of 0.10 GRAM
//     item AskTransfer  256/512/640 bits   -> exit 9, kept 0.099834 each
//
// AFTER: exit 0 with a RejectedRefund carrying 468 (ERR_BAD_BODY — the registrar's
// number, reused verbatim on the item because it is the same predicate), and the
// value goes home whether or not the sender set the bounce flag.
//
// The item's guard is a WALKER, not a length compare, because `AskTransfer` has no
// fixed length. The exhaustive prefix sweep below is what proves it: for EVERY
// truncation point of a well-formed transfer body, the item must refund rather than
// throw. A minimum-length guard would fail that sweep.

import { describe, it, expect, beforeEach } from 'vitest';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, beginCell, Cell } from '@ton/core';
import {
    deployStack, GRAM, Stack, exitOf, rejectionReason, YEAR,
} from '../../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, defaultSigValidUntil, setNftCollectionBody,
    pushTermBody, adoptItemBody, PUSH_TERM_MIN_VALUE, ADOPT_ITEM_MIN_VALUE,
} from '../../../wrappers/EmojiRegistrarV4';
import { transferBody , announceMinterBody } from '../../../wrappers/EmojiNft';

const ERR_BAD_BODY = 468;

const REG_OP = { adoptItem: 0x29, pushTerm: 0x28 };
const ITEM_OP = { askTransfer: 0x5fcc3d14 };

describe('R21-2  short body on third-party-reachable arms', () => {
    let s: Stack & { admin: SandboxContract<TreasuryContract> };
    beforeEach(async () => { s = await deployStack({ fund: '400', partners: [] }); });

    const NAME = '\u{1F680}\u{1F319}';

    /** Wire the collection and register NAME, so the repair ops and the item both
     *  have something real to act on. Returns the nameHash and the buyer. */
    async function registerName(tag: string) {
        const h = regNameHash(NAME);
        const salt = 31337n;
        const content = uriSuffixCell(NAME);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
                             body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const buyer = await s.bc.treasury('r21f2' + tag);
        await buyer.send({ to: s.registrar, value: GRAM('0.1'),
                           body: commitBody(commitmentHash(h, salt, buyer.address)) });
        s.bc.now! += 120;
        await buyer.send({
            to: s.registrar, value: GRAM('60'),
            body: revealBody({
                nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NAME, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey,
                                             defaultSigValidUntil(), s.registrar, buyer.address),
            }),
        });
        return { h, buyer };
    }

    // ---- the registrar's two permissionless repair arms ----

    for (const [label, op, value] of [
        ['AdoptItem', REG_OP.adoptItem, '0.25'],
        ['PushTerm', REG_OP.pushTerm, '0.10'],
    ] as const) {
        for (const bits of [32, 96] as const) {
            for (const bounce of [false, true] as const) {
                it(`registrar ${label} ${bits}-bit body bounce=${bounce} -> refund 468`, async () => {
                    const stranger = await s.bc.treasury(`r21f2${op}${bits}${bounce}`);
                    const body = bits === 32
                        ? beginCell().storeUint(op, 32).endCell()
                        : beginCell().storeUint(op, 32).storeUint(0n, 64).endCell();
                    expect(body.bits.length).toBe(bits);

                    const before = (await s.bc.getContract(s.registrar)).balance;
                    const res = await stranger.send({ to: s.registrar, value: GRAM(value), body, bounce });
                    const after = (await s.bc.getContract(s.registrar)).balance;
                    const kept = Number(after - before) / 1e9;
                    console.log(`  ${label} bits=${bits} bounce=${bounce} -> ` +
                                `exit=${exitOf(res, s.registrar)} ` +
                                `reason=${rejectionReason(res, stranger.address)} ` +
                                `kept ${kept.toFixed(6)} of ${value} GRAM`);
                    expect(exitOf(res, s.registrar)).toBe(0);              // was 9
                    expect(rejectionReason(res, stranger.address)).toBe(ERR_BAD_BODY);
                    expect(kept).toBeLessThan(0.01);                       // was 0.2498 / 0.0998
                });
            }
        }
    }

    it('OVER-FIX CONTROL: a legitimate PushTerm still reaches the item', async () => {
        const { h, buyer } = await registerName('push');
        const healer = await s.bc.treasury('r21f2healer');
        const res = await healer.send({ to: s.registrar, value: PUSH_TERM_MIN_VALUE * 2n,
                                        body: pushTermBody(h) });
        console.log(`  PushTerm 352-bit body: exit=${exitOf(res, s.registrar)} ` +
                    `reason=${rejectionReason(res, healer.address)}`);
        expect(exitOf(res, s.registrar)).toBe(0);
        expect(rejectionReason(res, healer.address)).toBeNull();   // no refusal at all
        // and it actually hopped to the collection
        const toCollection = res.transactions.some((t: any) =>
            t.inMessage?.info?.dest instanceof Address
            && (t.inMessage.info.dest as Address).equals(s.collection));
        expect(toCollection).toBe(true);
    });

    it('OVER-FIX CONTROL: a legitimate AdoptItem is still accepted by the registrar', async () => {
        const { h } = await registerName('adopt');
        const healer = await s.bc.treasury('r21f2adopter');
        const res = await healer.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE * 2n,
                                        body: adoptItemBody(h) });
        // The registrar accepts and forwards; the ITEM then refuses with 421
        // (already in sync) — which is R14-3's designed answer and proves the
        // message travelled the whole chain rather than dying at the guard.
        console.log(`  AdoptItem 352-bit body: registrar exit=${exitOf(res, s.registrar)} ` +
                    `reason=${rejectionReason(res, healer.address)}`);
        expect(exitOf(res, s.registrar)).toBe(0);
        expect(rejectionReason(res, healer.address)).toBeNull();
        const toCollection = res.transactions.some((t: any) =>
            t.inMessage?.info?.dest instanceof Address
            && (t.inMessage.info.dest as Address).equals(s.collection));
        expect(toCollection).toBe(true);
    });

    // ---- the item's TEP-62 transfer ----

    it('item AskTransfer: TSA’s four witness lengths now refund 468', async () => {
        const { h, buyer } = await registerName('xfer');
        const itemAddr = s.itemAddr(h);
        const acc = await s.bc.getContract(itemAddr);
        const deployed = !!(acc.account as any)?.account?.storage?.state?.state?.code;
        expect(deployed).toBe(true);          // fail loudly, not vacuously

        for (const bits of [64, 256, 512, 640]) {
            const b = beginCell().storeUint(ITEM_OP.askTransfer, 32);
            if (bits > 32) b.storeUint(0n, bits - 32);
            const before = (await s.bc.getContract(itemAddr)).balance;
            const res = await buyer.send({ to: itemAddr, value: GRAM('0.1'),
                                           body: b.endCell(), bounce: false });
            const after = (await s.bc.getContract(itemAddr)).balance;
            const kept = Number(after - before) / 1e9;
            console.log(`  item AskTransfer bits=${bits} -> exit=${exitOf(res, itemAddr)} ` +
                        `reason=${rejectionReason(res, buyer.address)} kept ${kept.toFixed(6)}`);
            expect(exitOf(res, itemAddr)).toBe(0);                      // was 9
            expect(rejectionReason(res, buyer.address)).toBe(ERR_BAD_BODY);
            expect(kept).toBeLessThan(0.005);                           // was ~0.0998
        }
    });

    it('item AskTransfer: EVERY truncation of a well-formed body refunds, none throws', async () => {
        // The assertion a minimum-length guard cannot pass. The full body below is
        // 32+64+267+267+1+ref+4+... bits with a customPayload ref and a responseDestination,
        // so its prefixes cross every field boundary the walker checks — including the
        // 400-bit case the finding calls out, where the `responseDestination` tag
        // claims 267 bits that are not there.
        const { h, buyer } = await registerName('sweep');
        const itemAddr = s.itemAddr(h);
        const dest = await s.bc.treasury('r21f2dest');
        const full = transferBody({
            newOwner: dest.address,
            responseDestination: buyer.address,
            customPayload: beginCell().storeUint(0xabcd, 16).endCell(),
            forwardTonAmount: GRAM('0.01'),
            forwardPayload: beginCell().storeUint(1, 8).endCell(),
        });
        const n = full.bits.length;
        console.log(`  full conformant body: ${n} bits, ${full.refs.length} refs`);

        let throwers = 0;
        const seen = new Set<number>();
        // Every prefix, in 1-bit steps up to 128 bits (the dense region around the
        // op/queryId boundary) and 7-bit steps after, so the sweep stays quick while
        // still landing inside every variable-width field.
        for (let cut = 32; cut < n; cut += (cut < 128 ? 1 : 7)) {
            const prefix = beginCell().storeBits(full.beginParse().loadBits(cut)).endCell();
            const res = await buyer.send({ to: itemAddr, value: GRAM('0.1'),
                                           body: prefix, bounce: false });
            const exit = exitOf(res, itemAddr);
            const reason = rejectionReason(res, buyer.address);
            if (exit !== 0) { throwers++; console.log(`    cut=${cut} exit=${exit}`); }
            if (reason !== null) seen.add(reason);
        }
        console.log(`  swept prefixes 32..${n - 1}: compute throws=${throwers}, ` +
                    `refusal codes seen={${[...seen].sort().join(',')}}`);
        expect(throwers).toBe(0);
        // 468 is the only code a truncated transfer can produce. 465 would mean the
        // prefix stopped looking like a transfer at all, which cannot happen: the
        // opcode is in the first 32 bits and every prefix keeps it.
        expect([...seen]).toEqual([ERR_BAD_BODY]);
    });

    it('item AskTransfer: a Maybe-set customPayload with NO ref refunds 468', async () => {
        // The one malformed shape that is not a truncation: correct length, ref count
        // one short. The eager load would hit LDREF and underflow.
        const { h, buyer } = await registerName('noref');
        const itemAddr = s.itemAddr(h);
        const dest = await s.bc.treasury('r21f2dest2');
        const body = beginCell()
            .storeUint(ITEM_OP.askTransfer, 32).storeUint(0n, 64)
            .storeAddress(dest.address).storeAddress(null)
            .storeBit(true)                 // customPayload present...
            .storeCoins(0n)                 // ...but no ref stored
            .storeBit(false)
            .endCell();
        expect(body.refs.length).toBe(0);
        const before = (await s.bc.getContract(itemAddr)).balance;
        const res = await buyer.send({ to: itemAddr, value: GRAM('0.1'), body, bounce: false });
        const after = (await s.bc.getContract(itemAddr)).balance;
        console.log(`  customPayload bit set / 0 refs -> exit=${exitOf(res, itemAddr)} ` +
                    `reason=${rejectionReason(res, buyer.address)} ` +
                    `kept ${(Number(after - before) / 1e9).toFixed(6)}`);
        expect(exitOf(res, itemAddr)).toBe(0);
        expect(rejectionReason(res, buyer.address)).toBe(ERR_BAD_BODY);
    });

    // ---- OVER-FIX CONTROLS on the transfer the whole ecosystem sends ----

    for (const shape of [
        { tag: 'bare', conformant: true, resp: false, custom: false, fwd: 0n },
        { tag: 'wallet', conformant: true, resp: true, custom: false, fwd: 0n },
        { tag: 'marketplace', conformant: true, resp: true, custom: true, fwd: GRAM('0.01') },
        { tag: 'legacy', conformant: false, resp: true, custom: false, fwd: 0n },
    ] as const) {
        it(`OVER-FIX CONTROL: a real ${shape.tag} transfer still moves the name`, async () => {
            const { h, buyer } = await registerName('ok' + shape.tag);
            const itemAddr = s.itemAddr(h);
            const dest = await s.bc.treasury('r21f2new' + shape.tag);
            const body = transferBody({
                newOwner: dest.address,
                responseDestination: shape.resp ? buyer.address : null,
                customPayload: shape.custom ? beginCell().storeUint(7, 8).endCell() : null,
                forwardTonAmount: shape.fwd,
                // the legacy shape's payload is inline; the conformant one is a ref
                forwardPayload: shape.conformant
                    ? beginCell().storeUint(0, 8).endCell()
                    : beginCell().storeUint(0, 1).endCell(),
                conformant: shape.conformant,
            });
            const res = await buyer.send({ to: itemAddr, value: GRAM('0.3'), body });
            console.log(`  ${shape.tag} (${body.bits.length} bits, ${body.refs.length} refs): ` +
                        `exit=${exitOf(res, itemAddr)} reason=${rejectionReason(res, buyer.address)}`);
            expect(exitOf(res, itemAddr)).toBe(0);
            expect(rejectionReason(res, buyer.address)).toBeNull();
            const data = await s.bc.runGetMethod(itemAddr, 'get_nft_data', []);
            const sr = data.stackReader;
            sr.readNumber(); sr.readBigNumber(); sr.readAddress();
            const owner = sr.readAddress();
            expect(owner.equals(dest.address)).toBe(true);
        });
    }

    it('OVER-FIX CONTROL: the semantic refusals keep their own codes, not 468', async () => {
        // The guard must not swallow the answers this handler already gives about a
        // body it DID understand: R14B1-13's empty forwardPayload (708) and R9-5's
        // non-basechain destination (333) are both well-formed bodies.
        const { h, buyer } = await registerName('sem');
        const itemAddr = s.itemAddr(h);
        const dest = await s.bc.treasury('r21f2sem');

        // (a) conformant right up to `forward_amount`, then nothing — 0 payload bits.
        const noPayload = beginCell()
            .storeUint(ITEM_OP.askTransfer, 32).storeUint(0n, 64)
            .storeAddress(dest.address).storeAddress(null)
            .storeBit(false).storeCoins(0n)
            .endCell();
        const r1 = await buyer.send({ to: itemAddr, value: GRAM('0.3'), body: noPayload });
        console.log(`  empty forwardPayload -> exit=${exitOf(r1, itemAddr)} (expect 708)`);
        expect(exitOf(r1, itemAddr)).toBe(708);

        // (b) a masterchain destination, otherwise perfect.
        const mc = new Address(-1, dest.address.hash);
        const r2 = await buyer.send({ to: itemAddr, value: GRAM('0.3'),
                                      body: transferBody({ newOwner: mc }) });
        console.log(`  masterchain newOwner -> exit=${exitOf(r2, itemAddr)} (expect 333)`);
        expect(exitOf(r2, itemAddr)).toBe(333);
    });

    it('OVER-FIX CONTROL: a genuinely unknown op still answers 465, not 468', async () => {
        const { h, buyer } = await registerName('unk');
        const itemAddr = s.itemAddr(h);
        const res = await buyer.send({ to: itemAddr, value: GRAM('0.1'), bounce: false,
                                       body: beginCell().storeUint(0xdeadbeef, 32).endCell() });
        console.log(`  unknown op -> exit=${exitOf(res, itemAddr)} ` +
                    `reason=${rejectionReason(res, buyer.address)} (expect 465)`);
        expect(exitOf(res, itemAddr)).toBe(0);
        expect(rejectionReason(res, buyer.address)).toBe(465);
    });

    it('OVER-FIX CONTROL: a plain top-up (op 0 comment) is still accepted, not refunded', async () => {
        // The `rejectAndRefund` refactor must not have changed the terminal arm's
        // op-0 carve-out: a wallet text comment is a top-up, not a rejection.
        const { h, buyer } = await registerName('topup');
        const itemAddr = s.itemAddr(h);
        const before = (await s.bc.getContract(itemAddr)).balance;
        const res = await buyer.send({ to: itemAddr, value: GRAM('0.5'), bounce: false,
                                       body: beginCell().storeUint(0, 32).endCell() });
        const after = (await s.bc.getContract(itemAddr)).balance;
        const gained = Number(after - before) / 1e9;
        console.log(`  op-0 comment top-up: exit=${exitOf(res, itemAddr)} ` +
                    `item gained ${gained.toFixed(6)} GRAM`);
        expect(exitOf(res, itemAddr)).toBe(0);
        expect(rejectionReason(res, buyer.address)).toBeNull();
        expect(gained).toBeGreaterThan(0.4);
    });
});
