// R16V-1, part 3 — the precondition, re-examined without any attacker.
//
// AUCTION_OPS_RESERVE reserves 0.5 GRAM per live lot FROM WITHDRAWALS. Nothing
// ever DEPOSITS it: StartAuction has no minimum value assert. So the "reserve"
// is an accounting claim on money that may simply not be in the contract, and
// the deficit that destroys a bid (V3/F: ~0.05 GRAM) can be reached by ordinary
// basechain bidding on a thinly-funded registrar, with no attacker and no
// masterchain address involved.
import { describe, it, expect } from 'vitest';
import { toNano, Address } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    rig, exitTo, sentFromTo, bal, getInt, g, regNameHash, uriSuffixCell, ATT_PURPOSE,
    NOW0, legacyFees, txsTo,
} from '../value/_lib';
import {
    startAuctionBody, placeBidBody, settleAuctionBody, setNormalizationPolicyBody,
} from '../../../wrappers/EmojiRegistrarV4';

const H24 = 86400;
const slack = async (r: any) =>
    (await bal(r.bc, r.reg)) - (await getInt(r.bc, r.reg, 'totalEscrowedBids'));

async function lot(r: any, n: string, value: string) {
    const h = regNameHash(n);
    const res = await r.admin.send({ to: r.reg, value: toNano(value), body: startAuctionBody({
        nameHash: h, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
        name: n, content: uriSuffixCell(n), signature: r.sig(n, 1, ATT_PURPOSE.startAuction) }) });
    return { h, exit: exitTo(res, r.reg) };
}

describe('R16V-1 part 3 — the reserve is unfunded, and honest bidding reaches the cliff', () => {
    it('N. R25-7 FIXED: StartAuction now refuses an unfunded lot (the RESERVE finding stands)', async () => {
        const r = await rig({ fund: '0.3' });
        legacyFees(r.bc);
        // R25-7 added `assert(in.valueCoins >= ADMIN_COMPUTE_BUDGET)`, so a 0.02
        // listing is now refused outright. That closes the COMPUTE half of this
        // file's finding (a starved listing used to burn at exit -14 mid-walk).
        const { h, exit } = await lot(r, '🦄', '0.02');
        console.log(`[N] StartAuction with a 0.02 GRAM message: exit=${exit} (406 = R25-7 floor), `
            + `hasAuction=${await getInt(r.bc, r.reg, 'hasAuction', [h])}`);
        expect(exit).toBe(406);

        // BUT THE FINDING THIS FILE IS ABOUT IS STILL OPEN (R25-2). The floor is
        // ADMIN_COMPUTE_BUDGET (0.3), while `freeBalanceOf` reserves
        // AUCTION_OPS_RESERVE (0.5) PER LIVE LOT. So a listing funded at exactly the
        // new floor still deposits less than the reserve it creates, and free
        // balance still goes negative — which is what switches the R14-2 sweep
        // bounty off. R25-7 fixed the burn; it did not fund the reserve.
        const { h: h2, exit: exit2 } = await lot(r, '🐉', '0.3');
        expect(exit2).toBe(0);
        const free = await getInt(r.bc, r.reg, 'freeBalance');
        console.log(`[N] a lot funded at exactly the new floor: exit=${exit2}, `
            + `balance ${g(await bal(r.bc, r.reg))}, freeBalance() ${g(free)} `
            + `— still short of the 0.5/lot reserve it just created (R25-2, open)`);
        expect(free).toBeLessThan(0n);
    });

    it('O. a thin, honestly-run launch registrar: basechain bidders only, no attacker', async () => {
        // Registrar funded with 1 GRAM (a plausible deploy top-up), three drop lots,
        // ordinary basechain wallets bidding each other up.
        const r = await rig({ fund: '1' });
        legacyFees(r.bc);
        const a = await lot(r, '🦄', '0.05');
        const b = await lot(r, '🐉', '0.05');
        const c = await lot(r, '🦊', '0.05');
        console.log(`[O] 3 lots listed. balance ${g(await bal(r.bc, r.reg))}, `
            + `reserve claimed ${g(50_000_000n + 3n * 500_000_000n)}, freeBalance ${g(await getInt(r.bc, r.reg, 'freeBalance'))}`);

        const bidders = await Promise.all([0, 1, 2, 3].map(i => r.bc.treasury('bidder' + i)));
        let total = 0;
        const s0 = await slack(r);
        for (const lotH of [a.h, b.h, c.h]) {
            for (let i = 0; i < 40; i++) {
                const need = await getInt(r.bc, r.reg, 'minNextBid', [lotH]);
                const res = await bidders[i % 4].send({ to: r.reg, value: need, body: placeBidBody(lotH) });
                if (exitTo(res, r.reg) !== 0) break;
                total++;
            }
        }
        const s1 = await slack(r);
        console.log(`[O] ${total} ordinary basechain bids across 3 lots: slack ${g(s0)} -> ${g(s1)}`);
        console.log(`[O] escrow ${g(await getInt(r.bc, r.reg, 'totalEscrowedBids'))}, balance ${g(await bal(r.bc, r.reg))}`);

        // the planned policy roll, with three live lots holding bids
        await r.admin.send({ to: r.reg, value: toNano('0.02'), body: setNormalizationPolicyBody(0x99n) });
        r.bc.now = NOW0 + H24 * 3;
        const settler = await r.bc.treasury('settler');
        for (const [name, lotH] of [['🦄', a.h], ['🐉', b.h], ['🦊', c.h]] as const) {
            const [hb, hbid] = await (async () => {
                const res = await r.bc.runGetMethod(r.reg, 'auctionOf', [{ type: 'int', value: lotH } as any]);
                const addr = res.stackReader.readAddressOpt();
                return [addr, res.stackReader.readBigNumber()] as const;
            })();
            const before = hb ? await bal(r.bc, hb) : 0n;
            const res = await settler.send({ to: r.reg, value: toNano('0.05'), body: settleAuctionBody(lotH) });
            const paid = hb ? sentFromTo(res, r.reg, hb) : 0n;
            const t = txsTo(res, r.reg).pop() as any;
            console.log(`[O] settle ${name}: owed ${g(hbid)} -> refunded ${g(paid)}`
                + `  ${paid === hbid ? 'OK' : '*** DESTROYED ***'}`
                + `  skipped=${t?.description?.actionPhase?.skippedActions} slack now ${g(await slack(r))}`);
        }
        console.log(`[O] final: escrow ${g(await getInt(r.bc, r.reg, 'totalEscrowedBids'))}, `
            + `balance ${g(await bal(r.bc, r.reg))}, freeBalance ${g(await getInt(r.bc, r.reg, 'freeBalance'))}`);
    }, 600000);
});
