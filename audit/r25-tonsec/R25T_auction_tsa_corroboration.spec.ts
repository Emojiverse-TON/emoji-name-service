// ===========================================================================
// R25-TONSEC · A. THE FOUR AUCTION EXECUTIONS TSA REACHED, REPRODUCED ON CHAIN
// ===========================================================================
// TSA v0.5.3 reached the auction subsystem for the first time this round (see
// AUDIT_R25_TONSEC.md §"TSA coverage"). references/validation.md requires that
// anything symbolic analysis says be shown to be real chain behaviour, so each
// test below is the concrete twin of one symbolic execution, and the comment
// quotes the fetched values TSA produced.
//
//   run:  npx vitest run --config audit/r25-tonsec/vitest.config.ts
import { describe, it, expect } from 'vitest';
import { rig, start, bid, settle, cancel, getNum, valueTo, exitTo, balanceOf,
         regNameHash, toNano, cancelAuctionBody, adminMintBody, uriSuffixCell,
         nameCell, sigFor, ATT_PURPOSE } from '../round25/_a';

const LOT = '🚀';
const D = 86400;
const UNBID_RECLAIM_WINDOW = 2592000;   // contracts/emoji_registrar_v4.tolk:246

describe('R25-TONSEC A — auction executions TSA reached, reproduced concretely', () => {

    // TSA a1bc-firstbid-cov: escrow_before 0 -> escrow_after 8796.093022208 GRAM,
    // out_total 0, message_count 0, liveLots 1 -> 1.
    it('A1. first bid: the ledger moves from 0 to exactly the bid, nothing is sent', async () => {
        const r = await rig({ deployValue: '5' });
        const alice = await r.bc.treasury('alice', { balance: toNano('100000') });
        await start(r, LOT, toNano('300'), D);
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(0n);
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(1n);

        const res = await bid(r, alice, LOT, toNano('300'));
        expect(exitTo(res, r.reg)).toBe(0);
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(toNano('300'));
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(1n);
        // no outbid leader existed, so the contract sent nothing
        expect(valueTo(res, alice.address)).toBe(0n);
    });

    // TSA a1c-accepted-cov: escrow_before 500 GRAM, initial_value 8796.09 GRAM,
    // out_total 500 GRAM (exactly the released escrow), message_count 1,
    // escrow_after == the new bid, liveLots 1 -> 1.
    it('A2. outbid: escrow becomes the NEW bid and the old leader is made whole', async () => {
        const r = await rig({ deployValue: '5' });
        const alice = await r.bc.treasury('alice', { balance: toNano('100000') });
        const bob = await r.bc.treasury('bob', { balance: toNano('100000') });
        await start(r, LOT, toNano('300'), D);
        await bid(r, alice, LOT, toNano('500'));
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(toNano('500'));

        const res = await bid(r, bob, LOT, toNano('600'));
        expect(exitTo(res, r.reg)).toBe(0);
        // the ledger is the new bid, not a delta and not a sum
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(toNano('600'));
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(1n);
        // F-3: PAY_FEES_SEPARATELY, so the outbid leader gets the WHOLE 500 back
        expect(valueTo(res, alice.address)).toBe(toNano('500'));
    });

    // TSA a2c-settle-cov: escrow 500 GRAM -> 0, liveLots 1 -> 0, isRegistered -1,
    // out_total 0.512 GRAM over 2 messages (MintFwd 0.5 + SyncNameOwnerFwd 0.012)
    // -- with no collection and no resolver wired here, that fan-out is absent
    // and the hammer books the whole bid as revenue.
    it('A3. settle: the lot leaves the map, the escrow ledger goes to zero, the name is issued', async () => {
        const r = await rig({ deployValue: '5' });
        const alice = await r.bc.treasury('alice', { balance: toNano('100000') });
        const bot = await r.bc.treasury('bot', { balance: toNano('100') });
        await start(r, LOT, toNano('300'), D);
        await bid(r, alice, LOT, toNano('500'));
        r.bc.now = (r.bc.now as number) + D + 7200;

        const res = await settle(r, bot, LOT);
        expect(exitTo(res, r.reg)).toBe(0);
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(0n);
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(0n);
        expect(await getNum(r.bc, r.reg, 'isRegistered', [{ type: 'int', value: regNameHash(LOT) }]))
            .toBe(-1n);
        // the registrar keeps the hammer: it must still cover its own floor
        expect(await balanceOf(r.bc, r.reg) > toNano('499')).toBe(true);
    });

    // TSA a3-cancel (both c4 shapes, 0 results): CancelAuction must NEVER move the
    // escrow ledger, and must never remove a lot that holds a bid -- for ANY
    // sender, admin included.
    it('A4. a lot holding a bid cannot be cancelled by a stranger OR by the admin', async () => {
        const r = await rig({ deployValue: '5' });
        const alice = await r.bc.treasury('alice', { balance: toNano('100000') });
        const mallory = await r.bc.treasury('mallory', { balance: toNano('100') });
        await start(r, LOT, toNano('300'), D);
        await bid(r, alice, LOT, toNano('500'));

        const stranger = await cancel(r, mallory, LOT);
        expect(exitTo(stranger, r.reg)).toBe(431);                 // ERR_AUCTION_LIVE
        expect(valueTo(stranger, mallory.address) > toNano('0.29')).toBe(true);

        // ...and the same 30 days later, when the unbid reclaim window would be open
        r.bc.now = (r.bc.now as number) + UNBID_RECLAIM_WINDOW + 1;
        const late = await cancel(r, mallory, LOT);
        expect(exitTo(late, r.reg)).toBe(431);

        const byAdmin = await r.admin.send({
            to: r.reg, value: toNano('0.3'), body: cancelAuctionBody(regNameHash(LOT)) });
        expect(exitTo(byAdmin, r.reg)).toBe(431);                  // admin throws, not refunds

        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(toNano('500'));
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(1n);
    });

    // TSA a3g-unbidonly: liveLots 1 -> 0, escrow 0 -> 0, out_total 0,
    // message_count 0 -- the R24-6 permissionless reclaim, which needed a c4
    // whose ONLY lot is unbid before TSA could reach it at all.
    it('A5. R24-6 reclaim: refused before the window, permissionless after it', async () => {
        const r = await rig({ deployValue: '5' });
        const keeper = await r.bc.treasury('keeper', { balance: toNano('100') });
        await start(r, LOT, toNano('300'), D);

        const early = await cancel(r, keeper, LOT);
        expect(exitTo(early, r.reg)).toBe(483);                    // ERR_AUCTION_NOT_STALE
        expect(valueTo(early, keeper.address) > toNano('0.29')).toBe(true);
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(1n);

        r.bc.now = (r.bc.now as number) + UNBID_RECLAIM_WINDOW + 1;
        const late = await cancel(r, keeper, LOT);
        expect(exitTo(late, r.reg)).toBe(0);
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(0n);
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(0n);
        // the reclaimer is NOT paid a bounty and is NOT refunded -- R24-6 says so
        // explicitly ("there is nothing to steal, so there is nothing to pay for").
        expect(valueTo(late, keeper.address)).toBe(0n);
    });
});
