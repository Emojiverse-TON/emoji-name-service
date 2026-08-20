import { announceMinterBody } from '../../../../wrappers/EmojiNft';
// R21-2 — TSA round 21. The R17-7 short-body class on the arms a THIRD PARTY can send.
//
// R18 shipped body-length guards on seven arms of the registrar, all of them the PAID
// ones: Commit, Reveal, RenewName, MakePermanent, PlaceBid, SettleAuction,
// SweepCommitment. Structural count, measured rather than asserted:
//
//     emoji_registrar_v4.tolk    7 per-arm `remainingBitsCount() != BODY_*` guards
//     emoji_nft_item.tolk        0   (only the V7-26 `< 32` opcode-presence guard)
//     emoji_nft_collection.tolk  0   (same)
//     emoji_resolver_v2.tolk     0   (same)
//
// TSA's driven-c4 run reports exit 9 on every unguarded arm it can reach. Most of those
// arms are admin-only or collection-only, so the harm is self-inflicted by a privileged
// caller. This spec measures the ones that are NOT: two permissionless registrar repair
// ops, and the standard TEP-62 transfer on the item -- the op every marketplace and
// wallet sends.
//
// What is being established is the SIZE of the consequence, not its novelty: the class
// is R17-7, already documented. The question R18 leaves open is what it costs on the
// arms it did not cover.
//
//   npx vitest run --config audit/round21/tsa/vitest.r21.config.ts
//
// Read-only: deploys its own stack, mutates nothing in the repo.
//
// ===========================================================================
// FIXED. The assertions below were flipped when the fix landed; the numbers the
// finding was reported on are preserved verbatim in the comments, measured against
// builds DF6B8A11047069C7 (registrar) and 9E9F0B3791770749 (item).
//
//     BEFORE  AdoptItem 32/96-bit, bounce=false -> exit 9, kept 0.249803 / 0.249801
//             PushTerm  32/96-bit, bounce=false -> exit 9, kept 0.099807 / 0.099804
//             item AskTransfer 64/256/512/640   -> exit 9, kept ~0.0998 each
//     AFTER   all of them                       -> exit 0, refund reason 468, 0 kept
//
// The registrar's two arms got the R18 predicate verbatim. The item's got a WALKER
// (`askTransferBodyIsWellFormed`) because `AskTransfer` has no fixed length, and a
// refund rather than a throw because on this contract a throw keeps the value from
// a bounce-stripping wallet just as exit 9 did — the R17-34 conclusion. The full
// proof, including an exhaustive prefix sweep and the over-fix controls, is in
// audit/round21/fixes/.
// ===========================================================================

import { describe, it, expect, beforeEach } from 'vitest';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, beginCell, Cell } from '@ton/core';
import { deployStack, GRAM, Stack } from '../../../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, defaultSigValidUntil, setNftCollectionBody,
} from '../../../../wrappers/EmojiRegistrarV4';

const ERR_BAD_BODY = 468;   // R21-2: the registrar's number, reused on the item

function exitTo(res: any, to: Address): number | undefined {
    const txs = res.transactions.filter(
        (t: any) => t.inMessage?.info?.dest instanceof Address && t.inMessage.info.dest.equals(to));
    if (!txs.length) return undefined;
    const t = txs[txs.length - 1];
    return t.description?.computePhase?.type === 'vm' ? t.description.computePhase.exitCode : undefined;
}

/** R21-2: these refusals are refunds now, so the reason is in the RejectedRefund
 *  body (0x7e3a11c5 | queryId:64 | reason:32), not in the exit code. */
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

const REG_OP = { adoptItem: 0x29, pushTerm: 0x28 };
const ITEM_OP = { askTransfer: 0x5fcc3d14 };

