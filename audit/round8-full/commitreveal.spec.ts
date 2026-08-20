import { announceMinterBody } from '../../wrappers/EmojiNft';
// commitreveal.spec.ts — LENS: COMMIT-REVEAL AND NAME ACQUISITION
// ============================================================================
// The path by which a name becomes someone's, attacked from the buyer's side.
//
// PART 1 and PART 2 are the two findings. PART 3 is the negative evidence: the
// attacks that were run against the commitment, the timing window, the
// attestation and the arithmetic, and did NOT break.
//
// Everything here runs against build/*.boc.b64 via tests/_fixture.ts. Nothing
// in this file edits an existing test or a contract.
// ============================================================================

import { describe, it, expect } from 'vitest';
import { Address, beginCell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, GRACE, exitOf, totalReceived, Stack } from '../_fixture';
import {
    regNameHash, uriSuffixCell, nameCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody, setCommitTimingBody,
    setPartnerBody, setReferrerRateBody, sweepCommitmentBody, placeBidBody,
    startAuctionBody, MIN_AUCTION_START_BID,
} from '../../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName } from '../../wrappers/normalization';

let s: Stack;

const iarg = (v: number | bigint) => ({ type: 'int', value: BigInt(v) } as any);
const num = async (a: Address, m: string, args: any[] = []) =>
    (await s.bc.runGetMethod(a, m, args)).stackReader.readBigNumber();
const regBal = async () => (await s.bc.getContract(s.registrar)).balance;

async function stack(o: { resolvers?: number; fund?: string } = {}) {
    s = await deployStack({ fund: o.fund ?? '400' });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    const n = o.resolvers ?? 1;
    if (n >= 1) await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    for (let i = 1; i < n; i++) {
        await s.admin.send({
            to: s.registrar, value: GRAM('0.2'),
            body: addResolverBody(new Address(0, Buffer.alloc(32, 100 + i))),
        });
    }
}

// R24-1: the attestation binds the PAYER — the wallet that sends the reveal.
function att(name: string, count: number, validUntil = 4102444800, sender?: Address) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    return { h, content, sig: signAttestationV2(h, count, content, s.signer.secretKey, validUntil,
                                                s.registrar, sender ?? s.admin.address) };
}

const commit = (who: SandboxContract<TreasuryContract>, h: bigint, salt: bigint, value = '0.1') =>
    who.send({ to: s.registrar, value: GRAM(value), body: commitBody(commitmentHash(h, salt, who.address)) });

function reveal(who: SandboxContract<TreasuryContract>, p: {
    h: bigint; salt: bigint; name: string; content: any; sig: Buffer; count?: number;
    years?: number; owner?: Address; referrer?: Address | null; value?: bigint; bounce?: boolean;
    sigValidUntil?: number;
}) {
    return who.send({
        to: s.registrar, value: p.value ?? GRAM('60'), bounce: p.bounce,
        body: revealBody({
            nameHash: p.h, salt: p.salt, emojiCount: p.count ?? 2, numYears: p.years ?? 1,
            newOwner: p.owner ?? who.address, referrer: p.referrer ?? null,
            name: p.name, content: p.content, signature: p.sig, sigValidUntil: p.sigValidUntil,
        }),
    });
}

// distinct canonical names, one per index, so no case collides with another
const POOL = ['\u{1F680}', '\u{1F319}', '\u{1F30A}', '\u{1F40B}', '\u{1F984}', '\u{1F409}',
    '\u{1F31F}', '\u{1F947}', '\u{1F9E9}', '\u{1F9F2}', '\u{1F4DA}', '\u{1F4D6}',
    '\u{1F3AF}', '\u{1F3B2}', '\u{1F6F8}', '\u{1F30C}', '\u{1F525}', '\u{1F40D}',
    '\u{1F9ED}', '\u{1F5FA}\u{FE0F}', '\u{2764}\u{FE0F}', '\u{2B50}'];
