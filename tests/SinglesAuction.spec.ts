// Registrar v4 — singles-by-auction policy + AdminMint (July 23 decisions).
// Auctions are the highest-risk addition, so they get the heaviest adversarial
// coverage: bid accounting, refunds, anti-snipe, settlement, and the lockout
// invariants that keep singles out of public registration permanently.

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
    makePermanentBody, setPermanentPriceBody, setPartnerBody, DEFAULT_PERMANENT_PRICE, lockPricesBody,
    setFirstYearPriceBody, setReferralBpsBody,
    renewV2Body,
    setNormalizationPolicyBody, lockNormalizationPolicyBody,
    regNameHash, uriSuffixCell, DEFAULT_PRICES,     DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE, DEFAULT_ADMIN_TIMELOCK,
    registrarV2StorageCell, signAttestationV2, RegistrarV2Config,
    commitmentHash, commitBody, revealBody,
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody, adminMintBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';

const ROOT = path.resolve(__dirname, '..');
async function compile(entry: string): Promise<Cell> {
    const r = await runTolkCompiler({ entrypointFileName: entry,
        fsReadCallback: (p: string) => fs.readFileSync(path.join(ROOT, 'contracts', path.basename(p)), 'utf-8') });
    if (r.status === 'error') throw new Error(r.message);
    return Cell.fromBoc(Buffer.from(r.codeBoc64, 'base64'))[0];
}
function totalValueTo(res: any, to: Address): bigint {
    return txsTo(res, to).reduce((sum: bigint, t: any) => sum + (t.inMessage?.info?.value?.coins ?? 0n), 0n);
}
function txsTo(res: any, to: Address) {
    return res.transactions.filter((t: any) => t.inMessage?.info?.dest instanceof Address && t.inMessage.info.dest.equals(to));
}
/**
 * R10-1: rejection-aware. The paid handlers (SettleAuction, RenewName,
 * MakePermanent, and Reveal's availability guards) now REFUND instead of throwing,
 * because a throw keeps the payment when the sender's wallet strips the bounce flag
 * — which OpenMask was verified doing live. The reason therefore travels in the
 * RejectedRefund body rather than the compute exit code.
 *
 * Reporting the refusal reason when one exists keeps every "must be rejected with
 * N" assertion below meaningful and mechanism-independent. A success is unaffected:
 * a successful op emits no RejectedRefund, so its real exit code is returned.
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


/** R8-12: the realistic paid-path failures REFUND and return exit 0 rather than
 *  throw — a throw keeps the money when the sender stripped the bounce flag, and
 *  OpenMask was verified doing exactly that on a live local net. The reason moved
 *  into the refund message. */
function rejectCode(r: any): number {
    for (const t of r?.transactions ?? []) {
        for (const m of (t.outMessages?.values?.() ?? [])) {
            const sl = (m as any).body?.beginParse?.();
            if (!sl || sl.remainingBits < 96) continue;
            if (sl.loadUint(32) !== 0x7e3a11c5) continue;
            sl.loadUint(64);
            return sl.loadUint(32);
        }
    }
    return 0;
}

