import { announceMinterBody } from '../../../wrappers/EmojiNft';
// G — how large can the SettleAuction abort-refund shortfall actually get
// WITHOUT any balance poking? The shortfall equals the float deficit, so this
// measures the only in-band deficit driver left after R16V-1 closed the
// masterchain-bidder multiplier: the per-outbid-cycle cost the registrar pays
// out of its own float.
//
// Everything here is a message a real basechain wallet can send. The operator
// follows MIGRATION_RUNBOOK step 4 (withdraw exactly freeBalance()) first, which
// is the documented, correct procedure.
import { describe, it, expect, beforeAll } from 'vitest';
import { toNano } from '@ton/core';
import {
    deployStack, sigUntil, regNameHash, uriSuffixCell, registerOps, attest, exitOrRefusal,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, withdrawFeesBody,
    startAuctionBody, placeBidBody, settleAuctionBody, setNormalizationPolicyBody,
    signAttestationV2, ATT_PURPOSE, DEFAULT_PRICES,
} from '../../../wrappers/EmojiRegistrarV4';
import { legacyFees, phases, received, bal, getInt, g } from './_sm';

const H24 = 86400;
const LOT = '\u{1F984}';
const LH = regNameHash(LOT);
let S: any;

const slack = async () =>
    (await bal(S.bc, S.registrar)) - (await getInt(S.bc, S.registrar, 'totalEscrowedBids'));

beforeAll(async () => {
    const s = await deployStack({ fund: '50', withResolver: false });
    legacyFees(s.bc);
    await s.admin.send({ to: s.registrar, value: toNano('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: toNano('0.2'), body: announceMinterBody() });
    const buyer = await s.bc.treasury('buyer', { balance: toNano('200000') });
    const nm = '\u{1F680}\u{1F319}'; const h = regNameHash(nm); const ct = uriSuffixCell(nm);
    await buyer.send({ to: s.registrar, value: toNano('0.05'),
        body: commitBody(commitmentHash(h, 1n, buyer.address)) });
    s.bc.now! += 120;
    const ops = await registerOps(s.bc, s.registrar, nm);
    expect(exitOrRefusal(await buyer.send({ to: s.registrar, value: DEFAULT_PRICES.p2 + ops,
        body: revealBody({ nameHash: h, salt: 1n, emojiCount: 2, numYears: 1,
            newOwner: buyer.address, name: nm, content: ct,
            signature: attest(h, 2, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) }),
        s.registrar)).toBe(0);
    S = s;
}, 600000);

describe('G · in-band reachability of the abort-refund shortfall', () => {
    it('G.1 basechain outbid war after a runbook withdrawal', async () => {
        // runbook step 4
        const free0 = await getInt(S.bc, S.registrar, 'freeBalance');
        expect(phases(await S.admin.send({ to: S.registrar, value: toNano('0.05'),
            body: withdrawFeesBody(free0, S.admin.address) }), S.registrar).exit).toBe(0);
        console.log(`\n[G.1] withdrew freeBalance ${g(free0)}; slack now ${g(await slack())}`);

        expect(phases(await S.admin.send({ to: S.registrar, value: toNano('0.3'),
            body: startAuctionBody({ nameHash: LH, emojiCount: 1, numYears: 1,
                startBid: toNano('150'), duration: H24, name: LOT, content: uriSuffixCell(LOT),
                signature: signAttestationV2(LH, 1, uriSuffixCell(LOT), S.signer.secretKey,
                    sigUntil(S.bc), S.registrar, S.admin.address, 0n, ATT_PURPOSE.startAuction) }) }),
            S.registrar).exit).toBe(0);

        const a = await S.bc.treasury('bcA', { balance: toNano('5000000') });
        const b = await S.bc.treasury('bcB', { balance: toNano('5000000') });
        let s0 = 0n, peak = 0n;
        console.log(`  cycle |  bid (GRAM)   |  slack (balance - escrow)  |  d(slack)/cycle`);
        for (let i = 0; i < 60; i++) {
            const need = await getInt(S.bc, S.registrar, 'minNextBid', [LH]);
            const r = await (i % 2 === 0 ? a : b).send({ to: S.registrar, value: need, body: placeBidBody(LH) });
            const ph = phases(r, S.registrar);
            expect(ph.exit, `bid ${i}`).toBe(0);
            expect(ph.skipped, `bid ${i} skipped`).toBe(0);
            peak = need;
            const sl = await slack();
            if (i === 0) s0 = sl;
            if (i % 10 === 9 || i === 0) {
                console.log(`  ${String(i + 1).padStart(5)} | ${g(need).padStart(14)}`
                    + ` | ${g(sl).padStart(24)}  | ${g(i === 0 ? 0n : (sl - s0) / BigInt(i))}`);
            }
        }
        const slN = await slack();
        const perCycle = (slN - s0) / 59n;
        console.log(`  measured float cost per basechain outbid cycle: ${g(-perCycle)} GRAM`);
        console.log(`  AUCTION_OPS_RESERVE is 0.5 GRAM/lot, so the reserve buys`
            + ` ~${Number(toNano('0.5') / (-perCycle))} cycles`);
        console.log(`  peak bid after 60 cycles: ${g(peak)} GRAM  (150 x 1.05^n ladder)`);
        console.log(`  slack after 60 cycles: ${g(slN)}`);

        // now the abort-settle, with whatever deficit the war actually produced
        await S.admin.send({ to: S.registrar, value: toNano('0.05'),
            body: setNormalizationPolicyBody(0xC0FFEEn) });
        S.bc.now! += H24 + 10;
        const winnerBid = await getInt(S.bc, S.registrar, 'totalEscrowedBids');
        const leader = (60 - 1) % 2 === 0 ? a : b;
        const settler = await S.bc.treasury('settler', { balance: toNano('100') });
        const r = await settler.send({ to: S.registrar, value: toNano('0.05'), body: settleAuctionBody(LH) });
        const ph = phases(r, S.registrar);
        const back = received(r, leader.address);
        console.log(`\n  IN-BAND abort settle: exit=${ph.exit} aborted=${ph.aborted}`
            + ` actOk=${ph.actionSuccess} total=${ph.totalActions} skipped=${ph.skipped}`);
        console.log(`  winner owed ${g(winnerBid)}  received ${g(back)}  SHORT ${g(winnerBid - back)}`);
    }, 900000);
});
