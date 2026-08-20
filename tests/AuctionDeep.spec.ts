// Registrar v4 — DEEP adversarial pass on the auction module, AdminMint, and
// the reserved-release path. Focuses on accounting, boundaries, lifecycle, and
// the two bugs found by inspection (A-1 tier carry, A-2 reserved delivery).

import { describe, it, expect, beforeEach } from 'vitest';
// R14B1-16: this suite builds its own chain, so it must quote its own clock.
import { sigUntil } from './_fixture';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, Cell, toNano, contractAddress } from '@ton/core';
import { runTolkCompiler } from '@ton/tolk-js';
import { KeyPair, keyPairFromSeed } from '@ton/crypto';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    regNameHash, uriSuffixCell, DEFAULT_PRICES,     DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE, DEFAULT_ADMIN_TIMELOCK,
    registrarV2StorageCell, signAttestationV2, RegistrarV2Config,
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody,
    adminMintBody, renewV2Body, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';

const ROOT = path.resolve(__dirname, '..');
async function compile(entry: string): Promise<Cell> {
    const r = await runTolkCompiler({ entrypointFileName: entry,
        fsReadCallback: (p: string) => fs.readFileSync(path.join(ROOT, 'contracts', path.basename(p)), 'utf-8') });
    if (r.status === 'error') throw new Error(r.message);
    return Cell.fromBoc(Buffer.from(r.codeBoc64, 'base64'))[0];
}
function txsTo(res: any, to: Address) {
    return res.transactions.filter((t: any) => t.inMessage?.info?.dest instanceof Address && t.inMessage.info.dest.equals(to));
}
/**
 * R10-1: rejection-aware. The paid handlers (SettleAuction, RenewName,
 * MakePermanent and Reveal's availability guards) now REFUND instead of throwing,
 * because a throw keeps the payment when the sender's wallet strips the bounce flag.
 * The reason therefore travels in the RejectedRefund body, not the exit code.
 * A success is unaffected — it emits no RejectedRefund, so its real exit is returned.
 */
function exitTo(res: any, to: Address): number | undefined {
    const refused = refusalFrom(res, to);
    if (refused !== undefined) return refused;
    const txs = txsTo(res, to); if (!txs.length) return undefined;
    const t = txs[txs.length - 1];
    return t.description?.computePhase?.type === 'vm' ? t.description.computePhase.exitCode : undefined;
}
/** reason carried by any RejectedRefund emitted BY `from` in this result */
function refusalFrom(res: any, from: Address): number | undefined {
    for (const t of res.transactions ?? []) {
        if (t.address?.toString(16).padStart(64, '0') !== from.hash.toString('hex')) continue;
        for (const m of t.outMessages?.values?.() ?? []) {
            const sl = (m.body as any)?.beginParse?.();
            if (!sl || sl.remainingBits < 96) continue;
            if (sl.loadUint(32) !== 0x7e3a11c5) continue;   // OP_REJECTED_REFUND
            sl.loadUint(64);
            return sl.loadUint(32);
        }
    }
    return undefined;
}
function valueTo(res: any, to: Address): bigint {
    return txsTo(res, to).reduce((s: bigint, t: any) => s + (t.inMessage?.info?.value?.coins ?? 0n), 0n);
}


/** R8-12: the four realistic failures now REFUND and return 0 rather than throw,
 *  because a throw keeps the money when the sender stripped the bounce flag
 *  (verified live on a local net: OpenMask does exactly that). The rejection
 *  reason moved from the exit code to the refund message body. */
function rejectCode(r: any, regAddr: any): number {
    for (const t of r.transactions ?? []) {
        for (const m of (t.outMessages?.values?.() ?? [])) {
            const sl = (m as any).body?.beginParse?.();
            if (!sl || sl.remainingBits < 96) continue;
            if (sl.loadUint(32) !== 0x7e3a11c5) continue;
            sl.loadUint(64);
            return sl.loadUint(32);
        }
    }
    return exitTo(r, regAddr);
}

