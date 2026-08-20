// R20 — THE ACCEPTANCE CRITERIA, ALL SIX, MEASURED IN ONE PLACE.
//
// R19 closed with a conformance matrix that said the contracts were standards-
// correct and unusable from the two wallets that hold the TON retail market.
// This file is the answer, and it is deliberately NOT a re-derivation of the
// findings — every row here is one hardcoded constant lifted from wallet source
// and sent at a real contract:
//
//   1. Tonkeeper transfer @ nftTransferBase 0.05        -> exit 0
//   2. MyTonWallet transfer @ NFT_TRANSFER_AMOUNT 0.1   -> exit 0
//   3. Tonkeeper encodeNftLink @ nftLinkAmount 0.02     -> record WRITTEN
//   4. MyTonWallet changeDnsWallet @ TON_GAS.changeDns 0.015 -> record WRITTEN
//   5. MyTonWallet delete                               -> record GONE
//   6. GetGems listing leg at a wallet's amount         -> item in the sale contract
//
//   + R17-10 rent solvency still holds. That one is the tension: criteria 3-6
//     are satisfied by having LESS money in the item's way, and R17-10 exists
//     because an item with too little money FREEZES inside a term it was sold
//     for. Both are asserted here, on the same item, in the same run, so the
//     trade cannot be made quietly in one direction.
import { describe, it, expect, beforeAll } from 'vitest';
import { beginCell, Cell, Address } from '@ton/core';
import { readFileSync } from 'fs';
import {
    W20, worldWithResolvers, buyName, TONKEEPER, MYTONWALLET, GETGEMS,
    tkTransfer, changeDnsRecord, walletRecord, siteRecord, GRAM, gm, bal,
    exitOf, itemOwner, recordCount, catOf, dnsresolve, CAT_WALLET, CAT_SITE,
    abortedOurs, skippedActions,
} from './_w20';

/** GetGems nft-fixprice-sale-v3's transfer body, byte for byte. */
const getgemsTransfer = (to: Address) => beginCell()
    .storeUint(0x5fcc3d14, 32).storeUint(0n, 64)
    .storeAddress(to).storeAddress(to)
    .storeBit(false).storeCoins(0n).storeBit(false)
    .endCell();

/** ITEM_FULL_RENT, mirrored from contracts/emoji_nft_item.tolk. */
const ITEM_FULL_RENT = 480_000_000n;   // R22-1, was 0.36

