// R16V-1, part 2: how thin is the margin, and is the loss avoidable?
//
// V1/E showed that with slack at -0.315 GRAM the settle-abort refund is dropped
// (IGNORE_ERRORS), the lot is deleted anyway, and a 3,089 GRAM bid becomes admin
// float. This file measures:
//   F. the exact deficit at which the drop starts (how thin is the margin?)
//   G. whether a settler who overpays rescues the refund (is it avoidable?)
//   H. whether the same deficit ALSO breaks the normal (mint) settle path, and
//      whether that one is safe (atomic) or destructive.
import { describe, it, expect } from 'vitest';
import { toNano, Address, beginCell } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    rig, exitTo, sentFromTo, bal, getInt, g, regNameHash, uriSuffixCell, ATT_PURPOSE,
    NOW0, legacyFees, txsTo,
} from '../value/_lib';
import {
    startAuctionBody, placeBidBody, settleAuctionBody, withdrawFeesBody,
    setNormalizationPolicyBody,
} from '../../../wrappers/EmojiRegistrarV4';

const H24 = 86400;
const MC = (b: number) => new Address(-1, Buffer.alloc(32, b));

async function lot(r: any, n: string, startBid = toNano('150')) {
    const h = regNameHash(n);
    const res = await r.admin.send({ to: r.reg, value: toNano('0.5'), body: startAuctionBody({
        nameHash: h, emojiCount: 1, numYears: 1, startBid, duration: H24,
        name: n, content: uriSuffixCell(n), signature: r.sig(n, 1, ATT_PURPOSE.startAuction) }) });
    expect(exitTo(res, r.reg)).toBe(0);
    return h;
}
const slack = async (r: any) =>
    (await bal(r.bc, r.reg)) - (await getInt(r.bc, r.reg, 'totalEscrowedBids'));

/** plain value top-up (no opcode) — anyone can do this; used to dial slack exactly */
async function topUp(r: any, v: bigint) {
    await r.bc.sendMessage(internal({ from: MC(0x33), to: r.reg, value: v,
        body: beginCell().endCell(), bounce: false }));
}

/**
 * Build a registrar with ONE settled-shaped lot, an honest winner, and slack
 * dialled to `target` (may be negative). Returns the winner + nameHash.
 */
async function rigWithSlack(target: bigint, opts: { settleValue?: bigint } = {}) {
    const r = await rig({ fund: '5' });
    legacyFees(r.bc);
    const h = await lot(r, '🦄');
    const free = await getInt(r.bc, r.reg, 'freeBalance');
    if (free > 0n) await r.admin.send({ to: r.reg, value: toNano('0.02'),
        body: withdrawFeesBody(free, r.admin.address) });
    // one honest bidder takes the lot at the floor
    const winner = await r.bc.treasury('winner');
    await winner.send({ to: r.reg, value: toNano('150'), body: placeBidBody(h) });
    // dial slack: burn it down with outbid cycles, then top back up to `target`
    let cycles = 0;
    while ((await slack(r)) > target && cycles < 300) {
        const need = await getInt(r.bc, r.reg, 'minNextBid', [h]);
        const res = await r.bc.sendMessage(internal({ from: MC(cycles % 2 ? 1 : 2), to: r.reg,
            value: need, body: placeBidBody(h) }));
        if (exitTo(res, r.reg) !== 0) break;
        cycles++;
    }
    // hand the lead back to the honest winner
    const need = await getInt(r.bc, r.reg, 'minNextBid', [h]);
    await winner.send({ to: r.reg, value: need, body: placeBidBody(h) });
    const over = (await slack(r)) - target;
    if (over < 0n) await topUp(r, -over);
    return { r, h, winner, bid: need, cycles };
}

describe('R16V-1 part 2 — margin and avoidability of the settle-abort strand', () => {
    it('F. the deficit threshold at which a winning bid is silently destroyed', async () => {
        // walk slack down in 10 mGRAM steps and find the first value that drops the refund
        const probes = [-40_000_000n, -45_000_000n, -46_000_000n, -47_000_000n, -50_000_000n,
                        -60_000_000n, -100_000_000n];
        for (const target of probes) {
            const { r, h, winner, bid } = await rigWithSlack(target);
            await r.admin.send({ to: r.reg, value: toNano('0.01'), body: setNormalizationPolicyBody(0x99n) });
            r.bc.now = NOW0 + H24 * 3;
            const s = await slack(r);
            const settler = await r.bc.treasury('settler');
            const res = await settler.send({ to: r.reg, value: toNano('0.05'), body: settleAuctionBody(h) });
            const paid = sentFromTo(res, r.reg, winner.address);
            const t = txsTo(res, r.reg).pop() as any;
            const gone = (await getInt(r.bc, r.reg, 'hasAuction', [h])) === 0n;
            console.log(`[F] slack ${g(s).padStart(13)} -> refund ${paid === bid ? 'PAID' : 'DROPPED'}`
                + ` (${g(paid)} of ${g(bid)}), lot deleted=${gone},`
                + ` skippedActions=${t?.description?.actionPhase?.skippedActions},`
                + ` actionOK=${t?.description?.actionPhase?.success}`);
        }
    }, 600000);

    it('G. can a settler who overpays rescue the refund?', async () => {
        for (const settleValue of ['0.05', '0.1', '0.5', '2']) {
            const { r, h, winner, bid } = await rigWithSlack(-200_000_000n);
            await r.admin.send({ to: r.reg, value: toNano('0.01'), body: setNormalizationPolicyBody(0x99n) });
            r.bc.now = NOW0 + H24 * 3;
            const s = await slack(r);
            const settler = await r.bc.treasury('settler');
            const res = await settler.send({ to: r.reg, value: toNano(settleValue), body: settleAuctionBody(h) });
            const paid = sentFromTo(res, r.reg, winner.address);
            console.log(`[G] slack ${g(s)}, settler paid ${settleValue} GRAM -> winner got ${g(paid)} of ${g(bid)}`
                + `  ${paid === bid ? '(RESCUED)' : '(STILL DESTROYED)'}`);
        }
    }, 600000);

    it('H. the normal (mint) settle path under the same deficit: atomic or destructive?', async () => {
        const { r, h, winner, bid } = await rigWithSlack(-200_000_000n);
        r.bc.now = NOW0 + H24 * 3;
        const s = await slack(r);
        const settler = await r.bc.treasury('settler');
        const res = await settler.send({ to: r.reg, value: toNano('0.05'), body: settleAuctionBody(h) });
        const t = txsTo(res, r.reg).pop() as any;
        console.log(`[H] slack ${g(s)}: settle-to-mint exit=${t?.description?.computePhase?.exitCode}`
            + ` actionOK=${t?.description?.actionPhase?.success}`
            + ` skipped=${t?.description?.actionPhase?.skippedActions}`);
        const stillThere = await getInt(r.bc, r.reg, 'hasAuction', [h]);
        const owner = await r.bc.runGetMethod(r.reg, 'ownerOf', [{ type: 'int', value: h } as any])
            .then(x => x.stackReader.readAddress().toString()).catch(e => 'none: ' + e.message);
        console.log(`[H] lot still present=${stillThere}; registry owner=${owner}; winner bid ${g(bid)}`);
        console.log(`[H] escrow now ${g(await getInt(r.bc, r.reg, 'totalEscrowedBids'))}`);
    }, 600000);
});