function mkName(units: number, id: number): { name: string; count: number } {
    let out = '';
    for (let i = 0; i < units; i++) out += POOL[(id * 5 + i * 9 + (i === 0 ? 0 : id % 3)) % POOL.length];
    const n = normalizeEmojiName(out) as any;
    expect(n.ok, `pool built an invalid name for id=${id}`).toBe(true);
    return { name: n.canonical, count: n.emojiCount };
}

// ============================================================================
// PART 1 — FINDING 1
// Every user-recoverable failure on the acquisition paths `throw`s. A throw
// returns the attached value ONLY if the caller marked the message bounceable.
// The caller chooses that flag, nothing in this repo requires it, and the
// project's own docs/FRONTEND_TOUCHPOINTS.md §10 lists 405/406/413/414/415/425/
// 432 as ROUTINE outcomes with user-facing copy ("Please wait a few more
// seconds", "Already registered", "Bid at least {minNextBid}").
//
// Reveal carries the whole purchase price (up to 110 GRAM) and PlaceBid carries
// the whole bid (floor 300 GRAM). All 676 existing tests send bounceable —
// @ton/sandbox defaults `bounce: true` — so this direction was never exercised.
// ============================================================================

describe('F1 · a failed acquisition confiscates the entire payment when the message is non-bounceable', () => {
    it('414 COMMIT_TOO_NEW — an impatient buyer loses the full 60 GRAM purchase price', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const T = s.bc.now!;
        const { name, count } = mkName(2, 1);
        const { h, content, sig } = att(name, count);
        await commit(alice, h, 1n);
        s.bc.now = T + 30;                          // inside commitMinDelay (60s)

        // control: bounceable. The throw returns the value, the buyer pays fees only.
        const bBefore = await regBal(), aBefore = await alice.getBalance();
        const ok = await reveal(alice, { h, salt: 1n, name, content, sig, count, bounce: true });
        expect(exitOf(ok, s.registrar)).toBe(414);
        expect((await regBal()) - bBefore).toBeLessThan(GRAM('0.01'));
        expect(aBefore - (await alice.getBalance())).toBeLessThan(GRAM('0.01'));

        // same message, non-bounceable. Same exit code. 60 GRAM gone.
        const b2 = await regBal(), a2 = await alice.getBalance();
        const bad = await reveal(alice, { h, salt: 1n, name, content, sig, count, bounce: false });
        expect(exitOf(bad, s.registrar)).toBe(414);
        const kept = (await regBal()) - b2;
        const lost = a2 - (await alice.getBalance());
        expect(kept).toBeGreaterThan(GRAM('59.9'));
        expect(lost).toBeGreaterThan(GRAM('59.9'));
        // and no name was issued for it
        expect((await s.bc.runGetMethod(s.registrar, 'isRegistered', [iarg(h)])).stackReader.readBoolean()).toBe(false);
    });

    it('415 COMMIT_EXPIRED — same loss on the documented "start over" path', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const T = s.bc.now!;
        const { name, count } = mkName(2, 2);
        const { h, content, sig } = att(name, count);
        await commit(alice, h, 2n);
        s.bc.now = T + 86401;                        // one second past commitMaxAge
        const before = await regBal();
        const r = await reveal(alice, { h, salt: 2n, name, content, sig, count, bounce: false });
        expect(exitOf(r, s.registrar)).toBe(415);
        expect((await regBal()) - before).toBeGreaterThan(GRAM('59.9'));
    });

    it('405 NAME_TAKEN — the loser of an ordinary two-buyer race loses their purchase price', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const T = s.bc.now!;
        const { name, count } = mkName(2, 3);
        const { h, content, sig } = att(name, count);
        // both commit honestly, for the same name, with their own salts
        await commit(alice, h, 10n);
        await commit(bob, h, 11n);
        s.bc.now = T + 120;
        expect(exitOf(await reveal(alice, { h, salt: 10n, name, content, sig, count }), s.registrar)).toBe(0);

        const before = await regBal();
        const r = await reveal(bob, { h, salt: 11n, name, content, sig, count, bounce: false });
        expect(exitOf(r, s.registrar)).toBe(405);
        expect((await regBal()) - before).toBeGreaterThan(GRAM('59.9'));
        // Bob has no name and no money. His commitment is still there, which is
        // the only thing the contract does give back.
        expect(Number(await num(s.registrar, 'commitmentAt', [iarg(commitmentHash(h, 11n, bob.address))]))).toBeGreaterThan(0);
    });

    it('the confiscated value is booked as nothing and withdrawn as everything', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const T = s.bc.now!;
        const { name, count } = mkName(2, 4);
        const { h, content, sig } = att(name, count);
        await commit(alice, h, 4n);
        s.bc.now = T + 30;
        const tracBefore = await num(s.registrar, 'traction');
        const freeBefore = await num(s.registrar, 'freeBalance');
        expect(exitOf(await reveal(alice, { h, salt: 4n, name, content, sig, count, bounce: false }), s.registrar)).toBe(414);
        // traction() — the number BUSINESS_CROSSREF.md presents as revenue — is
        // untouched, so the money is invisible in the books ...
        expect(await num(s.registrar, 'traction')).toBe(tracBefore);
        // ... while freeBalance() — the number ops reads before WithdrawFees —
        // grew by the whole confiscated payment. It is indistinguishable from
        // fee income at the point of withdrawal.
        expect((await num(s.registrar, 'freeBalance')) - freeBefore).toBeGreaterThan(GRAM('59.9'));
    });

    it('432 BID_TOO_LOW — a 299 GRAM bid on a 300 GRAM lot is kept, not escrowed, not refunded', async () => {
        await stack();
        const bidder = await s.bc.treasury('bidder');
        const single = '\u{1F451}';
        const a = att(single, 1);
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('1'),
            body: startAuctionBody({
                nameHash: a.h, emojiCount: 1, numYears: 1, startBid: MIN_AUCTION_START_BID,
                duration: 86400, name: single, content: a.content, signature: a.sig,
            }),
        }), s.registrar)).toBe(0);

        const before = await regBal();
        const freeBefore = await num(s.registrar, 'freeBalance');
        const r = await bidder.send({ to: s.registrar, value: GRAM('299'), bounce: false, body: placeBidBody(a.h) });
        expect(exitOf(r, s.registrar)).toBe(432);
        expect((await regBal()) - before).toBeGreaterThan(GRAM('298.9'));
        // not held as escrow — totalEscrowedBids still 0, so WithdrawFees can reach it
        expect(await num(s.registrar, 'totalEscrowedBids')).toBe(0n);
        expect((await num(s.registrar, 'freeBalance')) - freeBefore).toBeGreaterThan(GRAM('298.9'));
        // the lot is untouched: the bidder is not even the high bidder
        const auc = await s.bc.runGetMethod(s.registrar, 'auctionOf', [iarg(a.h)]);
        expect(auc.stackReader.readAddressOpt()).toBeNull();
    });
});

