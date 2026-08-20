// C — the action-phase failure-injection matrix (brief item 7) and the +2
// inventory (brief item 2).
//
// For every value-moving registrar handler: force the action phase to fail and
// record what the CALLER can observe.  The question is only ever:
//   "is there any handler where a user's money disappears and every observable
//    says success?"
//
// Injection methods used, labelled per row:
//   [in-band]   nothing but messages a real wallet can send
//   [balance]   SmartContract.balance rewritten before the message (nothing else
//               touched — no forged sender, no code/data poking)
//   [config]    an admin op the contract accepts, with a value it does not check
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, toNano } from '@ton/core';
import {
    deployStack, sigUntil, regNameHash, uriSuffixCell, registerOps, attest, exitOrRefusal,
    rejectionReason,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, renewV2Body,
    makePermanentBody, withdrawFeesBody, setFeeDestinationBody, sweepCommitmentBody,
    startAuctionBody, placeBidBody, settleAuctionBody, setNormalizationPolicyBody,
    setPartnerBody, addResolverBody, setReferralBpsBody, pushTermBody, adoptItemBody,
    adminMintBody, DEFAULT_PRICES, DEFAULT_PERMANENT_PRICE, ATT_PURPOSE,
} from '../../../wrappers/EmojiRegistrarV4';
import { signAttestationV2 } from '../../../wrappers/EmojiRegistrarV4';
import { announceMinterBody } from '../../../wrappers/EmojiNft';
import { legacyFees, phases, received, bal, setBal, getInt, g, bounceBack } from './_sm';

// R23: R17-10 raised the registrar's rent reserve 0.05 -> 0.15 and this mirror
// never followed. Invisible for six rounds because R10-9's census did not list it.
const MIN_STORAGE = toNano('0.15');
const H24 = 86400;

let S: any;
let SNAP: any;
let BUYER: any;
const NAME = '\u{1F680}\u{1F319}';
const NH = regNameHash(NAME);
const N2 = '\u{1F419}\u{1F344}';
const H2 = regNameHash(N2);

const row = (label: string, ph: any, extra: string) =>
    console.log(`  ${label.padEnd(42)} exit=${String(ph.exit).padStart(3)} aborted=${String(ph.aborted).padEnd(5)}`
              + ` actOk=${String(ph.actionSuccess).padEnd(5)} actCode=${String(ph.actionCode).padStart(3)}`
              + ` total=${String(ph.totalActions).padStart(2)} skipped=${String(ph.skipped).padStart(2)} | ${extra}`);

