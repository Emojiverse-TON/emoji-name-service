import { announceMinterBody } from '../../../wrappers/EmojiNft';
// P3 — with an IN-BAND deficit on the books, does the policy-abort refund
// actually get dropped, is the money actually reclassified as admin float, and
// can anybody rescue it?
//
// Every message below is one the contract accepts from a real, funded wallet.
// No setBalance / setShardAccount / forged sender anywhere in this file.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, toNano, beginCell } from '@ton/core';
import {
    deployStack, sigUntil, regNameHash, uriSuffixCell, ATT_PURPOSE, exitOrRefusal,
    registerOps, attest,
} from '../../../tests/_fixture';
import {
    signAttestationV2, startAuctionBody, placeBidBody, settleAuctionBody, withdrawFeesBody,
    setNormalizationPolicyBody, commitBody, commitmentHash, revealBody, setNftCollectionBody,
    DEFAULT_PRICES,
} from '../../../wrappers/EmojiRegistrarV4';
import { legacyFees, phases, received, bal, getInt, g } from './_rig';

const H24 = 86400;
const LOT = '\u{1F984}';
const LOTH = regNameHash(LOT);
const TARGET_SLACK = -toNano('0.30');

let S: any;
let SNAP: any;
let WINNER: Address;
let HAMMER: bigint;
let CYCLES = 0;
let ATTACKER_PEAK = 0n;

const slackOf = async (s: any) =>
    (await bal(s.bc, s.registrar)) - (await getInt(s.bc, s.registrar, 'totalEscrowedBids'));