// ============================================================================
// PART 2 — FINDING 2
// `else => { return; }` at the bottom of onInternalMessage treats ANY
// unrecognised opcode as a top-up: exit 0, value absorbed, no state written.
// Because the transaction SUCCEEDS, marking the message bounceable does not
// help — this is the one loss path a correct caller cannot defend against.
//
// The contract's own header records two operations that used to exist and were
// removed ("Direct one-step registration is REMOVED", "legacy direct transfer
// removed"), and 0x00000001 / 0x00000003 are precisely the two gaps in an
// otherwise contiguous low-opcode range (0x02 renew, 0x04..0x07, 0x0a..0x0f).
// A client still speaking the old protocol pays the full price into a sink.
// ============================================================================

describe('F2 · an unrecognised opcode absorbs the payment at exit 0, bounceable or not', () => {
    it('the two REMOVED operations, at a full registration price, vanish with exit 0', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        for (const [op, label] of [[0x00000001, 'removed one-step register'], [0x00000003, 'removed direct transfer']] as const) {
            const before = await regBal();
            const trac = await num(s.registrar, 'traction');
            const r = await alice.send({
                to: s.registrar, value: GRAM('60'), bounce: true,   // bounceable does NOT save it
                body: beginCell().storeUint(op, 32).storeUint(0n, 64)
                    .storeUint(regNameHash('\u{1F680}\u{1F319}'), 256).storeUint(1, 16).endCell(),
            });
            expect(exitOf(r, s.registrar), label).toBe(0);          // success — nothing to bounce
            expect((await regBal()) - before, label).toBeGreaterThan(GRAM('59.9'));
            expect(await num(s.registrar, 'traction'), label).toBe(trac);
            expect(await num(s.registrar, 'totalNames'), label).toBe(0n);
        }
    });

    it('a body shorter than an opcode is absorbed the same way', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const before = await regBal();
        const r = await alice.send({
            to: s.registrar, value: GRAM('60'), bounce: true,
            body: beginCell().storeUint(7, 16).endCell(),   // 16 bits < 32
        });
        expect(exitOf(r, s.registrar)).toBe(0);
        expect((await regBal()) - before).toBeGreaterThan(GRAM('59.9'));
    });
});

