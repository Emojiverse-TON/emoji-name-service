// Independent severity verification of R16-1/NFT (finder rated LOW, "self-griefing").
//
// Claim: a large forward_payload on AskTransfer makes the ownership_assigned
// forward fee — paid by the ITEM under PAY_FEES_SEPARATELY — eat the item's rent
// reserve, because reserveGramsOnBalance(ITEM_MIN_STORAGE, RESERVE_MODE_AT_MOST)
// clamps instead of guaranteeing.
//
// The finder's mitigation is "only the current owner can do it". Attacked here:
//   I.  is the party HARMED the same as the party who SENDS? (seller -> buyer)
//   J.  how thin does it actually get, and how many days of rent is that?
//   K.  what happens when the item's account is actually starved — is the NFT
//       recoverable, and what does the registry say meanwhile?
//   L.  can anyone repair it, and for how much?
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    deployStack, GRAM, register, wire, num, balOf, item, exitOrRefusal, exitOf,
    regNameHash, itemOwner, regOwner,
} from '../nft/_h';
import { legacyFees, g } from '../value/_lib';
import { transferBody } from '../../../wrappers/EmojiNft';
import { renewV2Body, pushTermBody } from '../../../wrappers/EmojiRegistrarV4';

const ITEM_MIN_STORAGE = 50_000_000n;

/** a forward_payload of `n` full cells, chained (what a marketplace "order blob" looks like) */
function bigPayload(n: number): Cell {
    let c = beginCell().storeUint(0, 1).endCell();
    for (let i = 0; i < n; i++) {
        const b = beginCell();
        b.storeBuffer(Buffer.alloc(126, 0xab));      // 1008 bits
        b.storeRef(c);
        c = b.endCell();
    }
    return c;
}

describe('R16-1/NFT independent — who is harmed, and is it recoverable?', () => {
    it('I+J. seller sets the payload; BUYER receives the starved item', async () => {
        const s = await deployStack({ fund: '50' });
        legacyFees(s.bc);
        await wire(s);
        const seller = await s.bc.treasury('seller');
        const buyer = await s.bc.treasury('buyer');
        const h = await register(s, '🦄🐉', 2, seller);
        const it0 = item(s, h);
        console.log(`[I] item balance at mint: ${g(await balOf(s, it0))}`);

        // seller transfers to the buyer with a deliberately fat forward_payload.
        // Find the largest payload the transfer still SUCCEEDS with (a failed
        // action phase reverts, so the interesting case is a successful transfer).
        let best = -1, bestBal = 0n;
        for (const n of [0, 100, 200, 250, 270]) {
            const s2 = await deployStack({ fund: '50' });
            legacyFees(s2.bc);
            await wire(s2);
            const sel = await s2.bc.treasury('seller');
            const buy = await s2.bc.treasury('buyer');
            const hh = await register(s2, '🦄🐉', 2, sel);
            const res = await sel.send({
                to: item(s2, hh), value: GRAM('0.21') + 1n,   // the exact minimum the item accepts
                body: transferBody({ newOwner: buy.address, responseDestination: sel.address,
                    forwardTonAmount: 1n, forwardPayload: n === 0 ? beginCell().storeUint(0,1).endCell() : bigPayload(n) }),
            });
            const ex = exitOf(res, item(s2, hh));
            const t: any = res.transactions.find((x: any) => x.address?.toString(16).padStart(64,'0') === item(s2, hh).hash.toString('hex'));
            const ok = t?.description?.actionPhase?.success;
            const bal = await balOf(s2, item(s2, hh));
            const newOwner = await itemOwner(s2, hh);
            const moved = newOwner?.equals(buy.address) ?? false;
            console.log(`[J] payload ${String(n).padStart(3)} cells: exit=${ex} actionOK=${ok} moved=${moved} `
                + `item balance ${g(bal)} (floor ${g(ITEM_MIN_STORAGE)})`);
            if (moved && bal < (bestBal || 10n ** 18n)) { best = n; bestBal = bal; }
        }
        console.log(`[J] worst SUCCESSFUL transfer: ${best} cells -> item left with ${g(bestBal)} GRAM`);
        expect(best).toBeGreaterThan(0);
    }, 600000);

});