beforeAll(async () => {
    const s = await deployStack({ fund: '50', withResolver: false });
    legacyFees(s.bc);
    await s.admin.send({ to: s.registrar, value: toNano('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: toNano('0.2'), body: announceMinterBody() });

    // three ordinary public registrations, so the registrar looks like a live one
    const buyer = await s.bc.treasury('buyer', { balance: toNano('100000') });
    const names = ['\u{1F680}\u{1F319}', '\u{1F419}\u{1F344}', '\u{1F383}\u{1F311}'];
    for (let i = 0; i < names.length; i++) {
        const nm = names[i]; const h = regNameHash(nm); const ct = uriSuffixCell(nm);
        await buyer.send({ to: s.registrar, value: toNano('0.05'),
            body: commitBody(commitmentHash(h, BigInt(i), buyer.address)) });
        s.bc.now! += 120;
        const ops = await registerOps(s.bc, s.registrar, nm);
        const r = await buyer.send({ to: s.registrar, value: DEFAULT_PRICES.p2 + ops + toNano('1'),
            body: revealBody({ nameHash: h, salt: BigInt(i), emojiCount: 2, numYears: 1,
                newOwner: buyer.address, name: nm, content: ct,
                signature: attest(h, 2, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
        expect(exitOrRefusal(r, s.registrar), `sale ${i}`).toBe(0);
    }

    // runbook step 4 — withdraw exactly freeBalance()
    const free0 = await getInt(s.bc, s.registrar, 'freeBalance');
    const w = await s.admin.send({ to: s.registrar, value: toNano('0.05'),
        body: withdrawFeesBody(free0, s.admin.address) });
    expect(exitOrRefusal(w, s.registrar), 'runbook withdrawal').toBe(0);

    // list the lot the way the repo's own ops scripts do (0.3 GRAM)
    const r0 = await s.admin.send({ to: s.registrar, value: toNano('0.3'), body: startAuctionBody({
        nameHash: LOTH, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
        name: LOT, content: uriSuffixCell(LOT),
        signature: signAttestationV2(LOTH, 1, uriSuffixCell(LOT), s.signer.secretKey,
                                     sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
    expect(phases(r0, s.registrar).exit).toBe(0);

    // the war: two real masterchain wallets, alternating
    const a = await s.bc.treasury('mcA', { workchain: -1, balance: toNano('50000000') });
    const b = await s.bc.treasury('mcB', { workchain: -1, balance: toNano('50000000') });
    while (CYCLES < 120) {
        const need = await getInt(s.bc, s.registrar, 'minNextBid', [LOTH]);
        const r = await (CYCLES % 2 === 0 ? a : b).send({ to: s.registrar, value: need, body: placeBidBody(LOTH) });
        expect(phases(r, s.registrar).exit).toBe(0);
        CYCLES++; ATTACKER_PEAK = need;
        if ((await slackOf(s)) < TARGET_SLACK) break;
    }
    // an HONEST outside bidder, ordinary basechain wallet, takes the lot
    const winner = await s.bc.treasury('honest', { balance: toNano('50000000') });
    HAMMER = await getInt(s.bc, s.registrar, 'minNextBid', [LOTH]);
    const rw = await winner.send({ to: s.registrar, value: HAMMER, body: placeBidBody(LOTH) });
    expect(phases(rw, s.registrar).exit).toBe(0);
    WINNER = winner.address;
    s.bc.now! += H24 + 10;                              // the lot ends
    S = s;
    SNAP = s.bc.snapshot();
    console.log(`\n[P3 setup] ${CYCLES} attacker cycles + 1 honest bid; attacker peak exposure ${g(ATTACKER_PEAK)} GRAM;`
              + ` hammer ${g(HAMMER)} GRAM; slack ${g(await slackOf(s))};`
              + ` balance ${g(await bal(s.bc, s.registrar))}; escrow ${g(await getInt(s.bc, s.registrar, 'totalEscrowedBids'))}`);
}, 900000);

async function rollPolicy(value = '0.05') {
    const r = await S.admin.send({ to: S.registrar, value: toNano(value),
        body: setNormalizationPolicyBody(0xC0FFEEn) });
    expect(phases(r, S.registrar).exit, 'SetNormalizationPolicy').toBe(0);
}
async function topUp(v: bigint) {
    const t = await (await S.bc.treasury('anyone', { balance: toNano('100000') }))
        .send({ to: S.registrar, value: v, body: beginCell().endCell() });
    return t;
}

describe('P3 · the drop', () => {
    it('P3.1 policy roll + settle at the documented 0.05 floor destroys the whole bid', async () => {
        await S.bc.loadFrom(SNAP);
        await rollPolicy();
        const slackBefore = await slackOf(S);
        const settler = await S.bc.treasury('settler', { balance: toNano('1000') });
        const winBalBefore = (await S.bc.getContract(WINNER)).balance;
        const res = await settler.send({ to: S.registrar, value: toNano('0.05'), body: settleAuctionBody(LOTH) });
        const ph = phases(res, S.registrar);
        const back = received(res, WINNER);
        console.log(`\n[P3.1] slack immediately before settle: ${g(slackBefore)}`);
        console.log(`       settle: exit=${ph.exit} aborted=${ph.aborted} actionSuccess=${ph.actionSuccess}`
                  + ` actionCode=${ph.actionCode} totalActions=${ph.totalActions} skippedActions=${ph.skipped}`);
        console.log(`       winner owed ${g(HAMMER)} GRAM, received ${g(back)} GRAM`
                  + ` (wallet delta ${g((await S.bc.getContract(WINNER)).balance - winBalBefore)})`);
        console.log(`       lot deleted=${(await getInt(S.bc, S.registrar, 'hasAuction', [LOTH])) === 0n}`
                  + ` escrow now ${g(await getInt(S.bc, S.registrar, 'totalEscrowedBids'))}`
                  + ` isRegistered=${await getInt(S.bc, S.registrar, 'isRegistered', [LOTH])}`);
        const freeAfter = await getInt(S.bc, S.registrar, 'freeBalance');
        console.log(`       registrar balance ${g(await bal(S.bc, S.registrar))}, freeBalance() now ${g(freeAfter)}`);

        expect(ph.exit, 'compute exit').toBe(0);
        expect(ph.actionSuccess, 'action phase reported failure').toBe(true);
        expect(ph.skipped, 'the refund action was NOT skipped').toBe(1);
        expect(back, 'winner was paid after all').toBe(0n);

        // the escrow is now admin-withdrawable float
        const wr = await S.admin.send({ to: S.registrar, value: toNano('0.05'),
            body: withdrawFeesBody(freeAfter, S.admin.address) });
        console.log(`       WithdrawFees(${g(freeAfter)}) -> exit=${exitOrRefusal(wr, S.registrar)},`
                  + ` feeDestination received ${g(received(wr, S.admin.address))}`);
        expect(exitOrRefusal(wr, S.registrar)).toBe(0);
        expect(received(wr, S.admin.address)).toBeGreaterThan(HAMMER - toNano('1'));

        const again = await settler.send({ to: S.registrar, value: toNano('0.05'), body: settleAuctionBody(LOTH) });
        console.log(`       winner re-settles -> ${exitOrRefusal(again, S.registrar)} (430 = ERR_NO_AUCTION)`);
    }, 900000);

    it('P3.2 threshold: how much slack does the refund actually need?', async () => {
        for (const up of ['0', '0.05', '0.1', '0.2', '0.25', '0.3', '0.4']) {
            await S.bc.loadFrom(SNAP);
            if (up !== '0') await topUp(toNano(up));
            await rollPolicy();
            const before = await slackOf(S);
            const settler = await S.bc.treasury('settlerT', { balance: toNano('1000') });
            const res = await settler.send({ to: S.registrar, value: toNano('0.05'), body: settleAuctionBody(LOTH) });
            const ph = phases(res, S.registrar);
            console.log(`[P3.2] top-up ${up.padStart(5)} -> slack at settle ${g(before).padStart(13)}`
                      + `  skipped=${ph.skipped}  winner got ${g(received(res, WINNER))}`);
        }
    }, 900000);

    it('P3.3 rescue paths: over-funded settle, and a bystander top-up', async () => {
        for (const v of ['0.05', '0.1', '0.5', '1']) {
            await S.bc.loadFrom(SNAP);
            await rollPolicy();
            const settler = await S.bc.treasury('settlerR', { balance: toNano('1000') });
            const res = await settler.send({ to: S.registrar, value: toNano(v), body: settleAuctionBody(LOTH) });
            console.log(`[P3.3] settle carrying ${v.padStart(4)} GRAM: skipped=${phases(res, S.registrar).skipped}`
                      + ` winner got ${g(received(res, WINNER))}`);
        }
    }, 900000);

    it('P3.4 control: same deficit, NO policy roll -> the winner gets the name', async () => {
        await S.bc.loadFrom(SNAP);
        const settler = await S.bc.treasury('settler4', { balance: toNano('1000') });
        const res = await settler.send({ to: S.registrar, value: toNano('0.05'), body: settleAuctionBody(LOTH) });
        const ph = phases(res, S.registrar);
        console.log(`\n[P3.4] no policy roll: exit=${ph.exit} skipped=${ph.skipped}`
                  + ` isRegistered=${await getInt(S.bc, S.registrar, 'isRegistered', [LOTH])}`
                  + ` winner refund=${g(received(res, WINNER))}`);
        expect(await getInt(S.bc, S.registrar, 'isRegistered', [LOTH])).toBe(-1n);
    }, 900000);

    it('P3.5 what an operator can see before rolling the policy', async () => {
        await S.bc.loadFrom(SNAP);
        const free = await getInt(S.bc, S.registrar, 'freeBalance');
        const esc = await getInt(S.bc, S.registrar, 'totalEscrowedBids');
        const b = await bal(S.bc, S.registrar);
        // R24-7: `auctionPolicyHash(lot)` was read and printed here. The field and
        // the getter are both gone — R24-2 orphaned the snapshot, and its 256
        // inline bits are what overflowed the 1023-bit dict leaf on a lot with a
        // large `startBid`. What an operator can actually SEE before rolling the
        // policy is the float and the escrow, which is what this test measures.
        const lots = await getInt(S.bc, S.registrar, 'liveAuctionCount');
        console.log(`\n[P3.5] freeBalance()=${g(free)}  totalEscrowedBids()=${g(esc)}  balance=${g(b)}`
                  + `  balance-escrow=${g(b - esc)}  liveAuctionCount()=${lots}`);
        expect(free).toBeLessThan(0n);
        expect(b - esc).toBeLessThan(0n);
    }, 900000);
});
