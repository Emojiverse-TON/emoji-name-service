// P1 — establish the ground facts before attacking the claim.
//   1. what the sandbox charges for a masterchain-destined message, and what
//      mainnet actually charges (param 24), since R11's fee patch — `legacyFees`
//      since R23 — touches only params 21/25 (basechain).
//   2. the REAL per-outbid-cycle solvency cost, basechain vs masterchain,
//      measured with REAL treasuries that hold and spend their own funds.
//
// R23 — P1.0 IS NOW THE CHEAPEST DEMONSTRATION IN THE REPO THAT THE FIX WORKED.
//
// It already printed "sandbox lump=X -> mainnet lump=Y" for both params, and the
// numbers it printed said the sandbox row and the patched row differed by 6x on
// param 25 and NOT AT ALL on param 24. That was the finding, sitting in a console
// log, for four months: param 24 was untouched by the 2026-04-29 cut, so the
// "mainnet" patch for it is a no-op, while param 25's "mainnet" was mainnet's
// PREVIOUS schedule. The assertions below are against the imported schedule
// rather than against re-typed literals, so the two can no longer disagree.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, toNano } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import { deployStack, sigUntil, regNameHash, uriSuffixCell, ATT_PURPOSE } from '../../../tests/_fixture';
import { signAttestationV2, startAuctionBody, placeBidBody } from '../../../wrappers/EmojiRegistrarV4';
import { legacyFees, mainnetMasterchainFwd, fwdPrices, phases, bal, getInt, g } from './_rig';
import { MAINNET_LIVE, MAINNET_LEGACY_6X, MASTERCHAIN_FWD } from '../../../tests/_chainfees';

const H24 = 86400;

describe('P1 · ground facts', () => {
    it('P1.0 sandbox vs mainnet msg_forward_prices', async () => {
        const bc = await Blockchain.create();
        const before24 = fwdPrices(bc, 24), before25 = fwdPrices(bc, 25);
        legacyFees(bc);
        const after25 = fwdPrices(bc, 25);
        mainnetMasterchainFwd(bc);
        const after24 = fwdPrices(bc, 24);
        console.log(`\n[P1.0] param 25 (basechain)   sandbox lump=${before25.lump} bit=${before25.bit} -> legacy lump=${after25.lump} bit=${after25.bit}`);
        console.log(`[P1.0] param 24 (masterchain) sandbox lump=${before24.lump} bit=${before24.bit} -> mainnet lump=${after24.lump} bit=${after24.bit}`);
        expect(after25.lump).toBe(MAINNET_LEGACY_6X.fwd.lump);
        expect(after24.lump).toBe(MASTERCHAIN_FWD.lump);
        // R23: the sandbox's own basechain row is the LIVE mainnet row, so the
        // "before" column here is not a toy — it is what the chain charges today,
        // and the 6x step to the "legacy" column is the config change of
        // 2026-04-29. Masterchain never moved, so the param-24 columns match.
        expect(before25.lump).toBe(MAINNET_LIVE.fwd.lump);
        expect(before24.lump).toBe(MASTERCHAIN_FWD.lump);
    });

    // one lot, N outbid cycles, measure d(balance - escrow) per cycle
    async function cycleCost(opts: { mcBidders: boolean; patch24: boolean }) {
        const s = await deployStack({ fund: '50' });
        legacyFees(s.bc);
        if (opts.patch24) mainnetMasterchainFwd(s.bc);
        const NAME = '\u{1F984}';                     // unicorn, a single -> auction-only
        const h = regNameHash(NAME);
        const r0 = await s.admin.send({ to: s.registrar, value: toNano('0.5'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
            name: NAME, content: uriSuffixCell(NAME),
            signature: signAttestationV2(h, 1, uriSuffixCell(NAME), s.signer.secretKey,
                                         sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        expect(phases(r0, s.registrar).exit).toBe(0);

        // REAL wallets, funded, that actually pay for what they send
        const wc = opts.mcBidders ? -1 : 0;
        const a = await s.bc.treasury('bidA', { workchain: wc, balance: toNano('2000000') });
        const b = await s.bc.treasury('bidB', { workchain: wc, balance: toNano('2000000') });
        expect(a.address.workChain).toBe(wc);

        const slack = async () => (await bal(s.bc, s.registrar))
                                - (await getInt(s.bc, s.registrar, 'totalEscrowedBids'));
        const costs: bigint[] = [];
        let prev = await slack();
        for (let i = 0; i < 10; i++) {
            const need = await getInt(s.bc, s.registrar, 'minNextBid', [h]);
            const who = i % 2 === 0 ? a : b;
            const res = await who.send({ to: s.registrar, value: need, body: placeBidBody(h) });
            expect(phases(res, s.registrar).exit, `bid ${i}`).toBe(0);
            const now = await slack();
            if (i > 0) costs.push(prev - now);     // cycle 0 has no outbid refund
            prev = now;
        }
        return costs;
    }

    it('P1.1 basechain outbid cycle cost at mainnet fees', async () => {
        const c = await cycleCost({ mcBidders: false, patch24: false });
        console.log(`\n[P1.1] basechain per-cycle solvency cost: ${c.map(g).join(', ')}`);
        console.log(`       median ${g(c.sort((x, y) => Number(x - y))[Math.floor(c.length / 2)])}`);
    });

    it('P1.2 masterchain outbid cycle cost, sandbox param 24', async () => {
        const c = await cycleCost({ mcBidders: true, patch24: false });
        console.log(`\n[P1.2] masterchain (sandbox p24) per-cycle: ${c.map(g).join(', ')}`);
    });

    it('P1.3 masterchain outbid cycle cost, REAL mainnet param 24', async () => {
        const c = await cycleCost({ mcBidders: true, patch24: true });
        console.log(`\n[P1.3] masterchain (mainnet p24) per-cycle: ${c.map(g).join(', ')}`);
    });
});
