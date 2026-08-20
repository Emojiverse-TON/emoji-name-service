// R21-1 — TSA round 21. `Reveal`'s R18 body guard validates the ENVELOPE, not the REFS.
//
// TSA (v0.5.3, driven c4) reported three `cell underflow` (exit 9) sites inside the
// `Reveal` arm at code offsets 384/400/416 -- LDSTDADDR / LDOPTSTDADDR / ENDS -- with a
// witness whose top-level body was EXACTLY 704 bits with EXACTLY 4 refs, i.e. a body
// that satisfies R18's guard:
//
//     if (in.body.remainingBitsCount() != BODY_REVEAL          // 704
//         || in.body.remainingRefsCount() != BODY_REVEAL_REFS) // 4
//         { refundAndStop(in.senderAddress, 0, ERR_BAD_BODY); return; }
//
// The guard counts the envelope. `msg.parties.load()` (line ~3010) then deserialises
// ref 0 as `RevealParties { newOwner: address, referrer: address? }`, and nothing has
// checked that ref. TSA's witnesses carried ref-0 bit lengths of 266 / 533 / 534 / 704.
//
// R17-7 is the finding this is a continuation of: "a short body on a known opcode throws
// exit 9 *before* any handler code, defeating six rounds of refund-conversion work".
// R18 closed the envelope half on seven paid arms. This is the ref half, on the handler
// that carries the largest payment in the system.
//
// The harm is the same as R17-7's: exit 9 aborts the compute phase, so `refundAndStop`
// never runs. On a NON-BOUNCEABLE reveal -- which is what a bounce-stripping wallet
// sends, and is the exact scenario R18 measured at "29.9998 of 30 GRAM" -- the value
// stays with the registrar.
//
//   npx vitest run audit/round21/tsa/tests/R21TsaReveal.spec.ts
//
// Read-only: this spec deploys its own stack and mutates nothing in the repo.
//
// ===========================================================================
// FIXED. The assertions below were flipped when the fix landed; the numbers the
// finding was reported on are preserved verbatim in the comments and in the
// header block above, measured against build DF6B8A11047069C7.
//
//     BEFORE  parties ref 0/266/533/534/704 bits -> exit 9, kept 29.999750 of 30
//     AFTER   the same five                      -> exit 0, refund reason 478, 0 kept
//
// The guard is `revealPartiesIsWellFormed` in emoji_registrar_v4.tolk. It is a
// walker rather than a bit count because 534 IS the well-formed length of two
// internal addresses — only the addr_std tag check refuses that witness. The full
// proof, including the over-fix controls, is audit/round21/fixes/.
// ===========================================================================

import { describe, it, expect, beforeEach } from 'vitest';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { deployStack, GRAM, Stack } from '../../../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, defaultSigValidUntil, nameCell,
} from '../../../../wrappers/EmojiRegistrarV4';

const ERR_BAD_BODY = 468;       // R17-7/R18: the ENVELOPE does not match the struct
const ERR_BAD_BODY_REF = 478;   // R21-1: a REF the arm dereferences does not

function exitTo(res: any, to: Address): number | undefined {
    const txs = res.transactions.filter(
        (t: any) => t.inMessage?.info?.dest instanceof Address && t.inMessage.info.dest.equals(to));
    if (!txs.length) return undefined;
    const t = txs[txs.length - 1];
    return t.description?.computePhase?.type === 'vm' ? t.description.computePhase.exitCode : undefined;
}

/** R21-1: the refusals are refunds, so the reason lives in the RejectedRefund body
 *  (0x7e3a11c5 | queryId:64 | reason:32), not in the exit code. */
function reasonTo(res: any, to: Address): number | null {
    for (const t of res.transactions) {
        for (const m of (t.outMessages?.values?.() ?? [])) {
            if ((m as any).info?.dest?.toString() !== to.toString()) continue;
            const sl = ((m as any).body as Cell).beginParse();
            if (sl.remainingBits < 96) continue;
            if (sl.loadUint(32) !== 0x7e3a11c5) continue;
            sl.loadUint(64);
            return sl.loadUint(32);
        }
    }
    return null;
}