// ============================================================================
// PART 3 — WHAT DID NOT BREAK
// ============================================================================

describe('ruled out · the commitment binding', () => {
    it('a mempool watcher cannot reuse, replay or re-time a live commitment', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const mallory = await s.bc.treasury('mallory');
        const T = s.bc.now!;
        const { name, count } = mkName(2, 5);
        const { h, content, sig } = att(name, count);
        const cmt = commitmentHash(h, 20n, alice.address);
        await commit(alice, h, 20n);

        // copying the commitment VALUE off chain cannot reset its clock
        expect(exitOf(await mallory.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(cmt) }), s.registrar)).toBe(417);
        expect(Number(await num(s.registrar, 'commitmentAt', [iarg(cmt)]))).toBe(T);

        s.bc.now = T + 120;
        // copying the whole reveal verbatim: the commitment is recomputed from
        // the SENDER, so mallory has none — with either newOwner
        expect(exitOf(await reveal(mallory, { h, salt: 20n, name, content, sig, count }), s.registrar)).toBe(413);
        expect(exitOf(await reveal(mallory, { h, salt: 20n, name, content, sig, count, owner: alice.address }), s.registrar)).toBe(413);
        // mallory racing a fresh commit still has to serve the min delay
        await commit(mallory, h, 21n);
        expect(exitOf(await reveal(mallory, { h, salt: 21n, name, content, sig, count }), s.registrar)).toBe(414);
        // alice's own reveal is unaffected
        expect(exitOf(await reveal(alice, { h, salt: 20n, name, content, sig, count }), s.registrar)).toBe(0);
        // and is single-use
        expect(exitOf(await reveal(alice, { h, salt: 20n, name, content, sig, count }), s.registrar)).toBe(413);
    });

    it('one commit reveals exactly one name, and a salt is not portable between names', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const T = s.bc.now!;
        const A = mkName(2, 6), B = mkName(2, 7);
        expect(A.name).not.toBe(B.name);
        const a = att(A.name, A.count), b = att(B.name, B.count);
        await commit(alice, a.h, 30n);
        s.bc.now = T + 120;
        // same salt, different name -> different commitment -> no commitment
        expect(exitOf(await reveal(alice, { h: b.h, salt: 30n, name: B.name, content: b.content, sig: b.sig, count: B.count }), s.registrar)).toBe(413);
        expect(exitOf(await reveal(alice, { h: a.h, salt: 30n, name: A.name, content: a.content, sig: a.sig, count: A.count }), s.registrar)).toBe(0);
    });
});