describe('R21-2  short body on third-party-reachable arms', () => {
    let s: Stack & { admin: SandboxContract<TreasuryContract> };
    beforeEach(async () => { s = await deployStack({ fund: '400', partners: [] }); });

    // TSA witness body lengths for these ops were 32 (opcode only) and 96 (opcode+queryId).
    const SHORT = [32, 96] as const;

    for (const [label, op, value] of [
        ['AdoptItem (permissionless repair)', REG_OP.adoptItem, '0.25'],
        ['PushTerm  (permissionless repair)', REG_OP.pushTerm, '0.10'],
    ] as const) {
        for (const bits of SHORT) {
            for (const bounce of [false, true]) {
                it(`registrar ${label} ${bits}-bit body, bounce=${bounce}`, async () => {
                    const stranger = await s.bc.treasury(`r21s${op}${bits}${bounce}`);
                    const body = bits === 32
                        ? beginCell().storeUint(op, 32).endCell()
                        : beginCell().storeUint(op, 32).storeUint(0n, 64).endCell();
                    expect(body.bits.length).toBe(bits);

                    const before = (await s.bc.getContract(s.registrar)).balance;
                    const res = await stranger.send({ to: s.registrar, value: GRAM(value), body, bounce });
                    const after = (await s.bc.getContract(s.registrar)).balance;
                    const kept = Number(after - before) / 1e9;
                    console.log(`  ${label} bits=${bits} bounce=${bounce} -> ` +
                                `exit=${exitTo(res, s.registrar)} ` +
                                `reason=${reasonTo(res, stranger.address)} ` +
                                `kept ${kept.toFixed(6)} of ${value} GRAM`);
                    // FIXED. The point WAS: a non-bounceable send leaves the value
                    // behind while a bounceable one gets it back, both on an
                    // uncatalogued exit 9. Now the bounce flag is irrelevant — the
                    // refund is explicit and carries 468 either way.
                    expect(exitTo(res, s.registrar)).toBe(0);
                    expect(reasonTo(res, stranger.address)).toBe(ERR_BAD_BODY);
                    expect(kept).toBeLessThan(0.02);
                });
            }
        }
    }

    it('item AskTransfer (TEP-62 transfer) with a truncated body -> refund 468 (was exit 9)', async () => {
        // The item must actually be DEPLOYED for this arm to mean anything, so do a
        // real commit+reveal first. Without this the sends land on an uninitialised
        // account and every assertion passes vacuously.
        const NAME = '\u{1F680}\u{1F319}';
        const h = regNameHash(NAME);
        const salt = 31337n;
        const content = uriSuffixCell(NAME);
        // deployStack leaves nftCollection unset; the registrar only mints once wired
        // (this is what scripts/tsa-state.ts does before driving the stack).
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
                             body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const buyer = await s.bc.treasury('r21owner');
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

        const itemAddr = s.itemAddr(h);
        const acc = await s.bc.getContract(itemAddr);
        const deployed = !!(acc.account as any)?.account?.storage?.state?.state?.code;
        console.log(`  item ${itemAddr.toString().slice(0, 12)}… deployed=${deployed} ` +
                    `balance=${(Number(acc.balance) / 1e9).toFixed(4)}`);
        expect(deployed).toBe(true);   // the premise -- fail loudly rather than vacuously

        // TSA's witnesses: 64, 256, 512, 630, 640, 768 bits -- all truncated transfers.
        for (const bits of [64, 256, 512, 640]) {
            const b = beginCell().storeUint(ITEM_OP.askTransfer, 32);
            if (bits > 32) b.storeUint(0n, bits - 32);
            const before = (await s.bc.getContract(itemAddr)).balance;
            const res = await buyer.send({ to: itemAddr, value: GRAM('0.1'),
                                           body: b.endCell(), bounce: false });
            const after = (await s.bc.getContract(itemAddr)).balance;
            const e = exitTo(res, itemAddr);
            console.log(`  item AskTransfer bits=${bits} -> exit=${e} ` +
                        `reason=${reasonTo(res, buyer.address)} ` +
                        `kept ${(Number(after - before) / 1e9).toFixed(6)} GRAM ` +
                        `(was exit 9 / kept ~0.0998)`);
            expect(e).toBe(0);                                     // was 9
            expect(reasonTo(res, buyer.address)).toBe(ERR_BAD_BODY);
            expect(Number(after - before) / 1e9).toBeLessThan(0.005);
        }
    });
});