describe('Registrar v4 — singles lockout, auctions, AdminMint', () => {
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
    const SINGLE = '🦄';
    const WEEK = 7 * 86400;
    const H24 = 86400;      // standard 24-hour lot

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

    // R14-1: `purpose` names the issuance path. A reveal-purpose signature is
    // refused with 402 by StartAuction / AdminMint / AdminImport and vice versa,
    // so every admin-path caller below passes its own.
    // R24-1: the attestation binds the PAYER, so the helper is told who sends the
    // message that spends it — the admin on the three admin doors, the buyer on a
    // reveal. Deliberately no default: a wrong sender surfaces only as a 402.
    const sig = (name: string, count: number, sender: Address, purpose: number = ATT_PURPOSE.reveal) =>
        signAttestationV2(regNameHash(name), count, uriSuffixCell(name), signer.secretKey,
                          sigUntil(bc), regAddr, sender, 0n, purpose);

    async function startAuction(name: string, startBid: bigint, duration = H24, years = 1) {
        return admin.send({ to: regAddr, value: toNano('0.3'), body: startAuctionBody({
            nameHash: regNameHash(name), emojiCount: 1, numYears: years, startBid, duration,
            name, content: uriSuffixCell(name), signature: sig(name, 1, admin.address, ATT_PURPOSE.startAuction) }) });
    }
    const auction = async (name: string) => {
        const r = await bc.runGetMethod(regAddr, 'auctionOf', [{ type: 'int', value: regNameHash(name) }]);
        const st = r.stackReader;
        return { highBidder: st.readAddressOpt(), highBid: st.readBigNumber(), startBid: st.readBigNumber(),
                 endsAt: Number(st.readBigNumber()), numYears: Number(st.readBigNumber()) };
    };
    const minNext = async (name: string) =>
        (await bc.runGetMethod(regAddr, 'minNextBid', [{ type: 'int', value: regNameHash(name) }])).stackReader.readBigNumber();
    const ownerOf = async (name: string) =>
        (await bc.runGetMethod(regAddr, 'ownerOf', [{ type: 'int', value: regNameHash(name) }])).stackReader.readAddress();

    // ---- SINGLES LOCKOUT (the core policy reversal) ----
    it('P1. a single CANNOT be publicly registered via commit-reveal', async () => {
        const h = regNameHash(SINGLE); const salt = 1n;
        await alice.send({ to: regAddr, value: toNano('0.1'), body: commitBody(commitmentHash(h, salt, alice.address)) });
        bc.now = NOW + 61;
        const res = await alice.send({ to: regAddr, value: toNano('90'),
            body: revealBody({ nameHash: h, salt, emojiCount: 1, numYears: 1, newOwner: alice.address,
                name: SINGLE, content: uriSuffixCell(SINGLE), signature: sig(SINGLE, 1, alice.address) }) });
        expect(exitTo(res, regAddr)).toBe(427); // ERR_SINGLE_LOCKED
    });

    it('P2. a single cannot be smuggled in by claiming a higher tier (attestation binds count)', async () => {
        const h = regNameHash(SINGLE); const salt = 2n;
        await alice.send({ to: regAddr, value: toNano('0.1'), body: commitBody(commitmentHash(h, salt, alice.address)) });
        bc.now = NOW + 61;
        // claim count=2 with a count-1 signature
        const res = await alice.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: alice.address,
                name: SINGLE, content: uriSuffixCell(SINGLE), signature: sig(SINGLE, 1, alice.address) }) });
        expect(exitTo(res, regAddr)).toBe(402); // ERR_BAD_SIGNATURE
    });

    it('P3. 2+ emoji names still register normally (policy only locks singles)', async () => {
        const name = '🌈✨'; const h = regNameHash(name); const salt = 3n;
        await alice.send({ to: regAddr, value: toNano('0.1'), body: commitBody(commitmentHash(h, salt, alice.address)) });
        bc.now = NOW + 61;
        const res = await alice.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: alice.address,
                name, content: uriSuffixCell(name), signature: sig(name, 2, alice.address) }) });
        expect(exitTo(res, regAddr)).toBe(0);
    });

    // ---- AUCTION ----
    it('P4. admin starts a drop auction; state and min-bid are correct', async () => {
        const res = await startAuction(SINGLE, toNano('300'));
        expect(exitTo(res, regAddr)).toBe(0);
        const a = await auction(SINGLE);
        expect(a.highBidder).toBe(null);
        expect(a.startBid).toBe(toNano('300'));
        expect(a.endsAt).toBe(0);        // F-4: clock starts at the FIRST bid
        expect(await minNext(SINGLE)).toBe(toNano('300'));   // first bid = start bid
    });

    it('P5. non-admin cannot start an auction', async () => {
        const res = await alice.send({ to: regAddr, value: toNano('0.3'), body: startAuctionBody({
            nameHash: regNameHash(SINGLE), emojiCount: 1, numYears: 1, startBid: toNano('300'),
            duration: H24, name: SINGLE, content: uriSuffixCell(SINGLE), signature: sig(SINGLE, 1, admin.address, ATT_PURPOSE.startAuction) }) });
        expect(exitTo(res, regAddr)).toBe(401);
    });

    it('P6. bids: below start rejected; +5% raise enforced; outbid bidder REFUNDED', async () => {
        await startAuction(SINGLE, toNano('300'));
        // below start bid
        expect(rejectCode(await alice.send({ to: regAddr, value: toNano('299'), body: placeBidBody(regNameHash(SINGLE)) })) || exitTo(await alice.send({ to: regAddr, value: toNano('299'), body: placeBidBody(regNameHash(SINGLE)) }), regAddr)).toBe(432);
        // valid first bid
        expect(exitTo(await alice.send({ to: regAddr, value: toNano('300'), body: placeBidBody(regNameHash(SINGLE)) }), regAddr)).toBe(0);
        expect((await auction(SINGLE)).highBidder!.equals(alice.address)).toBe(true);
        // next must be >= 105 (+5%)
        expect(await minNext(SINGLE)).toBe(toNano('315'));
        expect(rejectCode(await bob.send({ to: regAddr, value: toNano('313'), body: placeBidBody(regNameHash(SINGLE)) })) || exitTo(await bob.send({ to: regAddr, value: toNano('313'), body: placeBidBody(regNameHash(SINGLE)) }), regAddr)).toBe(432);
        // bob outbids at 105 -> alice refunded exactly 100
        const res = await bob.send({ to: regAddr, value: toNano('315'), body: placeBidBody(regNameHash(SINGLE)) });
        expect(exitTo(res, regAddr)).toBe(0);
        // refunded in full, less a negligible forwarding fee (~0.00007 GRAM)
        const refunded = valueTo(res, alice.address);
        expect(refunded > toNano('299.99') && refunded <= toNano('300')).toBe(true);
        expect((await auction(SINGLE)).highBidder!.equals(bob.address)).toBe(true);
    });

    it('P7. ANTI-SNIPE: a bid in the final hour extends the close by an hour', async () => {
        await startAuction(SINGLE, toNano('300'));
        await alice.send({ to: regAddr, value: toNano('300'), body: placeBidBody(regNameHash(SINGLE)) });
        // jump to 10 minutes before close
        bc.now = NOW + H24 - 600;
        await bob.send({ to: regAddr, value: toNano('315'), body: placeBidBody(regNameHash(SINGLE)) });
        const a = await auction(SINGLE);
        expect(a.endsAt).toBe(NOW + H24 - 600 + 3600);   // pushed out a full hour
    });

    it('P8. bidding after the close is rejected', async () => {
        await startAuction(SINGLE, toNano('300'));
        await alice.send({ to: regAddr, value: toNano('300'), body: placeBidBody(regNameHash(SINGLE)) }); // starts the clock
        bc.now = NOW + H24 + 1;
        expect(rejectCode(await bob.send({ to: regAddr, value: toNano('600'), body: placeBidBody(regNameHash(SINGLE)) })) || exitTo(await bob.send({ to: regAddr, value: toNano('600'), body: placeBidBody(regNameHash(SINGLE)) }), regAddr)).toBe(430);
    });

    it('P9. SETTLE: winner receives the name for the auctioned term; revenue accrues', async () => {
        await startAuction(SINGLE, toNano('300'), H24, 2);
        await alice.send({ to: regAddr, value: toNano('300'), body: placeBidBody(regNameHash(SINGLE)) });
        await bob.send({ to: regAddr, value: toNano('450'), body: placeBidBody(regNameHash(SINGLE)) });
        // cannot settle while live
        expect(exitTo(await carol.send({ to: regAddr, value: toNano('0.1'), body: settleAuctionBody(regNameHash(SINGLE)) }), regAddr)).toBe(431);
        bc.now = NOW + H24 + 1;
        // permissionless settle (carol is a stranger)
        const res = await carol.send({ to: regAddr, value: toNano('0.1'), body: settleAuctionBody(regNameHash(SINGLE)) });
        expect(exitTo(res, regAddr)).toBe(0);
        expect((await ownerOf(SINGLE)).equals(bob.address)).toBe(true);
        const exp = Number((await bc.runGetMethod(regAddr, 'expiryOf', [{ type: 'int', value: regNameHash(SINGLE) }])).stackReader.readBigNumber());
        // R17-24 / R18: the term now runs FROM THE HAMMER (`auc.endsAt`), not from
        // whenever somebody gets round to settling. `nowTime + numYears * YEAR`
        // minted free term out of a settlement delay — a lot settled two years
        // late gave 7 years for a 5-year purchase. So the expiry is
        // `max(endsAt + numYears*YEAR, nowTime)`; settled one second after the
        // close, that is one second EARLIER than this test used to expect.
        //
        // The `max` floor is what keeps a very-late settle from issuing an
        // already-lapsed name: it lands at `nowTime`, inside GRACE, so the winner
        // still holds the exclusive right to renew.
        expect(exp).toBe(NOW + H24 + 2 * YEAR);           // endsAt + the 2-yr term
        expect(bc.now).toBe(NOW + H24 + 1);
        expect(exp).toBeGreaterThan(bc.now!);             // and not an already-lapsed name
        // auction cleared
        expect((await bc.runGetMethod(regAddr, 'hasAuction', [{ type: 'int', value: regNameHash(SINGLE) }])).stackReader.readBoolean()).toBe(false);
        const t = await bc.runGetMethod(regAddr, 'traction', []);
        expect(t.stackReader.readBigNumber() > toNano('149')).toBe(true);   // ~150 hammer minus ops
    });

    it('P10. F-4: an UNBID lot has no clock — it cannot be settled, only admin-cancelled', async () => {
        await startAuction(SINGLE, toNano('300'));
        // even far in the future, an unbid lot is not settleable (no clock ever started)
        bc.now = NOW + 365 * 86400;
        expect(exitTo(await carol.send({ to: regAddr, value: toNano('0.1'), body: settleAuctionBody(regNameHash(SINGLE)) }), regAddr)).toBe(431);
        // it is STILL biddable — a quiet lot never silently expires
        expect(exitTo(await alice.send({ to: regAddr, value: toNano('300'), body: placeBidBody(regNameHash(SINGLE)) }), regAddr)).toBe(0);
        // and the clock now runs from this first bid
        expect(Number((await bc.runGetMethod(regAddr, 'auctionEndsAt', [{ type: 'int', value: regNameHash(SINGLE) }])).stackReader.readBigNumber()))
            .toBe(NOW + 365 * 86400 + H24);
    });

    it('P11. admin may cancel an UNBID auction but NEVER one with a bid (bidders never stranded)', async () => {
        await startAuction(SINGLE, toNano('300'));
        await alice.send({ to: regAddr, value: toNano('300'), body: placeBidBody(regNameHash(SINGLE)) });
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'), body: cancelAuctionBody(regNameHash(SINGLE)) }), regAddr)).toBe(431);
        // a fresh, unbid auction can be cancelled
        const other = '🎲';
        await startAuction(other, toNano('300'));
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'), body: cancelAuctionBody(regNameHash(other)) }), regAddr)).toBe(0);
    });

    
    // ---- ADMINMINT ----
    it('P13. AdminMint issues a name free, any tier, for a fixed term', async () => {
        const name = '🤝🤝';
        const res = await admin.send({ to: regAddr, value: toNano('0.5'), body: adminMintBody({
            nameHash: regNameHash(name), emojiCount: 2, numYears: 3, owner: alice.address,
            name, content: uriSuffixCell(name), signature: sig(name, 2, admin.address, ATT_PURPOSE.adminMint) }) });
        expect(exitTo(res, regAddr)).toBe(0);
        expect((await ownerOf(name)).equals(alice.address)).toBe(true);
        const exp = Number((await bc.runGetMethod(regAddr, 'expiryOf', [{ type: 'int', value: regNameHash(name) }])).stackReader.readBigNumber());
        expect(exp).toBe(NOW + 3 * YEAR);
    });

    it('P14. AdminMint can issue a PERMANENT name (numYears = 0) and can mint a single', async () => {
        const res = await admin.send({ to: regAddr, value: toNano('0.5'), body: adminMintBody({
            nameHash: regNameHash(SINGLE), emojiCount: 1, numYears: 0, owner: alice.address,
            name: SINGLE, content: uriSuffixCell(SINGLE), signature: sig(SINGLE, 1, admin.address, ATT_PURPOSE.adminMint) }) });
        expect(exitTo(res, regAddr)).toBe(0);
        const exp = Number((await bc.runGetMethod(regAddr, 'expiryOf', [{ type: 'int', value: regNameHash(SINGLE) }])).stackReader.readBigNumber());
        expect(exp).toBe(0xFFFFFFFF);   // permanent
    });

    it('P15. AdminMint is admin-only, requires attestation, and cannot clobber active/reserved/in-auction', async () => {
        const name = '🎁🎁';
        // non-admin
        expect(exitTo(await alice.send({ to: regAddr, value: toNano('0.5'), body: adminMintBody({
            nameHash: regNameHash(name), emojiCount: 2, numYears: 1, owner: alice.address,
            name, content: uriSuffixCell(name), signature: sig(name, 2, admin.address, ATT_PURPOSE.adminMint) }) }), regAddr)).toBe(401);
        // bad attestation (content doesn't match what was signed)
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.5'), body: adminMintBody({
            nameHash: regNameHash(name), emojiCount: 2, numYears: 1, owner: alice.address,
            name, content: uriSuffixCell('EVIL'), signature: sig(name, 2, admin.address, ATT_PURPOSE.adminMint) }) }), regAddr)).toBe(402);
        // cannot clobber an ACTIVE name
        await admin.send({ to: regAddr, value: toNano('0.5'), body: adminMintBody({
            nameHash: regNameHash(name), emojiCount: 2, numYears: 1, owner: alice.address,
            name, content: uriSuffixCell(name), signature: sig(name, 2, admin.address, ATT_PURPOSE.adminMint) }) });
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.5'), body: adminMintBody({
            nameHash: regNameHash(name), emojiCount: 2, numYears: 1, owner: bob.address,
            name, content: uriSuffixCell(name), signature: sig(name, 2, admin.address, ATT_PURPOSE.adminMint) }) }), regAddr)).toBe(434); // ERR_NAME_UNAVAILABLE
        // cannot clobber a live auction
        await startAuction(SINGLE, toNano('300'));
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.5'), body: adminMintBody({
            nameHash: regNameHash(SINGLE), emojiCount: 1, numYears: 1, owner: bob.address,
            name: SINGLE, content: uriSuffixCell(SINGLE), signature: sig(SINGLE, 1, admin.address, ATT_PURPOSE.adminMint) }) }), regAddr)).toBe(428);
    });

    it('P16. registrar balance never shrinks across a full auction cycle', async () => {
        const before = (await bc.getContract(regAddr)).balance;
        await startAuction(SINGLE, toNano('300'));
        await alice.send({ to: regAddr, value: toNano('300'), body: placeBidBody(regNameHash(SINGLE)) });
        await bob.send({ to: regAddr, value: toNano('390'), body: placeBidBody(regNameHash(SINGLE)) });
        bc.now = NOW + H24 + 1;
        await carol.send({ to: regAddr, value: toNano('0.1'), body: settleAuctionBody(regNameHash(SINGLE)) });
        const after = (await bc.getContract(regAddr)).balance;
        expect(after >= before).toBe(true);
    });

    // ================= namespace length cap (lockable scarcity) ===============
    
    
    
    
    
    
    it('N7. launch pricing: six tiers, buy and renewal', async () => {
        const p = async (c: number) => Number((await bc.runGetMethod(regAddr, 'priceRegister',
            [{ type: 'int', value: BigInt(c) }, { type: 'int', value: 1n }])).stackReader.readBigNumber());
        expect(await p(2)).toBe(20_000_000_000);   // Legendary
        expect(await p(3)).toBe(15_000_000_000);   // Epic
        expect(await p(4)).toBe( 5_000_000_000);   // Rare
        expect(await p(5)).toBe( 3_000_000_000);   // Uncommon — now its own tier
        expect(await p(6)).toBe( 1_500_000_000);   // Common
        expect(await p(7)).toBe( 1_500_000_000);   // Common
        // renewals are immutable constants; no setter compiles
        const r = async (c: number) => Number((await bc.runGetMethod(regAddr, 'priceRenew',
            [{ type: 'int', value: BigInt(c) }, { type: 'int', value: 1n }])).stackReader.readBigNumber());
        expect(await r(1)).toBe(50_000_000_000);   // Mythic (auction-only)
        expect(await r(2)).toBe(10_000_000_000);
        expect(await r(3)).toBe( 7_500_000_000);
        expect(await r(4)).toBe( 3_000_000_000);
        expect(await r(5)).toBe( 1_500_000_000);
        expect(await r(6)).toBe(   750_000_000);
        expect(await r(7)).toBe(   750_000_000);
        // every tier renews for less than it cost to buy
        for (const c of [2, 3, 4, 5, 6, 7]) expect(await r(c)).toBeLessThan(await p(c));
    });


    // ================= normalization policy commitment (§5.1) =================
    it('N8. the normalization policy hash is publishable and readable on-chain', async () => {
        const hash = 0x1234567890abcdefn;
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'), body: setNormalizationPolicyBody(hash) }), regAddr)).toBe(0);
        const r = await bc.runGetMethod(regAddr, 'normalizationPolicy', []);
        expect(r.stackReader.readBigNumber()).toBe(hash);
        expect(r.stackReader.readBoolean()).toBe(false);
    });

    it('N9. LOCK is one-way — the policy can never change again (§5.1 frozen)', async () => {
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setNormalizationPolicyBody(0xAAAAn) });
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'), body: lockNormalizationPolicyBody() }), regAddr)).toBe(0);
        const r = await bc.runGetMethod(regAddr, 'normalizationPolicy', []);
        r.stackReader.readBigNumber();
        expect(r.stackReader.readBoolean()).toBe(true);
        // every later change rejected, forever
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'), body: setNormalizationPolicyBody(0xBBBBn) }), regAddr)).toBe(438);
        const r2 = await bc.runGetMethod(regAddr, 'normalizationPolicy', []);
        expect(r2.stackReader.readBigNumber()).toBe(0xAAAAn);   // unchanged
    });

    it('N10. only admin can publish or lock the policy', async () => {
        expect(exitTo(await alice.send({ to: regAddr, value: toNano('0.1'), body: setNormalizationPolicyBody(1n) }), regAddr)).toBe(401);
        expect(exitTo(await alice.send({ to: regAddr, value: toNano('0.1'), body: lockNormalizationPolicyBody() }), regAddr)).toBe(401);
    });


    // ================= permanent upgrade (singles only) =======================
    const PERM = 1_000_000_000_000n;   // 1,000 GRAM

    /** win an auction and end up owning `name` */
    async function winSingle(name: string, who = alice) {
        await startAuction(name, toNano('300'));
        await who.send({ to: regAddr, value: toNano('300'), body: placeBidBody(regNameHash(name)) });
        bc.now = (bc.now as number) + H24 + 1;
        await carol.send({ to: regAddr, value: toNano('0.1'), body: settleAuctionBody(regNameHash(name)) });
        return regNameHash(name);
    }
    const perm = async (h: bigint) =>
        (await bc.runGetMethod(regAddr, 'isPermanent', [{ type: 'int', value: h }])).stackReader.readBoolean();

    it('M1. default permanent price is 1,000 GRAM', async () => {
        expect((await bc.runGetMethod(regAddr, 'permanentPrice', [])).stackReader.readBigNumber()).toBe(PERM);
    });

    it('M2. an auction winner can make their single PERMANENT', async () => {
        const h = await winSingle('🦄');
        expect(await perm(h)).toBe(false);
        const res = await alice.send({ to: regAddr, value: PERM + toNano('1'), body: makePermanentBody(h) });
        expect(exitTo(res, regAddr)).toBe(0);
        expect(await perm(h)).toBe(true);
        // and it reports as never available / never in grace
        expect((await bc.runGetMethod(regAddr, 'isAvailable', [{ type: 'int', value: h }])).stackReader.readBoolean()).toBe(false);
        expect((await bc.runGetMethod(regAddr, 'inGracePeriod', [{ type: 'int', value: h }])).stackReader.readBoolean()).toBe(false);
    });

    it('M3. a permanent name NEVER lapses — not after term, not after grace, not in 50 years', async () => {
        const h = await winSingle('🌟');
        await alice.send({ to: regAddr, value: PERM + toNano('1'), body: makePermanentBody(h) });
        bc.now = (bc.now as number) + 50 * 365 * 86400;
        expect(await perm(h)).toBe(true);
        expect((await bc.runGetMethod(regAddr, 'isAvailable', [{ type: 'int', value: h }])).stackReader.readBoolean()).toBe(false);
        // and nobody can take it
        const salt = 900n;
        await bob.send({ to: regAddr, value: toNano('0.1'), body: commitBody(commitmentHash(h, salt, bob.address)) });
        bc.now = (bc.now as number) + 61;
        const steal = await bob.send({ to: regAddr, value: toNano('90'),
            body: revealBody({ nameHash: h, salt, emojiCount: 1, numYears: 1, newOwner: bob.address,
                name: '🌟', content: uriSuffixCell('🌟'), signature: sig('🌟', 1, bob.address) }) });
        expect(exitTo(steal, regAddr)).not.toBe(0);
        expect((await bc.runGetMethod(regAddr, 'ownerOf', [{ type: 'int', value: h }])).stackReader.readAddress().equals(alice.address)).toBe(true);
    });

    it('M4. RENEWAL is rejected on a permanent name (nothing to renew)', async () => {
        const h = await winSingle('🍀');
        await alice.send({ to: regAddr, value: PERM + toNano('1'), body: makePermanentBody(h) });
        const r = await alice.send({ to: regAddr, value: toNano('12'), body: renewV2Body({ nameHash: h, numYears: 1 }) });
        expect(exitTo(r, regAddr)).toBe(442);   // ERR_ALREADY_PERMANENT
    });

    it('M5. SINGLES ONLY — a 2-emoji name cannot be made permanent', async () => {
        const name = '🌈✨'; const h = regNameHash(name); const salt = 901n;
        await alice.send({ to: regAddr, value: toNano('0.1'), body: commitBody(commitmentHash(h, salt, alice.address)) });
        bc.now = (bc.now as number) + 61;
        await alice.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: alice.address,
                name, content: uriSuffixCell(name), signature: sig(name, 2, alice.address) }) });
        const r = await alice.send({ to: regAddr, value: PERM + toNano('1'), body: makePermanentBody(h) });
        expect(exitTo(r, regAddr)).toBe(443);   // ERR_PERMANENT_SINGLES_ONLY
        expect(await perm(h)).toBe(false);
    });

    it('M6. only the OWNER can upgrade, and only ONCE', async () => {
        const h = await winSingle('🔮');
        // a stranger cannot buy permanence on someone else's name
        expect(exitTo(await bob.send({ to: regAddr, value: PERM + toNano('1'), body: makePermanentBody(h) }), regAddr)).toBe(409);
        expect(await perm(h)).toBe(false);
        // owner can
        expect(exitTo(await alice.send({ to: regAddr, value: PERM + toNano('1'), body: makePermanentBody(h) }), regAddr)).toBe(0);
        // but not twice — no double charge
        expect(exitTo(await alice.send({ to: regAddr, value: PERM + toNano('1'), body: makePermanentBody(h) }), regAddr)).toBe(442);
    });

    it('M7. underpayment is rejected and the name stays non-permanent', async () => {
        const h = await winSingle('💠');
        const r = await alice.send({ to: regAddr, value: PERM - toNano('1'), body: makePermanentBody(h) });
        expect(exitTo(r, regAddr)).toBe(406);
        expect(await perm(h)).toBe(false);
    });

    it('M8. PARTNER shares the permanent fee; there is no referral on an upgrade', async () => {
        const partner = await bc.treasury('permPartner');
        await admin.send({ to: regAddr, value: toNano('0.1'), body: setPartnerBody(partner.address, 1000) });
        const h = await winSingle('🎇');
        const res = await alice.send({ to: regAddr, value: PERM + toNano('1'), body: makePermanentBody(h) });
        expect(exitTo(res, regAddr)).toBe(0);
        expect(totalValueTo(res, partner.address)).toBe(PERM / 10n);   // 10% of 1,000 = 100 GRAM
    });

    it('M9. permanence CONVEYS with the NFT (a buyer inherits it)', async () => {
        const h = await winSingle('🎆');
        await alice.send({ to: regAddr, value: PERM + toNano('1'), body: makePermanentBody(h) });
        // The registrar only accepts OwnerSynced from the wired collection, so we
        // cannot forge one here. What we CAN assert is the invariant that matters:
        // the flag is stored on the record and every write path preserves it.
        expect(await perm(h)).toBe(true);
        // a renewal attempt (the other path that rewrites the record) must not clear it
        await alice.send({ to: regAddr, value: toNano('12'), body: renewV2Body({ nameHash: h, numYears: 1 }) });
        expect(await perm(h)).toBe(true);
    });

    it('M10. the permanent price is adjustable within ±4x of launch [250, 4000] GRAM', async () => {
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'), body: setPermanentPriceBody(240_000_000_000n) }), regAddr)).toBe(444);
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'), body: setPermanentPriceBody(4100_000_000_000n) }), regAddr)).toBe(444);
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'), body: setPermanentPriceBody(2000_000_000_000n) }), regAddr)).toBe(0);
        expect((await bc.runGetMethod(regAddr, 'permanentPrice', [])).stackReader.readBigNumber()).toBe(2000_000_000_000n);
        // non-admin cannot
        expect(exitTo(await alice.send({ to: regAddr, value: toNano('0.1'), body: setPermanentPriceBody(500_000_000_000n) }), regAddr)).toBe(401);
    });

    it('M11. registrar balance grows on a permanent sale', async () => {
        const h = await winSingle('🧿');
        const before = (await bc.getContract(regAddr)).balance;
        await alice.send({ to: regAddr, value: PERM + toNano('1'), body: makePermanentBody(h) });
        expect((await bc.getContract(regAddr)).balance >= before).toBe(true);
    });


    // ================= fixed namespace cap (7, immutable) =====================
    it('N1. the cap is 7 and there is no setter — a fixed, unchangeable namespace', async () => {
        expect(Number((await bc.runGetMethod(regAddr, 'maxEmojiCount', [])).stackReader.readBigNumber())).toBe(7);
    });

    it('N2. a 7-emoji name registers; an 8-emoji name is rejected', async () => {
        const seven = '1️⃣2️⃣3️⃣4️⃣5️⃣6️⃣7️⃣';
        const h7 = regNameHash(seven); const s7 = 70n;
        await alice.send({ to: regAddr, value: toNano('0.1'), body: commitBody(commitmentHash(h7, s7, alice.address)) });
        bc.now = (bc.now as number) + 61;
        expect(exitTo(await alice.send({ to: regAddr, value: toNano('10'),
            body: revealBody({ nameHash: h7, salt: s7, emojiCount: 7, numYears: 1, newOwner: alice.address,
                name: seven, content: uriSuffixCell(seven), signature: sig(seven, 7, alice.address) }) }), regAddr)).toBe(0);

        const eight = '1️⃣2️⃣3️⃣4️⃣5️⃣6️⃣7️⃣8️⃣';
        const h8 = regNameHash(eight); const s8 = 80n;
        await alice.send({ to: regAddr, value: toNano('0.1'), body: commitBody(commitmentHash(h8, s8, alice.address)) });
        bc.now = (bc.now as number) + 61;
        expect(exitTo(await alice.send({ to: regAddr, value: toNano('10'),
            body: revealBody({ nameHash: h8, salt: s8, emojiCount: 8, numYears: 1, newOwner: alice.address,
                name: eight, content: uriSuffixCell(eight), signature: sig(eight, 8, alice.address) }) }), regAddr)).toBe(435);
    });

    it('N3. 5 is its own tier; 6 and 7 share Common', async () => {
        const p = async (c: number) => Number((await bc.runGetMethod(regAddr, 'priceRegister',
            [{ type: 'int', value: BigInt(c) }, { type: 'int', value: 1n }])).stackReader.readBigNumber());
        expect(await p(5)).toBe(3_000_000_000);          // Uncommon
        expect(await p(6)).toBe(1_500_000_000);          // Common
        expect(await p(7)).toBe(await p(6));             // 6 and 7 share the tier
        const r = async (c: number) => Number((await bc.runGetMethod(regAddr, 'priceRenew',
            [{ type: 'int', value: BigInt(c) }, { type: 'int', value: 1n }])).stackReader.readBigNumber());
        expect(await r(5)).toBe(1_500_000_000);
        expect(await r(6)).toBe(750_000_000);
        expect(await r(7)).toBe(await r(6));
    });

    it('N4. the cap binds ADMIN too — AdminMint and auctions cannot exceed 7', async () => {
        const eight = '1️⃣2️⃣3️⃣4️⃣5️⃣6️⃣7️⃣8️⃣';
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.5'), body: adminMintBody({
            nameHash: regNameHash(eight), emojiCount: 8, numYears: 1, owner: alice.address,
            name: eight, content: uriSuffixCell(eight), signature: sig(eight, 8, admin.address, ATT_PURPOSE.adminMint) }) }), regAddr)).toBe(435);
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.3'), body: startAuctionBody({
            nameHash: regNameHash(eight), emojiCount: 8, numYears: 1, startBid: toNano('300'),
            duration: H24, name: eight, content: uriSuffixCell(eight), signature: sig(eight, 8, admin.address, ATT_PURPOSE.startAuction) }) }), regAddr)).toBe(435);
    });


    // ================= one-way price lock =====================================
    it('L1. prices are unlocked at launch and adjustable within bounds', async () => {
        expect((await bc.runGetMethod(regAddr, 'pricesLocked', [])).stackReader.readBoolean()).toBe(false);
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'),
            body: setFirstYearPriceBody(2, 20_000_000_000n) }), regAddr)).toBe(0);
        expect(Number((await bc.runGetMethod(regAddr, 'priceRegister',
            [{ type: 'int', value: 2n }, { type: 'int', value: 1n }])).stackReader.readBigNumber())).toBe(20_000_000_000);
    });

    it('L2. LOCK is one-way — no tier price can change again, ever', async () => {
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'), body: lockPricesBody() }), regAddr)).toBe(0);
        expect((await bc.runGetMethod(regAddr, 'pricesLocked', [])).stackReader.readBoolean()).toBe(true);
        // every tier, up AND down, rejected
        for (const [tier, price] of [[2, 30_000_000_000n], [2, 5_000_000_000n],
                                     [3, 20_000_000_000n], [4, 2_000_000_000n], [5, 1_000_000_000n]] as [number, bigint][]) {
            expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'),
                body: setFirstYearPriceBody(tier, price) }), regAddr)).toBe(447);
        }
        // launch price intact
        expect(Number((await bc.runGetMethod(regAddr, 'priceRegister',
            [{ type: 'int', value: 2n }, { type: 'int', value: 1n }])).stackReader.readBigNumber())).toBe(20_000_000_000);
    });

    it('L3. the lock also freezes the PERMANENT price', async () => {
        await admin.send({ to: regAddr, value: toNano('0.1'), body: lockPricesBody() });
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'),
            body: setPermanentPriceBody(2000_000_000_000n) }), regAddr)).toBe(447);
        expect((await bc.runGetMethod(regAddr, 'permanentPrice', [])).stackReader.readBigNumber()).toBe(1000_000_000_000n);
    });

    it('L4. the lock does NOT freeze referral or partner rates (deals stay possible)', async () => {
        await admin.send({ to: regAddr, value: toNano('0.1'), body: lockPricesBody() });
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'),
            body: setReferralBpsBody(1500) }), regAddr)).toBe(0);
        const p = await bc.treasury('postLockPartner');
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'),
            body: setPartnerBody(p.address, 1000) }), regAddr)).toBe(0);
    });

    it('L5. only admin can lock, and locking twice is harmless', async () => {
        expect(exitTo(await alice.send({ to: regAddr, value: toNano('0.1'), body: lockPricesBody() }), regAddr)).toBe(401);
        expect((await bc.runGetMethod(regAddr, 'pricesLocked', [])).stackReader.readBoolean()).toBe(false);
        await admin.send({ to: regAddr, value: toNano('0.1'), body: lockPricesBody() });
        expect(exitTo(await admin.send({ to: regAddr, value: toNano('0.1'), body: lockPricesBody() }), regAddr)).toBe(0);
        expect((await bc.runGetMethod(regAddr, 'pricesLocked', [])).stackReader.readBoolean()).toBe(true);
    });

    it('L6. registration still works normally after the lock', async () => {
        await admin.send({ to: regAddr, value: toNano('0.1'), body: lockPricesBody() });
        const name = '🔒🔒'; const h = regNameHash(name); const salt = 950n;
        await alice.send({ to: regAddr, value: toNano('0.1'), body: commitBody(commitmentHash(h, salt, alice.address)) });
        bc.now = (bc.now as number) + 61;
        expect(exitTo(await alice.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: alice.address,
                name, content: uriSuffixCell(name), signature: sig(name, 2, alice.address) }) }), regAddr)).toBe(0);
    });

});