describe('ruled out · the timing window, to the second', () => {
    it('minDelay and maxAge are closed at both ends and sweep is disjoint from reveal', async () => {
        for (const [dt, want] of [[59, 414], [60, 0], [86400, 0], [86401, 415]] as const) {
            await stack();
            const alice = await s.bc.treasury('alice');
            const T = s.bc.now!;
            const { name, count } = mkName(2, 8);
            const { h, content, sig } = att(name, count);
            await commit(alice, h, 40n);
            s.bc.now = T + dt;
            expect(exitOf(await reveal(alice, { h, salt: 40n, name, content, sig, count }), s.registrar), `dt=${dt}`).toBe(want);
        }
    });

    it('a permissionless sweep can never remove a commitment that is still usable', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const mallory = await s.bc.treasury('mallory');
        const T = s.bc.now!;
        const { name, count } = mkName(2, 9);
        const { h } = att(name, count);
        const cmt = commitmentHash(h, 50n, alice.address);
        await commit(alice, h, 50n);
        expect(exitOf(await mallory.send({ to: s.registrar, value: GRAM('0.05'), body: sweepCommitmentBody(cmt) }), s.registrar)).toBe(426);
        s.bc.now = T + 86400;                        // last usable second
        expect(exitOf(await mallory.send({ to: s.registrar, value: GRAM('0.05'), body: sweepCommitmentBody(cmt) }), s.registrar)).toBe(426);
        s.bc.now = T + 86401;
        expect(exitOf(await mallory.send({ to: s.registrar, value: GRAM('0.05'), body: sweepCommitmentBody(cmt) }), s.registrar)).toBe(0);
        expect(Number(await num(s.registrar, 'commitmentAt', [iarg(cmt)]))).toBe(0);
    });

    it('admin re-timing kills a live commitment but cannot take the name', async () => {
        // Bounded admin power, recorded rather than reported: the loss is the
        // 0.02 GRAM commit floor and one min-delay, and the name stays free.
        await stack();
        const alice = await s.bc.treasury('alice');
        const T = s.bc.now!;
        const { name, count } = mkName(2, 10);
        const { h, content, sig } = att(name, count);
        await commit(alice, h, 60n);
        s.bc.now = T + 7200;
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setCommitTimingBody(60, 3600) }), s.registrar)).toBe(0);
        expect(exitOf(await reveal(alice, { h, salt: 60n, name, content, sig, count }), s.registrar)).toBe(415);
        expect(exitOf(await commit(alice, h, 60n), s.registrar)).toBe(0);
        s.bc.now = T + 7261;
        expect(exitOf(await reveal(alice, { h, salt: 60n, name, content, sig, count }), s.registrar)).toBe(0);
        // and the degenerate window (minDelay == maxAge) is refused outright
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setCommitTimingBody(3600, 3600) }), s.registrar)).toBe(416);
    });
});