describe('R21-1  Reveal: the R18 body guard counts the envelope, not the refs', () => {
    let s: Stack & { admin: SandboxContract<TreasuryContract> };
    const NAME = '\u{1F680}\u{1F319}';
    const PAYMENT = '30';

    beforeEach(async () => { s = await deployStack({ fund: '400', partners: [] }); });

    /** A Reveal whose envelope is exactly 704 bits / 4 refs but whose `parties` ref
     *  (ref 0) is `partiesBits` bits of zeroes instead of a RevealParties cell. */
    function malformedReveal(partiesBits: number, nameHash: bigint, salt: bigint,
                             content: Cell, signature: Buffer): Cell {
        const parties = beginCell().storeUint(0, partiesBits).endCell();
        const b = beginCell()
            .storeUint(0x00000011, 32)
            .storeUint(0n, 64)
            .storeUint(nameHash, 256)
            .storeUint(salt, 256)
            .storeUint(2, 16)
            .storeUint(1, 16)
            .storeUint(defaultSigValidUntil(), 64)
            .storeRef(parties)                 // ref 0 -- the malformed one
            .storeRef(nameCell(NAME))          // ref 1
            .storeRef(content)                 // ref 2
            .storeRef(beginCell().storeBuffer(signature, 64).endCell())  // ref 3
            .endCell();
        // The premise of the finding: this body passes R18's guard.
        expect(b.bits.length).toBe(704);
        expect(b.refs.length).toBe(4);
        return b;
    }

    async function commitFor(buyer: SandboxContract<TreasuryContract>, h: bigint, salt: bigint) {
        await buyer.send({ to: s.registrar, value: GRAM('0.1'),
                           body: commitBody(commitmentHash(h, salt, buyer.address)) });
        s.bc.now! += 120;
    }

    // TSA's four witness ref-0 lengths, plus 0 (an empty ref) as the degenerate case.
    for (const partiesBits of [0, 266, 533, 534, 704]) {
        it(`parties ref of ${partiesBits} bits -> refund 478, payment returned (was exit 9, kept)`, async () => {
            const h = regNameHash(NAME);
            const salt = 4242n;
            const content = uriSuffixCell(NAME);
            const buyer = await s.bc.treasury('r21buyer' + partiesBits);
            await commitFor(buyer, h, salt);

            const sig = signAttestationV2(h, 2, content, s.signer.secretKey,
                                          defaultSigValidUntil(), s.registrar, buyer.address);   // R24-1
            const body = malformedReveal(partiesBits, h, salt, content, sig);

            const before = (await s.bc.getContract(s.registrar)).balance;
            const res = await buyer.send({
                to: s.registrar, value: GRAM(PAYMENT), body, bounce: false });
            const after = (await s.bc.getContract(s.registrar)).balance;

            const exit = exitTo(res, s.registrar);
            const kept = Number(after - before) / 1e9;
            console.log(`  parties=${partiesBits.toString().padStart(4)} bits  ` +
                        `exit=${exit}  registrar kept ${kept.toFixed(6)} of ${PAYMENT} GRAM  ` +
                        `(was exit 9 / kept 29.999750)`);

            // FIXED. R18's guard now covers the ref too, so this is a graceful
            // refusal: exit 0, the reason travelling in the RejectedRefund body as
            // 478 (ERR_BAD_BODY_REF — a REF is wrong, not the envelope), payment
            // returned. Before the fix it was exit 9 with 29.999750 of 30 GRAM kept.
            expect(exit).toBe(0);
            expect(reasonTo(res, buyer.address)).toBe(ERR_BAD_BODY_REF);
            expect(kept).toBeLessThan(0.01);
        });
    }

    it('control: a WELL-FORMED reveal on the same path succeeds (exit 0)', async () => {
        const h = regNameHash(NAME);
        const salt = 99n;
        const content = uriSuffixCell(NAME);
        const buyer = await s.bc.treasury('r21ok');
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
        expect(exitTo(res, s.registrar)).toBe(0);
    });

    // The A/B that stated the finding in one pair of numbers:
    //   703-bit envelope  -> guard fires -> refundAndStop -> exit 0, 0 GRAM kept
    //   704-bit envelope with a malformed parties ref -> exit 9, 29.99975 GRAM kept
    // `refundAndStop` RETURNS rather than throws, so the arm's success is exit 0 with
    // the value handed back; ERR_BAD_BODY (468) travels in the refund body, not the
    // exit code. That is why the broken case was visible only as a balance delta.
    //
    // Post-fix the two cases still differ, but in the REASON rather than in the
    // outcome — 468 here, 478 above — which is the whole point of giving the ref
    // failure its own code: the envelope was correct in the case that now answers 478.
    it('control: a 703-bit envelope IS caught by R18 (exit 0, value refunded)', async () => {
        // R18's own measured case, to show the guard works where it looks.
        const h = regNameHash(NAME);
        const salt = 7n;
        const content = uriSuffixCell(NAME);
        const buyer = await s.bc.treasury('r21short');
        await commitFor(buyer, h, salt);
        const sig = signAttestationV2(h, 2, content, s.signer.secretKey,
                                      defaultSigValidUntil(), s.registrar, buyer.address);   // R24-1
        const short = beginCell()
            .storeUint(0x00000011, 32).storeUint(0n, 64)
            .storeUint(h, 256).storeUint(salt, 256)
            .storeUint(2, 16).storeUint(1, 16)
            .storeUint(defaultSigValidUntil(), 63)   // one bit short
            .storeRef(beginCell().storeAddress(buyer.address).storeAddress(null).endCell())
            .storeRef(nameCell(NAME)).storeRef(content)
            .storeRef(beginCell().storeBuffer(sig, 64).endCell())
            .endCell();
        expect(short.bits.length).toBe(703);
        const before = (await s.bc.getContract(s.registrar)).balance;
        const res = await buyer.send({ to: s.registrar, value: GRAM(PAYMENT), body: short, bounce: false });
        const after = (await s.bc.getContract(s.registrar)).balance;
        const kept = Number(after - before) / 1e9;
        console.log(`  703-bit envelope: exit=${exitTo(res, s.registrar)} ` +
                    `reason=${reasonTo(res, buyer.address)} kept ${kept.toFixed(6)} GRAM`);
        expect(exitTo(res, s.registrar)).toBe(0);   // graceful refund, not a throw
        expect(reasonTo(res, buyer.address)).toBe(ERR_BAD_BODY);   // still 468, not 478
        expect(kept).toBeLessThan(0.01);            // the payment went back
    });
});