async function register(s: any, buyer: any, name: string, salt: bigint, years = 1, emojiCount = 2) {
    const h = regNameHash(name);
    const ct = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: toNano('0.05'),
        body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now! += 120;
    const ops = await registerOps(s.bc, s.registrar, name);
    const price = emojiCount === 1 ? DEFAULT_PRICES.p1 : DEFAULT_PRICES.p2;
    const r = await buyer.send({ to: s.registrar,
        value: price + ops,
        body: revealBody({ nameHash: h, salt, emojiCount, numYears: years,
            newOwner: buyer.address, name, content: ct,
            signature: attest(h, emojiCount, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
    return r;
}

beforeAll(async () => {
    const s = await deployStack({ fund: '50' });
    legacyFees(s.bc);
    await s.admin.send({ to: s.registrar, value: toNano('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: toNano('0.2'), body: announceMinterBody() });
    BUYER = await s.bc.treasury('buyer', { balance: toNano('5000000') });
    expect(exitOrRefusal(await register(s, BUYER, N2, 99n), s.registrar), 'seed registration').toBe(0);
    S = s;
    SNAP = s.bc.snapshot();
}, 600000);

describe('C · action-phase failure-injection matrix', () => {

    it('C.1 Reveal — the un-ignorable action is queued FIRST, so a starved registrar reverts', async () => {
        console.log(`\n[C.1] Reveal (mint mode 1 first, then 3x sync mode 3, partner mode 3, referral mode 3, refundExcess mode 2)`);
        for (const inject of [null, toNano('1'), MIN_STORAGE, 1n, 0n]) {
            await S.bc.loadFrom(SNAP);
            if (inject !== null) await setBal(S.bc, S.registrar, inject);
            const before = BUYER.address;
            const balBefore = (await S.bc.getContract(before)).balance;
            const ct = uriSuffixCell(NAME);
            await BUYER.send({ to: S.registrar, value: toNano('0.05'),
                body: commitBody(commitmentHash(NH, 7n, BUYER.address)) });
            S.bc.now! += 120;
            const ops = await registerOps(S.bc, S.registrar, NAME);
            const overpay = toNano('3');
            const r = await BUYER.send({ to: S.registrar, value: DEFAULT_PRICES.p2 + ops + overpay,
                body: revealBody({ nameHash: NH, salt: 7n, emojiCount: 2, numYears: 1,
                    newOwner: BUYER.address, name: NAME, content: ct,
                    signature: attest(NH, 2, ct, S.signer.secretKey, sigUntil(S.bc), S.registrar, BUYER.address) }) });
            const ph = phases(r, S.registrar);
            const back = received(r, BUYER.address);
            const owned = await getInt(S.bc, S.registrar, 'isRegistered', [NH]);
            row(`[balance] registrar=${inject === null ? 'natural' : g(inject)}`, ph,
                `refund/back ${g(back)} of ${g(overpay)} overpay | registered=${owned === -1n ? 'YES' : 'no'}`);
        }
    });

    it('C.2 RenewName / MakePermanent — same ordering property', async () => {
        console.log(`\n[C.2] RenewName then MakePermanent, registrar balance starved`);
        for (const inject of [null, MIN_STORAGE, 0n]) {
            await S.bc.loadFrom(SNAP);
            if (inject !== null) await setBal(S.bc, S.registrar, inject);
            const cost = await getInt(S.bc, S.registrar, 'priceRenew', [2n, 1n]);
            const r = await BUYER.send({ to: S.registrar, value: cost + toNano('0.3') + toNano('2'),
                body: renewV2Body({ nameHash: H2, numYears: 1 }) });
            const ph = phases(r, S.registrar);
            row(`[balance] Renew registrar=${inject === null ? 'natural' : g(inject)}`, ph,
                `back ${g(received(r, BUYER.address))} | reason ${rejectionReason(r, BUYER.address)}`
                + ` | expiry ${await getInt(S.bc, S.registrar, 'expiryOf', [H2])}`);
        }
        // MakePermanent needs a single (emojiCount 1)
        await S.bc.loadFrom(SNAP);
        // singles are auction-only on the public path, so seed one with AdminMint
        const single = '\u{1F984}';
        const sh = regNameHash(single);
        const sct = uriSuffixCell(single);
        const am = await S.admin.send({ to: S.registrar, value: toNano('1'), body: adminMintBody({
            nameHash: sh, emojiCount: 1, numYears: 1, owner: BUYER.address,
            name: single, content: sct, sigValidUntil: sigUntil(S.bc),
            signature: signAttestationV2(sh, 1, sct, S.signer.secretKey, sigUntil(S.bc),
                S.registrar, S.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
        expect(exitOrRefusal(am, S.registrar), 'AdminMint single').toBe(0);
        const snap2 = S.bc.snapshot();
        for (const inject of [null, MIN_STORAGE, 0n]) {
            await S.bc.loadFrom(snap2);
            if (inject !== null) await setBal(S.bc, S.registrar, inject);
            const r = await BUYER.send({ to: S.registrar,
                value: DEFAULT_PERMANENT_PRICE + toNano('0.3') + toNano('2'),
                body: makePermanentBody(sh) });
            const ph = phases(r, S.registrar);
            row(`[balance] MakePermanent registrar=${inject === null ? 'natural' : g(inject)}`, ph,
                `back ${g(received(r, BUYER.address))} | permanent=`
                + `${(await getInt(S.bc, S.registrar, 'isPermanent', [sh])) === -1n}`);
        }
    });

    it('C.3 SettleAuction success path — the mint is mode 1, so a starved settle reverts and the lot survives', async () => {
        await S.bc.loadFrom(SNAP);
        const LOT = '\u{1F31F}'; const LH = regNameHash(LOT);
        await S.admin.send({ to: S.registrar, value: toNano('0.3'), body: startAuctionBody({
            nameHash: LH, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
            name: LOT, content: uriSuffixCell(LOT),
            signature: signAttestationV2(LH, 1, uriSuffixCell(LOT), S.signer.secretKey,
                sigUntil(S.bc), S.registrar, S.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        const w = await S.bc.treasury('winner', { balance: toNano('500000') });
        await w.send({ to: S.registrar, value: toNano('150'), body: placeBidBody(LH) });
        S.bc.now! += H24 + 10;
        const snapL = S.bc.snapshot();
        console.log(`\n[C.3] settle with a live 150 GRAM escrow, registrar balance forced down`);
        for (const inject of [null, toNano('150'), toNano('0.10'), toNano('0.03'), 0n]) {
            await S.bc.loadFrom(snapL);
            if (inject !== null) await setBal(S.bc, S.registrar, inject);
            const settler = await S.bc.treasury('settler', { balance: toNano('100') });
            const sbBefore = (await S.bc.getContract(settler.address)).balance;
            const r = await settler.send({ to: S.registrar, value: toNano('0.05'), body: settleAuctionBody(LH) });
            const ph = phases(r, S.registrar);
            const still = await getInt(S.bc, S.registrar, 'hasAuction', [LH]);
            const sbAfter = (await S.bc.getContract(settler.address)).balance;
            row(`[balance] registrar=${inject === null ? 'natural' : g(inject)}`, ph,
                `lot still listed=${still === -1n} | issued=${(await getInt(S.bc, S.registrar, 'isRegistered', [LH])) === -1n}`
                + ` | settler net ${g(sbAfter - sbBefore)} | bounced back ${g(bounceBack(r, settler.address))}`);
        }
    });

    it('C.4 SettleAuction abort path — how big is the R16-1 clamp shortfall really?', async () => {
        // The clamp is min(highBid, balance - MIN_STORAGE). The in-code claim is
        // "a total loss becomes a <=0.05 GRAM shortfall". That is only true when
        // balance >= highBid + MIN_STORAGE. Measure the shortfall as a function of
        // the float deficit.
        await S.bc.loadFrom(SNAP);
        const LOT = '\u{1F383}'; const LH = regNameHash(LOT);
        await S.admin.send({ to: S.registrar, value: toNano('0.3'), body: startAuctionBody({
            nameHash: LH, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
            name: LOT, content: uriSuffixCell(LOT),
            signature: signAttestationV2(LH, 1, uriSuffixCell(LOT), S.signer.secretKey,
                sigUntil(S.bc), S.registrar, S.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        const w = await S.bc.treasury('winner2', { balance: toNano('500000') });
        await w.send({ to: S.registrar, value: toNano('150'), body: placeBidBody(LH) });
        S.bc.now! += H24 + 10;
        const snapL = S.bc.snapshot();
        console.log(`\n[C.4] policy-abort refund of a 150 GRAM bid at varying registrar balance`);
        for (const inject of [null, toNano('150.05'), toNano('150'), toNano('100'),
                              toNano('10'), toNano('1'), toNano('0.05'), 0n]) {
            await S.bc.loadFrom(snapL);
            await S.admin.send({ to: S.registrar, value: toNano('0.05'),
                body: setNormalizationPolicyBody(0xC0FFEEn) });
            if (inject !== null) await setBal(S.bc, S.registrar, inject);
            const settler = await S.bc.treasury('settler2', { balance: toNano('100') });
            const r = await settler.send({ to: S.registrar, value: toNano('0.05'), body: settleAuctionBody(LH) });
            const ph = phases(r, S.registrar);
            const back = received(r, w.address);
            row(`[balance] registrar=${inject === null ? 'natural' : g(inject)}`, ph,
                `winner owed 150.000000000 got ${g(back)} SHORT ${g(toNano('150') - back)}`
                + ` | lot gone=${(await getInt(S.bc, S.registrar, 'hasAuction', [LH])) === 0n}`
                + ` | escrow now ${g(await getInt(S.bc, S.registrar, 'totalEscrowedBids'))}`);
        }
    });

    it('C.5 PlaceBid outbid refund — same clamp, same question', async () => {
        await S.bc.loadFrom(SNAP);
        const LOT = '\u{1F311}'; const LH = regNameHash(LOT);
        await S.admin.send({ to: S.registrar, value: toNano('0.3'), body: startAuctionBody({
            nameHash: LH, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
            name: LOT, content: uriSuffixCell(LOT),
            signature: signAttestationV2(LH, 1, uriSuffixCell(LOT), S.signer.secretKey,
                sigUntil(S.bc), S.registrar, S.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        const a = await S.bc.treasury('bidA', { balance: toNano('500000') });
        await a.send({ to: S.registrar, value: toNano('150'), body: placeBidBody(LH) });
        const snapB = S.bc.snapshot();
        console.log(`\n[C.5] outbid refund of a 150 GRAM leader at varying registrar balance`);
        for (const inject of [null, toNano('150'), toNano('10'), toNano('0.05'), 0n]) {
            await S.bc.loadFrom(snapB);
            if (inject !== null) await setBal(S.bc, S.registrar, inject);
            const b = await S.bc.treasury('bidB', { balance: toNano('500000') });
            const need = await getInt(S.bc, S.registrar, 'minNextBid', [LH]);
            const r = await b.send({ to: S.registrar, value: need, body: placeBidBody(LH) });
            const ph = phases(r, S.registrar);
            const back = received(r, a.address);
            row(`[balance] registrar=${inject === null ? 'natural' : g(inject)}`, ph,
                `leader owed 150.000000000 got ${g(back)} SHORT ${g(toNano('150') - back)}`
                + ` | escrow ${g(await getInt(S.bc, S.registrar, 'totalEscrowedBids'))}`);
        }
    });

    it('C.6 WithdrawFees — an unvalidated feeDestination turns the payout into a silent no-op', async () => {
        console.log(`\n[C.6] SetFeeDestination has no zero/workchain guard; WithdrawFees sends mode 2`);
        const noneBody = beginCell().storeUint(0x0000000e, 32).storeUint(0n, 64)
            .storeAddress(null).endCell();
        const cases: [string, Address | null][] = [
            ['basechain (control)', S.admin.address],
            ['masterchain (-1)', new Address(-1, S.admin.address.hash)],
            ['workchain 5 (does not exist)', new Address(5, S.admin.address.hash)],
            ['workchain 127', new Address(127, S.admin.address.hash)],
            ['addr_none', null],
        ];
        for (const [label, dest] of cases) {
            await S.bc.loadFrom(SNAP);
            const sr = await S.admin.send({ to: S.registrar, value: toNano('0.05'),
                body: dest === null ? noneBody : setFeeDestinationBody(dest) });
            const setPh = phases(sr, S.registrar);
            if (setPh.exit !== 0) { row(`[config] ${label}`, setPh, 'SetFeeDestination REFUSED'); continue; }
            const free = await getInt(S.bc, S.registrar, 'freeBalance');
            const before = await bal(S.bc, S.registrar);
            const r = await S.admin.send({ to: S.registrar, value: toNano('0.05'),
                body: withdrawFeesBody(free, S.admin.address) });
            const ph = phases(r, S.registrar);
            const after = await bal(S.bc, S.registrar);
            row(`[config] ${label}`, ph,
                `asked ${g(free)} | paid out ${g(dest === null ? 0n : received(r, dest))}`
                + ` | registrar ${g(before)} -> ${g(after)}`);
        }
    });

    it('C.7 refundAndStop (mode 64|2) — the dust window where a refusal keeps the money', async () => {
        console.log(`\n[C.7] unknown opcode at descending value; refundAndStop is CARRY_ALL_REMAINING|IGNORE_ERRORS`);
        const junk = beginCell().storeUint(0xdeadbeef, 32).storeUint(0, 64).endCell();
        for (const v of ['1', '0.05', '0.01', '0.005', '0.004', '0.003', '0.0025', '0.002', '0.0015', '0.001']) {
            await S.bc.loadFrom(SNAP);
            const poke = await S.bc.treasury('poke', { balance: toNano('100') });
            const before = await bal(S.bc, S.registrar);
            const r = await poke.send({ to: S.registrar, value: toNano(v), body: junk, bounce: false });
            const ph = phases(r, S.registrar);
            const after = await bal(S.bc, S.registrar);
            row(`[in-band] unknown op @ ${v} GRAM`, ph,
                `refunded ${g(received(r, poke.address))} | registrar kept ${g(after - before)}`);
        }
    });

    it('C.8 SweepCommitment (mode 64|2) at a starved balance', async () => {
        console.log(`\n[C.8] sweep bounty 0.02, gated on freeBalance()`);
        for (const inject of [null, toNano('0.06'), toNano('0.05'), 0n]) {
            await S.bc.loadFrom(SNAP);
            const cm = commitmentHash(regNameHash('\u{1F41B}'), 3n, BUYER.address);
            await BUYER.send({ to: S.registrar, value: toNano('0.05'), body: commitBody(cm) });
            S.bc.now! += 86401 + 120;
            if (inject !== null) await setBal(S.bc, S.registrar, inject);
            const sweeper = await S.bc.treasury('sweeper', { balance: toNano('100') });
            const r = await sweeper.send({ to: S.registrar, value: toNano('0.02'), body: sweepCommitmentBody(cm) });
            const ph = phases(r, S.registrar);
            row(`[balance] registrar=${inject === null ? 'natural' : g(inject)}`, ph,
                `sweeper got ${g(received(r, sweeper.address))} of 0.02 stake + 0.02 bounty`
                + ` | commitment gone=${(await getInt(S.bc, S.registrar, 'commitmentAt', [cm])) === 0n}`);
        }
    });

    it('C.9 partner + referral payouts (mode 3, unclamped) at a starved balance', async () => {
        await S.bc.loadFrom(SNAP);
        const p1 = await S.bc.treasury('p1', { balance: toNano('1') });
        const p2 = await S.bc.treasury('p2', { balance: toNano('1') });
        await S.admin.send({ to: S.registrar, value: toNano('0.05'), body: setPartnerBody(p1.address, 1500) });
        await S.admin.send({ to: S.registrar, value: toNano('0.05'), body: setPartnerBody(p2.address, 1500) });
        await S.admin.send({ to: S.registrar, value: toNano('0.05'), body: setReferralBpsBody(3300) });
        const snapP = S.bc.snapshot();
        console.log(`\n[C.9] Reveal with 2 partners @15% + referrer @33%, registrar starved`);
        for (const inject of [null, MIN_STORAGE, 0n]) {
            await S.bc.loadFrom(snapP);
            if (inject !== null) await setBal(S.bc, S.registrar, inject);
            const ref = await S.bc.treasury('ref', { balance: toNano('1') });
            const nm = '\u{1F344}\u{1F31E}'; const h = regNameHash(nm); const ct = uriSuffixCell(nm);
            await BUYER.send({ to: S.registrar, value: toNano('0.05'),
                body: commitBody(commitmentHash(h, 11n, BUYER.address)) });
            S.bc.now! += 120;
            const ops = await registerOps(S.bc, S.registrar, nm);
            const r = await BUYER.send({ to: S.registrar, value: DEFAULT_PRICES.p2 + ops + toNano('1'),
                body: revealBody({ nameHash: h, salt: 11n, emojiCount: 2, numYears: 1,
                    newOwner: BUYER.address, referrer: ref.address, name: nm, content: ct,
                    signature: attest(h, 2, ct, S.signer.secretKey, sigUntil(S.bc), S.registrar, BUYER.address) }) });
            const ph = phases(r, S.registrar);
            const tr = await S.bc.runGetMethod(S.registrar, 'traction');
            const rev = tr.stackReader.readBigNumber();
            row(`[balance] registrar=${inject === null ? 'natural' : g(inject)}`, ph,
                `p1 ${g(received(r, p1.address))} p2 ${g(received(r, p2.address))}`
                + ` ref ${g(received(r, ref.address))} | totalRevenue ${g(rev)}`);
        }
    });

    it('C.10 action-count ceiling: the widest handler the contract can build', async () => {
        await S.bc.loadFrom(SNAP);
        // 3 resolvers (MAX_RESOLVERS) + 4 partners (MAX_PARTNERS) + referrer + mint + refund
        const rs: Address[] = [];
        for (let i = 0; i < 3; i++) {
            const t = await S.bc.treasury(`res${i}`, { balance: toNano('10') });
            rs.push(t.address);
            const rr = await S.admin.send({ to: S.registrar, value: toNano('0.05'),
                body: addResolverBody(t.address) });
            expect(phases(rr, S.registrar).exit, `AddResolver ${i}`).toBe(0);
        }
        for (let i = 0; i < 4; i++) {
            const t = await S.bc.treasury(`prt${i}`, { balance: toNano('10') });
            const rr = await S.admin.send({ to: S.registrar, value: toNano('0.05'),
                body: setPartnerBody(t.address, 750) });
            expect(phases(rr, S.registrar).exit, `SetPartner ${i}`).toBe(0);
        }
        await S.admin.send({ to: S.registrar, value: toNano('0.05'), body: setReferralBpsBody(3300) });
        const ref = await S.bc.treasury('refmax', { balance: toNano('1') });
        const nm = '\u{1F308}\u{1F386}'; const h = regNameHash(nm); const ct = uriSuffixCell(nm);
        await BUYER.send({ to: S.registrar, value: toNano('0.05'),
            body: commitBody(commitmentHash(h, 21n, BUYER.address)) });
        S.bc.now! += 120;
        const ops = await registerOps(S.bc, S.registrar, nm);
        const r = await BUYER.send({ to: S.registrar, value: DEFAULT_PRICES.p2 + ops + toNano('1'),
            body: revealBody({ nameHash: h, salt: 21n, emojiCount: 2, numYears: 1,
                newOwner: BUYER.address, referrer: ref.address, name: nm, content: ct,
                signature: attest(h, 2, ct, S.signer.secretKey, sigUntil(S.bc), S.registrar, BUYER.address) }) });
        const ph = phases(r, S.registrar);
        console.log(`\n[C.10] maximal Reveal: 3 resolvers + 4 partners + referrer`);
        row('[in-band] widest Reveal', ph, `TVM per-tx action limit is 255`);
        expect(ph.totalActions!).toBeLessThan(255);
        expect(ph.exit).toBe(0);
    });

    it('C.11 PushTerm / AdoptItem — mode 1 with no +2 and no state write', async () => {
        console.log(`\n[C.11] the two permissionless repair ops`);
        for (const inject of [null, 0n]) {
            await S.bc.loadFrom(SNAP);
            if (inject !== null) await setBal(S.bc, S.registrar, inject);
            const poker = await S.bc.treasury('pusher', { balance: toNano('100') });
            const r1 = await poker.send({ to: S.registrar, value: toNano('0.07'), body: pushTermBody(H2) });
            row(`[balance] PushTerm registrar=${inject === null ? 'natural' : g(inject)}`,
                phases(r1, S.registrar), `back ${g(received(r1, poker.address))}`);
            const r2 = await poker.send({ to: S.registrar, value: toNano('0.10'), body: adoptItemBody(H2) });
            row(`[balance] AdoptItem registrar=${inject === null ? 'natural' : g(inject)}`,
                phases(r2, S.registrar), `back ${g(received(r2, poker.address))}`);
        }
    });
});