describe('W1 — the six acceptance criteria', () => {
    let w: W20;
    let alice: any, bob: any, sale: any;

    beforeAll(async () => {
        w = await worldWithResolvers(0);
        alice = await w.bc.treasury('w1alice');
        bob = await w.bc.treasury('w1bob');
        sale = await w.bc.treasury('w1getgems');
    }, 900000);

    it('1+2 — a TRANSFER at each wallet\'s own hardcoded amount', async () => {
        console.log('');
        for (const [who, amount] of [
            ['Tonkeeper  nftTransferBase', TONKEEPER.transfer],
            ['MyTonWallet NFT_TRANSFER_AMOUNT', MYTONWALLET.transfer],
        ] as const) {
            const { item } = await buyName(w, who.startsWith('Tonkeeper') ? '\u{1F680}\u{1F319}'
                                                                          : '\u{1F3AF}\u{1F3A8}', 2, alice);
            const r = await alice.send({ to: item, value: amount,
                body: tkTransfer(bob.address, alice.address, TONKEEPER.fwd, null) });
            const owner = await itemOwner(w.bc, item);
            console.log(`  ${who.padEnd(34)} ${gm(amount)}  exit ${exitOf(r, item)}  `
                      + `owner moved ${owner!.equals(bob.address)}  item left holding ${gm(await bal(w.bc, item))}`);
            expect(exitOf(r, item)).toBe(0);
            expect(owner!.equals(bob.address)).toBe(true);
            // nothing of OURS aborted — the 1-nanoton notification to a wallet
            // aborts at the RECIPIENT by construction, which is the wallet's own
            // constant and not a property of this item (see abortedOurs).
            expect(abortedOurs(r, [item, w.collection, w.registrar])).toEqual([]);
            expect(skippedActions(r)).toEqual([]);
            // and the REGISTRY followed, which is the half a wallet cannot see:
            // the item relays SyncOwner -> collection -> registrar out of the
            // same 0.05, and R20-1 cut NOTIFY_VALUE 0.16 -> 0.02 to make that
            // fit. If the relay were underfunded the transfer would still look
            // fine here and the name would still resolve to the SELLER.
            const idx = BigInt((await w.bc.runGetMethod(item, 'get_nft_data')).stack[1].value);
            const reg = (await w.bc.runGetMethod(w.registrar, 'ownerOf',
                [{ type: 'int', value: idx } as any])).stackReader.readAddressOpt();
            expect(reg!.equals(bob.address)).toBe(true);
        }
    });

    it('3 — Tonkeeper encodeNftLink at nftLinkAmount 0.02 writes the wallet record', async () => {
        const { item } = await buyName(w, '\u{1F984}\u{1F438}', 2, alice);
        // sold on, so the item is in the state a real holder's is: bought from
        // someone else, at a wallet's transfer amount
        await alice.send({ to: item, value: TONKEEPER.transfer,
            body: tkTransfer(bob.address, alice.address, TONKEEPER.fwd, null) });
        const r = await bob.send({ to: item, value: TONKEEPER.link,
            body: changeDnsRecord(CAT_WALLET, walletRecord(bob.address)) });
        const got = await dnsresolve(w.bc, item, Buffer.from([0]), CAT_WALLET);
        console.log(`\n  encodeNftLink @ ${gm(TONKEEPER.link)} -> exit ${exitOf(r, item)}, `
                  + `dnsresolve kind ${got.kind}, recordCount ${await recordCount(w.bc, item)}`);
        expect(exitOf(r, item)).toBe(0);
        expect(got.kind).toBe('VmStkCell');
        // the record round-trips as the TEP-81 shape a wallet parses
        const rs = got.cell!.beginParse();
        expect(rs.loadUint(16)).toBe(0x9fd3);
        expect(rs.loadAddress().equals(bob.address)).toBe(true);
    });

    it('4+5 — MyTonWallet changeDnsWallet at 0.015 writes it, and delete removes it', async () => {
        const { item } = await buyName(w, '\u{1F98A}\u{1F43B}', 2, alice);
        await alice.send({ to: item, value: MYTONWALLET.transfer,
            body: tkTransfer(bob.address, alice.address, MYTONWALLET.fwd, null) });

        const w1 = await bob.send({ to: item, value: MYTONWALLET.changeDns,
            body: changeDnsRecord(CAT_WALLET, walletRecord(bob.address)) });
        expect(exitOf(w1, item)).toBe(0);
        expect((await dnsresolve(w.bc, item, Buffer.from([0]), CAT_WALLET)).kind).toBe('VmStkCell');
        console.log(`\n  changeDnsWallet @ ${gm(MYTONWALLET.changeDns)} -> exit ${exitOf(w1, item)}, `
                  + `recordCount ${await recordCount(w.bc, item)}`);

        // buildDeleteDnsRecordMessage: same body with NO ref
        const d = await bob.send({ to: item, value: MYTONWALLET.changeDns,
            body: changeDnsRecord(CAT_WALLET, null) });
        const gone = await dnsresolve(w.bc, item, Buffer.from([0]), CAT_WALLET);
        console.log(`  delete           @ ${gm(MYTONWALLET.changeDns)} -> exit ${exitOf(d, item)}, `
                  + `dnsresolve kind ${gone.kind}, recordCount ${await recordCount(w.bc, item)}`);
        expect(exitOf(d, item)).toBe(0);
        expect(gone.kind).toBe('VmStkNull');
        expect(await recordCount(w.bc, item)).toBe(0);
    });

    it('6 — the GetGems listing leg, sent by the SELLER\'S WALLET at the wallet\'s amount', async () => {
        const { item } = await buyName(w, '\u{1F419}\u{1F41A}', 2, alice);
        const list = await alice.send({ to: item, value: TONKEEPER.transfer,
            body: getgemsTransfer(sale.address) });
        console.log(`\n  listing leg @ Tonkeeper's ${gm(TONKEEPER.transfer)} -> exit ${exitOf(list, item)}`);
        expect(exitOf(list, item)).toBe(0);
        expect((await itemOwner(w.bc, item))!.equals(sale.address)).toBe(true);
        // and the sale contract's own legs, which carry ~1 GRAM
        const buyer = await w.bc.treasury('w1buyer');
        const buy = await sale.send({ to: item, value: GETGEMS.saleLeg,
            body: beginCell().storeUint(0x5fcc3d14, 32).storeUint(0n, 64)
                .storeAddress(buyer.address).storeAddress(buyer.address)
                .storeBit(false).storeCoins(30_000_000n).storeBit(false).endCell() });
        console.log(`  purchase leg @ the sale contract's ${gm(GETGEMS.saleLeg)} -> exit ${exitOf(buy, item)}`);
        expect(exitOf(buy, item)).toBe(0);
        expect((await itemOwner(w.bc, item))!.equals(buyer.address)).toBe(true);
        // the buyer can immediately link, which is the whole funnel
        const link = await buyer.send({ to: item, value: MYTONWALLET.changeDns,
            body: changeDnsRecord(CAT_WALLET, walletRecord(buyer.address)) });
        expect(exitOf(link, item)).toBe(0);
        console.log(`  buyer links @ ${gm(MYTONWALLET.changeDns)} -> exit ${exitOf(link, item)}`);
    });

    it('R17-10 — and the item that did all of that is STILL solvent for its whole term', async () => {
        // THE TENSION, MEASURED RATHER THAN ASSERTED AWAY. Criteria 3-6 are
        // satisfied by lowering what the item demands of the sender; R17-10
        // exists because an item holding too little FREEZES inside a term this
        // contract sells for up to ten years, and a frozen item is a name whose
        // get_nft_data throws while the registrar still reports it live.
        //
        // They are reconciled by moving the money, not removing it: the mint
        // prepays ITEM_FULL_RENT and AskTransfer's reserve carries it across
        // every sale. So the item below has been transferred at a wallet's
        // amount, written to at a wallet's amount, and is still holding its
        // full ten-year budget.
        const { item } = await buyName(w, '\u{1F41D}\u{1F41E}', 2, alice);
        const afterMint = await bal(w.bc, item);
        await alice.send({ to: item, value: TONKEEPER.transfer,
            body: tkTransfer(bob.address, alice.address, TONKEEPER.fwd, null) });
        const afterSale = await bal(w.bc, item);
        await bob.send({ to: item, value: MYTONWALLET.changeDns,
            body: changeDnsRecord(CAT_WALLET, walletRecord(bob.address)) });
        await bob.send({ to: item, value: MYTONWALLET.changeDns,
            body: changeDnsRecord(CAT_SITE, siteRecord(Buffer.alloc(32, 7))) });
        const afterWrites = await bal(w.bc, item);
        console.log(`\n  mint ${gm(afterMint)} -> sale @0.05 ${gm(afterSale)} -> two records @0.015 ${gm(afterWrites)}`);
        console.log(`  ITEM_FULL_RENT = ${gm(ITEM_FULL_RENT)} (0.05 floor + 8 * 0.035 record rent,`);
        console.log(`  raised 0.33 -> 0.36 in R20-5b for R20-6's 3-cell URI and R20-7's label cell,`);
        console.log(`  then 0.36 -> 0.48 in R22-1 for R21's item-code growth and the true worst case)`);
        expect(afterMint).toBeGreaterThanOrEqual(ITEM_FULL_RENT);
        expect(afterSale).toBeGreaterThanOrEqual(ITEM_FULL_RENT);
        // the writes cost gas, not rent — a couple of thousandths, not 0.035 each
        expect(afterWrites).toBeGreaterThan(ITEM_FULL_RENT - GRAM('0.01'));
        expect(await recordCount(w.bc, item)).toBe(2);
        console.log(`  the freeze-horizon arithmetic on the pessimistic param-18 row is measured`);
        console.log(`  in audit/round20/item/M1_mint_funding_and_rent.spec.ts: 11.80 years at this`);
        console.log(`  balance with EIGHT maximal records on the worst name, against a 10-year`);
        console.log(`  MAX_TOTAL_TERM — i.e. the R22-1 pin's 10 y x 1.10, with 18.0% to spare.`);
    });

    // =======================================================================
    // R22-3. THE WALLET FLOOR HAD NO MARGIN ASSERTION — ONLY A PASS/FAIL AT ONE
    // POINT, AND THE POINT WAS 25% AWAY FROM THE CLIFF.
    //
    // Everything above measures "Tonkeeper's 0.05 works". None of it measures
    // HOW CLOSE 0.05 is to the value below which it stops working, which is the
    // number that decides whether the next round can afford to raise
    // `NOTIFY_VALUE` or `MIN_TRANSFER_GAS` — and R20-1 lowered both precisely
    // because the previous floor (0.21) had sailed past the wallets unnoticed.
    // Same class as ITEM_FULL_RENT: a constant sized against a measured artifact
    // (a third party's hardcoded amount) with nothing watching the gap.
    //
    // The floor is PARSED OUT OF THE CONTRACT rather than mirrored, so this
    // cannot pass while disagreeing with the thing it guards — the technique
    // verify-scan.mjs already uses for the byte scan.
    // =======================================================================
    it('R22-3 — the item\'s transfer floor keeps a stated margin under the TIGHTEST wallet amount', async () => {
        const src = readFileSync('contracts/emoji_nft_item.tolk', 'utf8');
        const constOf = (name: string) => {
            const m = src.match(new RegExp(`const ${name} = (\\d+);`));
            if (!m) throw new Error(`R22-3: could not parse ${name} out of the item contract. `
                + `If it was renamed, FIX THIS PARSE — do not delete the assertion.`);
            return BigInt(m[1]);
        };
        const floor = constOf('NOTIFY_VALUE') + constOf('MIN_TRANSFER_GAS');
        const tightest = TONKEEPER.transfer < MYTONWALLET.transfer ? TONKEEPER.transfer : MYTONWALLET.transfer;
        const margin = Number(tightest) / Number(floor);
        console.log(`\n  asserted transfer floor  NOTIFY_VALUE + MIN_TRANSFER_GAS = ${gm(floor)}`);
        console.log(`  Tonkeeper  nftTransferBase      ${gm(TONKEEPER.transfer)}  `
                  + `${((Number(TONKEEPER.transfer) / Number(floor) - 1) * 100).toFixed(1)}% over the floor`);
        console.log(`  MyTonWallet NFT_TRANSFER_AMOUNT ${gm(MYTONWALLET.transfer)}  `
                  + `${((Number(MYTONWALLET.transfer) / Number(floor) - 1) * 100).toFixed(1)}% over the floor`);
        // 1.25x: the tightest wallet amount is Tonkeeper's 0.05 against a 0.04
        // floor. Raising either constant by more than a fifth silently locks
        // Tonkeeper out of every transfer, which is exactly the state R19/T7
        // found the contracts in and R20-1 fixed. Neither amount is ours to
        // change, so the margin can only be defended from this side.
        expect(margin, `the item's transfer floor (${gm(floor)}) is within 25% of the tightest `
            + `wallet's hardcoded amount (${gm(tightest)}). Raising NOTIFY_VALUE or MIN_TRANSFER_GAS `
            + `any further locks that wallet out of transfers entirely — R19/T7's finding. `
            + `Re-measure against the wallets before moving either constant.`)
            .toBeGreaterThanOrEqual(1.25);
        // and the floor is REAL: one nanoton under it, the transfer is refused
        // and ownership does not move (so the margin above is a margin over a
        // cliff, not over a soft edge).
        const { item } = await buyName(w, '\u{1F984}\u{1F308}', 2, alice);
        const under = await alice.send({ to: item, value: floor - 1n,
            body: tkTransfer(bob.address, alice.address, TONKEEPER.fwd, null) });
        console.log(`  one nanoton under the floor      ${gm(floor - 1n)}  `
                  + `exit ${exitOf(under, item)} and ownership does NOT move`);
        expect(exitOf(under, item)).toBe(412);
        expect((await itemOwner(w.bc, item))!.equals(alice.address)).toBe(true);
    });
});