describe('ruled out · what the attestation does not cover', () => {
    it('numYears is uncovered but fully priced: 0, 6 and 65535 are all 404', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const T = s.bc.now!;
        for (const [i, y] of [0, 6, 65535].entries()) {
            const { name, count } = mkName(2, 20 + i);
            const { h, content, sig } = att(name, count);
            await commit(alice, h, BigInt(70 + i));
            s.bc.now = T + 120 * (i + 1);
            expect(exitOf(await reveal(alice, { h, salt: BigInt(70 + i), name, content, sig, count, years: y, value: GRAM('300') }), s.registrar), `y=${y}`).toBe(404);
        }
    });

    it('every legal term costs exactly priceRegister() and yields exactly that many years', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        for (let y = 1; y <= 5; y++) {
            const { name, count } = mkName(2, 30 + y);
            const { h, content, sig } = att(name, count);
            const price = await num(s.registrar, 'priceRegister', [iarg(2), iarg(y)]);
            const ops = GRAM('0.02') + 4n * GRAM('0.002') + GRAM('0.012') + GRAM('0.08');
            await commit(alice, h, BigInt(80 + y));
            s.bc.now! += 120;
            // one nanoton short is refused ...
            expect(exitOf(await reveal(alice, { h, salt: BigInt(80 + y), name, content, sig, count, years: y, value: price + ops - 1n }), s.registrar)).toBe(406);
            // ... and the exact figure buys exactly y years
            const t = s.bc.now!;
            expect(exitOf(await reveal(alice, { h, salt: BigInt(80 + y), name, content, sig, count, years: y, value: price + ops }), s.registrar)).toBe(0);
            expect(Number(await num(s.registrar, 'expiryOf', [iarg(h)]))).toBe(t + y * YEAR);
        }
    });

    it('a harvested attestation is a bearer token but not a privilege: full price, still', async () => {
        // O-8 already records that sigValidUntil is unbounded. What matters for
        // acquisition is whether reuse buys anything — it does not.
        await stack();
        const alice = await s.bc.treasury('alice');
        const mallory = await s.bc.treasury('mallory');
        const T = s.bc.now!;
        const { name, count } = mkName(2, 40);
        const { h, content, sig } = att(name, count);
        await commit(alice, h, 90n);
        s.bc.now = T + 120;
        expect(exitOf(await reveal(alice, { h, salt: 90n, name, content, sig, count }), s.registrar)).toBe(0);
        const price = await num(s.registrar, 'priceRegister', [iarg(2), iarg(1)]);
        const tracBefore = await num(s.registrar, 'traction');

        s.bc.now = T + YEAR + GRACE + 10;
        await commit(mallory, h, 91n);
        s.bc.now! += 120;
        expect(exitOf(await reveal(mallory, { h, salt: 91n, name, content, sig, count }), s.registrar)).toBe(0);
        // the project was paid in full for the re-issue; the signature bought a
        // canonicality proof, not a discount
        expect((await num(s.registrar, 'traction')) - tracBefore).toBe(price);
        expect(await num(s.registrar, 'totalNames')).toBe(1n);
    });

    it('newOwner is uncovered by design and the gift path is consistent end to end', async () => {
        await stack();
        const payer = await s.bc.treasury('payer');
        const recipient = await s.bc.treasury('recipient');
        const T = s.bc.now!;
        const { name, count } = mkName(3, 50);
        const { h, content, sig } = att(name, count);
        await commit(payer, h, 95n);
        s.bc.now = T + 120;
        expect(exitOf(await reveal(payer, { h, salt: 95n, name, content, sig, count, owner: recipient.address }), s.registrar)).toBe(0);
        expect((await s.bc.runGetMethod(s.registrar, 'ownerOf', [iarg(h)])).stackReader.readAddress().toString())
            .toBe(recipient.address.toString());
        expect((await s.bc.runGetMethod(s.resolver, 'name_owner', [iarg(h)])).stackReader.readAddressOpt()!.toString())
            .toBe(recipient.address.toString());
    });
});