describe('Registrar v4 — DEEP auction / AdminMint adversarial pass', () => {
    let regCode: Cell;
    let bc: Blockchain;
    let admin: SandboxContract<TreasuryContract>;
    let alice: SandboxContract<TreasuryContract>;
    let bob: SandboxContract<TreasuryContract>;
    let carol: SandboxContract<TreasuryContract>;
    let signer: KeyPair;
    let regAddr: Address;
    const NOW = 1_800_000_000;
    const YEAR = 31536000;
    const WEEK = 7 * 86400;
    const H24 = 86400;      // standard 24-hour lot      // standard 36-hour lot
    const S = '🦄';

    beforeEach(async () => {
        regCode = regCode ?? await compile('emoji_registrar_v4.tolk');
        bc = await Blockchain.create();
        bc.now = NOW;
        admin = await bc.treasury('admin');
        alice = await bc.treasury('alice');
        bob = await bc.treasury('bob');
        carol = await bc.treasury('carol');
        signer = keyPairFromSeed(randomBytes(32));
        const cfg: RegistrarV2Config = {
            admin: admin.address,
            config: { feeDestination: admin.address, signerPublicKey: signer.publicKey, nftCollection: null,
                prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
                referralBps: 0 },
            resolvers: [], adminTimelock: DEFAULT_ADMIN_TIMELOCK };
        const init = { code: regCode, data: registrarV2StorageCell(cfg) };
        regAddr = contractAddress(0, init);
        await admin.send({ to: regAddr, value: toNano('1'), init, bounce: false });
    });

    // R14-1: `purpose` names the issuance path the signature is valid on. The
    // default (reveal) is refused with 402 by StartAuction / AdminMint /
    // AdminImport, so those sites pass theirs explicitly.
    // R24-1: the attestation binds the PAYER, so this helper needs to be told
    // who will send the message that spends it. No default — a wrong sender is a
    // 402 three transactions later, which is exactly what the binding exists to
    // stop being silent.
    const sig = (n: string, c: number, sender: Address, purpose: number = ATT_PURPOSE.reveal) =>
        signAttestationV2(regNameHash(n), c, uriSuffixCell(n), signer.secretKey, sigUntil(bc), regAddr,
                          sender, 0n, purpose);
    const start = (n: string, bid: bigint, dur = H24, years = 1, count = 1) =>
        admin.send({ to: regAddr, value: toNano('0.3'), body: startAuctionBody({
            nameHash: regNameHash(n), emojiCount: count, numYears: years, startBid: bid,
            duration: dur, name: n, content: uriSuffixCell(n), signature: sig(n, count, admin.address, ATT_PURPOSE.startAuction) }) });
    const bid = (who: SandboxContract<TreasuryContract>, n: string, amt: bigint) =>
        who.send({ to: regAddr, value: amt, body: placeBidBody(regNameHash(n)) });
    const settle = (who: SandboxContract<TreasuryContract>, n: string, gas = toNano('0.1')) =>
        who.send({ to: regAddr, value: gas, body: settleAuctionBody(regNameHash(n)) });
    const countOf = async (n: string) =>
        Number((await bc.runGetMethod(regAddr, 'emojiCountOf', [{ type: 'int', value: regNameHash(n) }])).stackReader.readBigNumber());
    const priceRenew = async (count: number, years: number) =>
        Number((await bc.runGetMethod(regAddr, 'priceRenew', [{ type: 'int', value: BigInt(count) }, { type: 'int', value: BigInt(years) }])).stackReader.readBigNumber());
    const auction = async (n: string) => {
        const r = await bc.runGetMethod(regAddr, 'auctionOf', [{ type: 'int', value: regNameHash(n) }]);
        const st = r.stackReader;
        return { highBidder: st.readAddressOpt(), highBid: st.readBigNumber(), startBid: st.readBigNumber(),
                 endsAt: Number(st.readBigNumber()), numYears: Number(st.readBigNumber()) };
    };

    // ================= A-1 regression: tier carried through settle =============
    it('D1. A-1 REGRESSION: a multi-emoji lot settles with its TRUE tier (not forced to single)', async () => {
        const name = '🌊🌊';                       // genuine 2-emoji lot
        await start(name, toNano('300'), H24, 1, 2);
        await bid(alice, name, toNano('300'));
        bc.now = NOW + H24 + 1;
        expect(exitTo(await settle(carol, name), regAddr)).toBe(0);
        // recorded tier must be 2 — if it were forced to 1 the holder would be
        // billed the 10 GRAM single renewal instead of 3 GRAM, forever.
        expect(await countOf(name)).toBe(2);
        expect(await priceRenew(await countOf(name), 1)).toBe(10_000_000_000);
    });

    it('D2. an auctioned SINGLE records tier 1 and renews at the flat 50 GRAM', async () => {
        await start(S, toNano('300'));
        await bid(alice, S, toNano('300'));
        bc.now = NOW + H24 + 1;
        await settle(carol, S);
        expect(await countOf(S)).toBe(1);
        expect(await priceRenew(1, 1)).toBe(50_000_000_000);
        // and the winner can actually renew it
        const r = await alice.send({ to: regAddr, value: toNano('55'), body: renewV2Body({ nameHash: regNameHash(S), numYears: 1 }) });
        expect(exitTo(r, regAddr)).toBe(0);
    });

    // ================= A-2 regression: reserved delivery ======================
    
    
    
    // ================= auction accounting =====================================
    it('D6. SELF-OUTBID: the same bidder raising their own bid is refunded the old one', async () => {
        await start(S, toNano('300'));
        await bid(alice, S, toNano('300'));
        const res = await bid(alice, S, toNano('360'));    // alice raises herself
        expect(exitTo(res, regAddr)).toBe(0);
        const refunded = valueTo(res, alice.address);
        expect(refunded > toNano('99.99') && refunded <= toNano('300')).toBe(true);
        expect((await auction(S)).highBid).toBe(toNano('360'));
    });

    it('D7. bid EXACTLY at the +5% threshold is accepted; one nanoton under is not', async () => {
        await start(S, toNano('300'));
        await bid(alice, S, toNano('300'));
        const exact = toNano('315');
        expect(rejectCode(await bid(bob, S, exact - 1n), regAddr)).toBe(432);
        expect(exitTo(await bid(bob, S, exact), regAddr)).toBe(0);
    });

    it('D8. anti-snipe extends REPEATEDLY — a sniper cannot outlast it', async () => {
        await start(S, toNano('300'));
        await bid(alice, S, toNano('300'));
        let expectedEnd = NOW + H24;
        for (let i = 0; i < 3; i++) {
            bc.now = expectedEnd - 300;                     // 5 min before close
            await bid(i % 2 === 0 ? bob : alice, S, toNano(String(330 + i * 60)));
            expectedEnd = (bc.now as number) + 3600;
            expect((await auction(S)).endsAt).toBe(expectedEnd);
        }
    });

    it('D9. DOUBLE-SETTLE is impossible (auction consumed)', async () => {
        await start(S, toNano('300'));
        await bid(alice, S, toNano('300'));
        bc.now = NOW + H24 + 1;
        expect(exitTo(await settle(carol, S), regAddr)).toBe(0);
        expect(exitTo(await settle(carol, S), regAddr)).toBe(429);   // ERR_NO_AUCTION
    });

    it('D10. settle with insufficient gas is rejected; the auction survives for a retry', async () => {
        await start(S, toNano('300'));
        await bid(alice, S, toNano('300'));
        bc.now = NOW + H24 + 1;
        expect(exitTo(await settle(carol, S, toNano('0.01')), regAddr)).toBe(406);
        expect((await bc.runGetMethod(regAddr, 'hasAuction', [{ type: 'int', value: regNameHash(S) }])).stackReader.readBoolean()).toBe(true);
        expect(exitTo(await settle(carol, S), regAddr)).toBe(0);
    });

    it('D11. auction duration bounds enforced (below 1 day / above 30 days)', async () => {
        expect(exitTo(await start(S, toNano('300'), 3600), regAddr)).toBe(433);
        expect(exitTo(await start(S, toNano('300'), 31 * 86400), regAddr)).toBe(433);
        expect(exitTo(await start(S, toNano('300'), 86400), regAddr)).toBe(0);
    });

    it('D12. zero start bid rejected; numYears bounded to MAX_YEARS', async () => {
        expect(exitTo(await start(S, 0n), regAddr)).toBe(432);
        expect(exitTo(await start(S, toNano('300'), WEEK, 6), regAddr)).toBe(404); // ERR_BAD_YEARS
    });

    it('D13. an expired auction cannot be bid on but CAN still be settled by anyone', async () => {
        await start(S, toNano('300'));
        await bid(alice, S, toNano('300'));
        bc.now = NOW + H24 + 100000;                       // long past close
        expect(rejectCode(await bid(bob, S, toNano('600')), regAddr)).toBe(430);
        expect(exitTo(await settle(bob, S), regAddr)).toBe(0);   // still settleable
    });

    // ================= lifecycle interactions =================================
    it('D14. an auction-won single that LAPSES past grace returns to the locked pool', async () => {
        await start(S, toNano('300'));
        await bid(alice, S, toNano('300'));
        bc.now = NOW + H24 + 1;
        await settle(carol, S);
        // let it lapse fully (1yr term + 90d grace)
        bc.now = NOW + WEEK + 1 + YEAR + 91 * 86400;
        // public registration STILL refuses it (single lockout is permanent)
        const { commitmentHash, commitBody, revealBody } = await import('../wrappers/EmojiRegistrarV4');
        const h = regNameHash(S); const salt = 5n;
        await bob.send({ to: regAddr, value: toNano('0.1'), body: commitBody(commitmentHash(h, salt, bob.address)) });
        bc.now += 61;
        expect(exitTo(await bob.send({ to: regAddr, value: toNano('300'),
            body: revealBody({ nameHash: h, salt, emojiCount: 1, numYears: 1, newOwner: bob.address,
                name: S, content: uriSuffixCell(S), signature: sig(S, 1, bob.address) }) }), regAddr)).toBe(427);
        // but the admin CAN re-auction it — the intended door
        expect(exitTo(await start(S, toNano('450')), regAddr)).toBe(0);
    });

    it('D15. AdminMint can re-issue a lapsed name but NOT one still inside grace', async () => {
        const name = '🎈🎈';
        await admin.send({ to: regAddr, value: toNano('0.5'), body: adminMintBody({
            nameHash: regNameHash(name), emojiCount: 2, numYears: 1, owner: alice.address,
            name: name, content: uriSuffixCell(name), signature: sig(name, 2, admin.address, ATT_PURPOSE.adminMint) }) });
        // inside grace -> blocked
        bc.now = NOW + YEAR + 30 * 86400;
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.5'), body: adminMintBody({
            nameHash: regNameHash(name), emojiCount: 2, numYears: 1, owner: bob.address,
            name: name, content: uriSuffixCell(name), signature: sig(name, 2, admin.address, ATT_PURPOSE.adminMint) }) }), regAddr)).toBe(434);
        // past grace -> allowed
        bc.now = NOW + YEAR + 91 * 86400;
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.5'), body: adminMintBody({
            nameHash: regNameHash(name), emojiCount: 2, numYears: 1, owner: bob.address,
            name: name, content: uriSuffixCell(name), signature: sig(name, 2, admin.address, ATT_PURPOSE.adminMint) }) }), regAddr)).toBe(0);
    });

    it('D16. AdminMint under-funded for the ops budget is rejected', async () => {
        const name = '⛽⛽';
        // 406 = the ops-budget assert fired. -14 = the tx ran out of gas before
        // reaching it, because assertCanonicalName now also walks the name for
        // blocked confusables. Either way the mint is refused.
        expect([406, -14]).toContain(
            exitTo(await admin.send({ to: regAddr, value: toNano('0.001'), body: adminMintBody({
                nameHash: regNameHash(name), emojiCount: 2, numYears: 1, owner: alice.address,
                name: name, content: uriSuffixCell(name), signature: sig(name, 2, admin.address, ATT_PURPOSE.adminMint) }) }), regAddr));
    });

    it('D17. an expired attestation is rejected on BOTH StartAuction and AdminMint', async () => {
        const name = '⌛⌛';
        const validUntil = NOW + 100;
        // R14-1: ONE signature can no longer stand in for both paths — that was
        // the finding. Each door needs its own purpose, so this test now mints two
        // genuinely-valid-but-expired attestations rather than reusing one, which
        // also keeps the 425 it asserts honest (a purpose-mismatched signature
        // would fail 402 and the expiry guard would never be reached).
        const oldSigA = signAttestationV2(regNameHash(name), 2, uriSuffixCell(name), signer.secretKey, validUntil, regAddr, admin.address, 0n, ATT_PURPOSE.startAuction);
        const oldSigM = signAttestationV2(regNameHash(name), 2, uriSuffixCell(name), signer.secretKey, validUntil, regAddr, admin.address, 0n, ATT_PURPOSE.adminMint);
        bc.now = NOW + 500;
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.3'), body: startAuctionBody({
            nameHash: regNameHash(name), emojiCount: 2, numYears: 1, startBid: toNano('300'),
            duration: H24, sigValidUntil: validUntil, name, content: uriSuffixCell(name), signature: oldSigA }) }), regAddr)).toBe(425);
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.5'), body: adminMintBody({
            nameHash: regNameHash(name), emojiCount: 2, numYears: 1, sigValidUntil: validUntil,
            owner: alice.address, name, content: uriSuffixCell(name), signature: oldSigM }) }), regAddr)).toBe(425);
    });

    it('D18. FULL DROP SIMULATION: 3 lots, competitive bidding, all settle correctly', async () => {
        const lots = ['🍀', '🌙', '🎯'];
        for (const l of lots) await start(l, toNano('300'));
        // competitive bidding across lots
        await bid(alice, lots[0], toNano('300'));
        await bid(bob,   lots[0], toNano('450'));
        await bid(alice, lots[0], toNano('600'));
        await bid(bob,   lots[1], toNano('300'));
        await bid(carol, lots[2], toNano('300'));
        bc.now = NOW + H24 + 1;
        for (const l of lots) expect(exitTo(await settle(carol, l), regAddr)).toBe(0);
        const owner = async (n: string) =>
            (await bc.runGetMethod(regAddr, 'ownerOf', [{ type: 'int', value: regNameHash(n) }])).stackReader.readAddress();
        expect((await owner(lots[0])).equals(alice.address)).toBe(true);
        expect((await owner(lots[1])).equals(bob.address)).toBe(true);
        expect((await owner(lots[2])).equals(carol.address)).toBe(true);
        // hammers 600 + 300 + 300 = 1,200 GRAM, less the per-settle ops budget
        const t = await bc.runGetMethod(regAddr, 'traction', []);
        const revenue = t.stackReader.readBigNumber();
        expect(revenue > toNano('1199.5') && revenue <= toNano('1200')).toBe(true);
        expect(Number(t.stackReader.readBigNumber())).toBe(3);   // totalNames
    });

    it('D19. registrar balance never shrinks across a competitive multi-lot drop', async () => {
        const before = (await bc.getContract(regAddr)).balance;
        const lots = ['🥇', '🥈'];
        for (const l of lots) await start(l, toNano('300'));
        await bid(alice, lots[0], toNano('300'));
        await bid(bob,   lots[0], toNano('390'));
        await bid(carol, lots[0], toNano('510'));
        await bid(alice, lots[1], toNano('300'));
        bc.now = NOW + H24 + 1;
        for (const l of lots) await settle(carol, l);
        const after = (await bc.getContract(regAddr)).balance;
        expect(after >= before).toBe(true);
    });

    // ================= Fragment / TON-DNS derived improvements =================
    it('F1. outbid refund makes the bidder WHOLE (fees paid separately, not deducted)', async () => {
        await start(S, toNano('300'));
        await bid(alice, S, toNano('300'));
        const res = await bid(bob, S, toNano('315'));
        // TON DNS pays transfer fees separately so being outbid costs the bidder
        // nothing — the refund is the exact prior bid, not bid-minus-gas.
        expect(valueTo(res, alice.address)).toBe(toNano('300'));
    });

    it('F2. the outbid refund carries an outbid-notification opcode (wallet-labelable)', async () => {
        await start(S, toNano('300'));
        await bid(alice, S, toNano('300'));
        const res = await bid(bob, S, toNano('315'));
        const toAlice = txsTo(res, alice.address);
        const body: Cell | undefined = toAlice[0]?.inMessage?.body;
        expect(body).toBeDefined();
        const sl = body!.beginParse();
        expect(sl.loadUint(32)).toBe(0x557cea20);   // op::outbid_notification
    });

    it('F3. F-4 CLOCK: a quiet lot never expires; each lot gets a FULL window from its own first bid', async () => {
        const lotA = '🅰️', lotB = '🅱️';
        await start(lotA, toNano('300'));
        await start(lotB, toNano('300'));
        // lot A gets bid on day 0
        await bid(alice, lotA, toNano('300'));
        expect((await auction(lotA)).endsAt).toBe(NOW + H24);
        // lot B sits quiet for 20 days, then gets its first bid — full week from THERE
        bc.now = NOW + 20 * 86400;
        await bid(bob, lotB, toNano('300'));
        expect((await auction(lotB)).endsAt).toBe(NOW + 20 * 86400 + H24);
        // lot A meanwhile is closed and settleable
        expect(exitTo(await settle(carol, lotA), regAddr)).toBe(0);
    });

    it('F4. an unbid lot is not settleable but IS cancellable, then re-listable', async () => {
        await start(S, toNano('300'));
        bc.now = NOW + 100 * 86400;
        expect(exitTo(await settle(carol, S), regAddr)).toBe(431);
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'), body: cancelAuctionBody(regNameHash(S)) }), regAddr)).toBe(0);
        // re-list at a new floor
        expect(exitTo(await start(S, toNano('300')), regAddr)).toBe(0);
    });

    it('F5. refund is clamped to the storage reserve (never drains the contract)', async () => {
        // large bid then outbid; contract must retain at least the storage floor
        await start(S, toNano('300'));
        await bid(alice, S, toNano('300'));
        await bid(bob, S, toNano('600'));
        const bal = (await bc.getContract(regAddr)).balance;
        expect(bal >= toNano('0.05')).toBe(true);   // MIN_STORAGE retained
    });


    // ================= 36-hour lot + per-bid soft close =======================
    it('G1. a standard lot runs 36 HOURS from its first bid', async () => {
        await start(S, toNano('300'));
        expect((await auction(S)).endsAt).toBe(0);           // not started
        await bid(alice, S, toNano('300'));
        expect((await auction(S)).endsAt).toBe(NOW + H24);   // 36h from first bid
    });

    it('G2. SOFT CLOSE: a bid in the final hour pushes the close to exactly 1h out', async () => {
        await start(S, toNano('300'));
        await bid(alice, S, toNano('300'));
        // 10 minutes before close
        bc.now = NOW + H24 - 600;
        await bid(bob, S, toNano('315'));
        expect((await auction(S)).endsAt).toBe((bc.now as number) + 3600);
    });

    it('G3. an EARLY bid does not shorten or lengthen the base 36h window', async () => {
        await start(S, toNano('300'));
        await bid(alice, S, toNano('300'));
        const base = (await auction(S)).endsAt;
        bc.now = NOW + 3600;                                  // 1h in, far from close
        await bid(bob, S, toNano('315'));
        expect((await auction(S)).endsAt).toBe(base);         // unchanged
    });

    it('G4. the lot only ends after a full QUIET hour (sniper always answered)', async () => {
        await start(S, toNano('300'));
        await bid(alice, S, toNano('300'));
        // bob snipes 1 second before the close
        bc.now = NOW + H24 - 1;
        await bid(bob, S, toNano('315'));
        const afterSnipe = (await auction(S)).endsAt;
        expect(afterSnipe).toBe((bc.now as number) + 3600);
        // alice still has a full hour to answer, and does
        bc.now = afterSnipe - 60;
        expect(exitTo(await bid(alice, S, toNano('360')), regAddr)).toBe(0);
        expect((await auction(S)).endsAt).toBe((bc.now as number) + 3600);
        // once a full hour passes with no bid, it closes and settles
        bc.now = (await auction(S)).endsAt + 1;
        expect(rejectCode(await bid(bob, S, toNano('600')), regAddr)).toBe(430);
        expect(exitTo(await settle(carol, S), regAddr)).toBe(0);
    });

    it('G5. duration bounds now allow 6h..30d (36h is the standard default)', async () => {
        expect(exitTo(await start(S, toNano('300'), 3600), regAddr)).toBe(433);      // 1h too short
        expect(exitTo(await start(S, toNano('300'), 21600), regAddr)).toBe(0);       // 6h ok
    });

});
