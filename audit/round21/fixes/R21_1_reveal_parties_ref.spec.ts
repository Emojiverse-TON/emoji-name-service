// R21-1 FIX PROOF — `Reveal`'s body guard now validates the `parties` REF, not just
// the envelope.
//
// BEFORE (build DF6B8A11047069C7, audit/round21/tsa/tests/R21TsaReveal.spec.ts):
//
//     parties ref =    0 bits  -> exit 9,  registrar kept 29.999750 of 30 GRAM
//     parties ref =  266 bits  -> exit 9,  registrar kept 29.999750 of 30 GRAM
//     parties ref =  533 bits  -> exit 9,  registrar kept 29.999750 of 30 GRAM
//     parties ref =  534 bits  -> exit 9,  registrar kept 29.999750 of 30 GRAM
//     parties ref =  704 bits  -> exit 9,  registrar kept 29.999750 of 30 GRAM
//     703-bit envelope         -> exit 0,  0 GRAM kept   (R18's guard, where it looks)
//
// AFTER: every one of those is a graceful refusal — exit 0, ERR_BAD_BODY_REF (478)
// in the RejectedRefund body, and the payment goes home. The 534-bit case is the one
// that shows why the fix is a walker and not a third `BODY_*` constant: 534 IS the
// well-formed length of two internal addresses, so only the TAG check refuses it.
//
// The over-fix controls are the point of the file: a reveal with a legitimate
// `parties` ref must still register, with and without a referrer, and the referrer
// must still get paid.

import { describe, it, expect, beforeEach } from 'vitest';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, beginCell, Cell } from '@ton/core';
import {
    deployStack, GRAM, Stack, exitOf, rejectionReason, totalReceived,
} from '../../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, defaultSigValidUntil, nameCell,
} from '../../../wrappers/EmojiRegistrarV4';

const ERR_BAD_BODY = 468;       // R17-7/R18: the ENVELOPE does not match the struct
const ERR_BAD_BODY_REF = 478;   // R21-1: a REF the arm dereferences does not