describe('ruled out · solvency and four-way consistency of the acquisition path', () => {
    it('the exact minimum with 3 resolvers, 4 partners at the cap and a 33% KOL still nets the project', async () => {
        await stack({ resolvers: 3 });
        const alice = await s.bc.treasury('alice');
        const kol = await s.bc.treasury('kol');
        for (let i = 0; i < 4; i++) {
            const p = await s.bc.treasury(`p${i}`);
            expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(p.address, 750) }), s.registrar)).toBe(0);
        }
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setReferrerRateBody(kol.address, 3300) }), s.registrar)).toBe(0);

        const { name, count } = mkName(2, 60);
        const { h, content, sig } = att(name, count);
        const price = await num(s.registrar, 'priceRegister', [iarg(2), iarg(1)]);
        const ops = GRAM('0.02') + 4n * GRAM('0.002') + 3n * GRAM('0.012') + GRAM('0.08');
        await commit(alice, h, 100n);
        s.bc.now! += 120;
        const before = await regBal();
        const r = await reveal(alice, { h, salt: 100n, name, content, sig, count, referrer: kol.address, value: price + ops });
        expect(exitOf(r, s.registrar)).toBe(0);
        const booked = price - price * 3300n / 10000n - price * 3000n / 10000n;
        expect(await num(s.registrar, 'traction')).toBe(booked);
        expect(totalReceived(r, kol.address)).toBe(price * 3300n / 10000n);
        // the registrar came out at least whole on the sale after paying everyone
        expect((await regBal()) - before).toBeGreaterThanOrEqual(booked);
    });

    it('24 randomized acquisitions: registrar == NFT item == resolver == price', async () => {
        await stack();
        const buyers: SandboxContract<TreasuryContract>[] = [];
        for (let i = 0; i < 4; i++) buyers.push(await s.bc.treasury('b' + i));
        const problems: string[] = [];
        let seed = 1;
        for (let k = 0; k < 24; k++) {
            seed = (seed * 1103515245 + 12345) & 0x7fffffff;
            const units = 2 + (seed % 6);
            const years = 1 + ((seed >> 4) % 5);
            const payer = buyers[(seed >> 8) % 4];
            const owner = buyers[(seed >> 12) % 4];
            const { name, count } = mkName(units, 100 + k);
            if (count !== units) { problems.push(`k=${k} generator built ${count} units`); continue; }

            const price = await num(s.registrar, 'priceRegister', [iarg(units), iarg(years)]);
            const trac = await num(s.registrar, 'traction');
            const a = att(name, count);
            await commit(payer, a.h, BigInt(200 + k));
            s.bc.now! += 120;
            const t = s.bc.now!;
            const r = await reveal(payer, { h: a.h, salt: BigInt(200 + k), name, content: a.content, sig: a.sig, count, years, owner: owner.address, value: GRAM('300') });
            if (exitOf(r, s.registrar) !== 0) { problems.push(`k=${k} u=${units} y=${years} exit=${exitOf(r, s.registrar)}`); continue; }

            const regOwner = (await s.bc.runGetMethod(s.registrar, 'ownerOf', [iarg(a.h)])).stackReader.readAddress();
            const nd = await s.bc.runGetMethod(s.itemAddr(a.h), 'get_nft_data');
            nd.stackReader.readBoolean(); nd.stackReader.readBigNumber(); nd.stackReader.readAddress();
            const itemOwner = nd.stackReader.readAddressOpt();
            const itemExp = (await s.bc.runGetMethod(s.itemAddr(a.h), 'get_name_record')).stackReader.readNumber();
            const resOwner = (await s.bc.runGetMethod(s.resolver, 'name_owner', [iarg(a.h)])).stackReader.readAddressOpt();
            const regExp = Number(await num(s.registrar, 'expiryOf', [iarg(a.h)]));
            const regTier = Number(await num(s.registrar, 'emojiCountOf', [iarg(a.h)]));

            if (regOwner.toString() !== owner.address.toString()) problems.push(`k=${k} registrar owner`);
            if (itemOwner?.toString() !== owner.address.toString()) problems.push(`k=${k} item owner`);
            if (resOwner?.toString() !== owner.address.toString()) problems.push(`k=${k} resolver owner`);
            if (regExp !== t + years * YEAR) problems.push(`k=${k} expiry ${regExp}`);
            if (itemExp !== regExp) problems.push(`k=${k} item expiry ${itemExp} != ${regExp}`);
            if (regTier !== units) problems.push(`k=${k} tier ${regTier}`);
            if ((await num(s.registrar, 'traction')) - trac !== price) problems.push(`k=${k} traction`);
        }
        expect(problems).toEqual([]);
    });
});