describe('R21-1  Reveal validates the parties ref', () => {
    let s: Stack & { admin: SandboxContract<TreasuryContract> };
    const NAME = '\u{1F680}\u{1F319}';
    const PAYMENT = '30';

    beforeEach(async () => { s = await deployStack({ fund: '400', partners: [] }); });

    async function commitFor(buyer: SandboxContract<TreasuryContract>, h: bigint, salt: bigint) {
        await buyer.send({ to: s.registrar, value: GRAM('0.1'),
                           body: commitBody(commitmentHash(h, salt, buyer.address)) });
        s.bc.now! += 120;
    }

    /** A Reveal whose envelope is exactly 704 bits / 4 refs — so it passes R18's
     *  guard — but whose ref 0 (`parties`) or ref 3 (`signature`) is malformed. */
    function revealWithParties(parties: Cell, nameHash: bigint, salt: bigint,
                               content: Cell, signature: Buffer, sigCell?: Cell): Cell {
        const b = beginCell()
            .storeUint(0x00000011, 32).storeUint(0n, 64)
            .storeUint(nameHash, 256).storeUint(salt, 256)
            .storeUint(2, 16).storeUint(1, 16)
            .storeUint(defaultSigValidUntil(), 64)
            .storeRef(parties)
            .storeRef(nameCell(NAME))
            .storeRef(content)
            .storeRef(sigCell ?? beginCell().storeBuffer(signature, 64).endCell())
            .endCell();
        expect(b.bits.length).toBe(704);
        expect(b.refs.length).toBe(4);
        return b;
    }

    async function sendMalformed(tag: string, parties: Cell, sigCell?: Cell) {
        const h = regNameHash(NAME);
        const salt = 4242n;
        const content = uriSuffixCell(NAME);
        const buyer = await s.bc.treasury('r21f' + tag);
        await commitFor(buyer, h, salt);
        const sig = signAttestationV2(h, 2, content, s.signer.secretKey,
                                      defaultSigValidUntil(), s.registrar, buyer.address);
        const before = (await s.bc.getContract(s.registrar)).balance;
        const res = await buyer.send({
            to: s.registrar, value: GRAM(PAYMENT), bounce: false,
            body: revealWithParties(parties, h, salt, content, sig, sigCell),
        });
        const after = (await s.bc.getContract(s.registrar)).balance;
        return {
            res, h,
            exit: exitOf(res, s.registrar),
            reason: rejectionReason(res, buyer.address),
            kept: Number(after - before) / 1e9,
        };
    }

    // TSA's four witness ref-0 lengths plus the degenerate empty ref.
    for (const bits of [0, 266, 533, 534, 704]) {
        it(`parties ref of ${bits} zero bits -> refund 478, payment returned`, async () => {
            const r = await sendMalformed('z' + bits, beginCell().storeUint(0, bits).endCell());
            console.log(`  parties=${String(bits).padStart(4)} bits  exit=${r.exit} ` +
                        `reason=${r.reason}  registrar kept ${r.kept.toFixed(6)} of ${PAYMENT} GRAM`);
            expect(r.exit).toBe(0);                 // was 9
            expect(r.reason).toBe(ERR_BAD_BODY_REF);
            expect(r.kept).toBeLessThan(0.01);      // was 29.999750
        });
    }

    it('parties with a stray REF (the ENDS at offset 416) -> refund 478', async () => {
        // Correct 269 bits of data, one ref too many. `msg.parties.load()` closes with
        // ENDS, which counts refs as well as bits.
        const owner = (await s.bc.treasury('r21fowner')).address;
        const parties = beginCell().storeAddress(owner).storeAddress(null)
            .storeRef(beginCell().endCell()).endCell();
        expect(parties.bits.length).toBe(269);
        const r = await sendMalformed('ref', parties);
        console.log(`  parties=269 bits + 1 ref  exit=${r.exit} reason=${r.reason} ` +
                    `kept ${r.kept.toFixed(6)}`);
        expect(r.exit).toBe(0);
        expect(r.reason).toBe(ERR_BAD_BODY_REF);
        expect(r.kept).toBeLessThan(0.01);
    });

    it('parties whose newOwner is addr_none (2 bits, wrong arm) -> refund 478', async () => {
        // 269-bit `addr_none + addr_std` — the right LENGTH with the arms swapped.
        // LDSTDADDR refuses addr_none, so length alone could never have caught it.
        const referrer = (await s.bc.treasury('r21fref')).address;
        const parties = beginCell().storeAddress(null).storeAddress(referrer).endCell();
        expect(parties.bits.length).toBe(269);
        const r = await sendMalformed('none', parties);
        console.log(`  parties=addr_none|addr_std (269 bits)  exit=${r.exit} ` +
                    `reason=${r.reason} kept ${r.kept.toFixed(6)}`);
        expect(r.exit).toBe(0);
        expect(r.reason).toBe(ERR_BAD_BODY_REF);
        expect(r.kept).toBeLessThan(0.01);
    });

    it('parties with an ANYCAST newOwner -> refund 478 (no regression: it was exit 9)', async () => {
        // addr_std$10 anycast$1 depth(5 bits)=1 rewrite(1 bit) wc(8) hash(256) = 273 bits.
        // No wallet, no @ton/core builder and no Tolk `storeAddress` emits this shape;
        // it is included because the guard checks the anycast bit and something has to
        // exercise that branch.
        const parties = beginCell()
            .storeUint(0b101, 3).storeUint(1, 5).storeUint(0, 1)
            .storeUint(0, 8).storeUint(0x1234n, 256)
            .storeAddress(null)
            .endCell();
        const r = await sendMalformed('any', parties);
        console.log(`  parties=anycast addr_std (${parties.bits.length} bits)  exit=${r.exit} ` +
                    `reason=${r.reason} kept ${r.kept.toFixed(6)}`);
        expect(r.exit).toBe(0);
        expect(r.reason).toBe(ERR_BAD_BODY_REF);
        expect(r.kept).toBeLessThan(0.01);
    });

    // ---- the SIGNATURE ref: the same defect, one door further down ----
    //
    // Not one of TSA's witnesses. Found by auditing the other three refs of the arm
    // after R21-1's fix, on the reasoning that "the guard stopped at the envelope"
    // is a statement about every ref, not about ref 0. Measured on the pre-fix build
    // (registrar C26E5A26D85D61B3, i.e. with the `parties` half already fixed):
    //
    //     sig ref 0 / 511 / 513 bits, or 512 bits + a stray ref
    //         -> exit 9, registrar kept 29.999428 of 30 GRAM
    //
    // `msg.signature.load().sig` sits BELOW four refunds (no commitment, commit too
    // new, commit expired, sig expired) and ABOVE ERR_BAD_SIGNATURE, so a reveal
    // that clears the commit-timing checks — which the tests below all do — reaches
    // it with the full payment on board.
    for (const [tag, mk] of [
        ['0 bits', () => beginCell().endCell()],
        ['511 bits', () => beginCell().storeUint(0, 511).endCell()],
        ['513 bits', () => beginCell().storeUint(0, 513).endCell()],
        ['512 bits + a stray ref',
         () => beginCell().storeUint(0, 512).storeRef(beginCell().endCell()).endCell()],
    ] as const) {
        it(`signature ref of ${tag} -> refund 478, payment returned`, async () => {
            const owner = (await s.bc.treasury('r21fsigowner')).address;
            const parties = beginCell().storeAddress(owner).storeAddress(null).endCell();
            const r = await sendMalformed('sig' + tag.replace(/\W/g, ''), parties, mk());
            console.log(`  signature=${tag}  exit=${r.exit} reason=${r.reason} ` +
                        `registrar kept ${r.kept.toFixed(6)} of ${PAYMENT} GRAM`);
            expect(r.exit).toBe(0);                 // was 9
            expect(r.reason).toBe(ERR_BAD_BODY_REF);
            expect(r.kept).toBeLessThan(0.01);      // was 29.999428
        });
    }

    it('control: the 703-bit envelope is still R18’s 468, not the new 478', async () => {
        // The two codes must stay distinguishable — that is the whole reason 478 is a
        // separate number. See the constant's comment.
        const h = regNameHash(NAME);
        const salt = 7n;
        const content = uriSuffixCell(NAME);
        const buyer = await s.bc.treasury('r21fshort');
        await commitFor(buyer, h, salt);
        const sig = signAttestationV2(h, 2, content, s.signer.secretKey,
                                      defaultSigValidUntil(), s.registrar, buyer.address);   // R24-1
        const short = beginCell()
            .storeUint(0x00000011, 32).storeUint(0n, 64)
            .storeUint(h, 256).storeUint(salt, 256)
            .storeUint(2, 16).storeUint(1, 16)
            .storeUint(defaultSigValidUntil(), 63)      // one bit short
            .storeRef(beginCell().storeAddress(buyer.address).storeAddress(null).endCell())
            .storeRef(nameCell(NAME)).storeRef(content)
            .storeRef(beginCell().storeBuffer(sig, 64).endCell())
            .endCell();
        expect(short.bits.length).toBe(703);
        const before = (await s.bc.getContract(s.registrar)).balance;
        const res = await buyer.send({ to: s.registrar, value: GRAM(PAYMENT), body: short, bounce: false });
        const after = (await s.bc.getContract(s.registrar)).balance;
        console.log(`  703-bit envelope: exit=${exitOf(res, s.registrar)} ` +
                    `reason=${rejectionReason(res, buyer.address)} ` +
                    `kept ${(Number(after - before) / 1e9).toFixed(6)}`);
        expect(exitOf(res, s.registrar)).toBe(0);
        expect(rejectionReason(res, buyer.address)).toBe(ERR_BAD_BODY);
        expect(Number(after - before) / 1e9).toBeLessThan(0.01);
    });

    // ---- OVER-FIX CONTROLS ----

    it('OVER-FIX CONTROL: a well-formed reveal WITHOUT a referrer still registers', async () => {
        const h = regNameHash(NAME);
        const salt = 99n;
        const content = uriSuffixCell(NAME);
        const buyer = await s.bc.treasury('r21fok1');
        await commitFor(buyer, h, salt);
        const res = await buyer.send({
            to: s.registrar, value: GRAM(PAYMENT), bounce: false,
            body: revealBody({
                nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NAME, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey,
                                             defaultSigValidUntil(), s.registrar, buyer.address),
            }),
        });
        // parties = addr_std + addr_none = 269 bits, the PARTIES_BITS_NO_REFERRER arm.
        console.log(`  no referrer (269-bit parties): exit=${exitOf(res, s.registrar)}`);
        expect(exitOf(res, s.registrar)).toBe(0);
        const owner = await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: h }]);
        expect(owner.exitCode).toBe(0);
    });

    it('OVER-FIX CONTROL: a well-formed reveal WITH a referrer registers AND pays them', async () => {
        const h = regNameHash(NAME);
        const salt = 100n;
        const content = uriSuffixCell(NAME);
        const buyer = await s.bc.treasury('r21fok2');
        const referrer = await s.bc.treasury('r21freferrer');
        await commitFor(buyer, h, salt);
        const res = await buyer.send({
            to: s.registrar, value: GRAM(PAYMENT), bounce: false,
            body: revealBody({
                nameHash: h, salt, emojiCount: 2, numYears: 1,
                newOwner: buyer.address, referrer: referrer.address,
                name: NAME, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey,
                                             defaultSigValidUntil(), s.registrar, buyer.address),
            }),
        });
        const paid = totalReceived(res, referrer.address);
        // parties = addr_std + addr_std = 534 bits, the PARTIES_BITS_REFERRER arm —
        // the same LENGTH as the 534-bit witness the guard refuses above, separated
        // only by the address tags. This is the assertion that proves the walker did
        // not close the arm along with the hole.
        console.log(`  with referrer (534-bit parties): exit=${exitOf(res, s.registrar)} ` +
                    `referrer received ${(Number(paid) / 1e9).toFixed(6)} GRAM`);
        expect(exitOf(res, s.registrar)).toBe(0);
        expect(paid).toBeGreaterThan(0n);
    });

    it('OVER-FIX CONTROL: a reveal to a DIFFERENT newOwner than the sender still works', async () => {
        // The commitment binds the SENDER; `newOwner` is free. Proves the walker did
        // not accidentally couple the two.
        const h = regNameHash(NAME);
        const salt = 101n;
        const content = uriSuffixCell(NAME);
        const buyer = await s.bc.treasury('r21fok3');
        const recipient = await s.bc.treasury('r21frecipient');
        await commitFor(buyer, h, salt);
        const res = await buyer.send({
            to: s.registrar, value: GRAM(PAYMENT), bounce: false,
            body: revealBody({
                nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: recipient.address,
                name: NAME, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey,
                                             defaultSigValidUntil(), s.registrar, buyer.address),
            }),
        });
        expect(exitOf(res, s.registrar)).toBe(0);
        const owner = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h }]);
        const got = owner.stackReader.readAddress();
        console.log(`  gifted registration: owner=${got.toString().slice(0, 12)}… ` +
                    `expected=${recipient.address.toString().slice(0, 12)}…`);
        expect(got.equals(recipient.address)).toBe(true);
    });
});
