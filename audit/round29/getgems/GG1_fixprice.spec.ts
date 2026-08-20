/**
 * R29/GG-1 — OUR ITEM AGAINST GETGEMS' REAL PRODUCTION BYTECODE.
 *
 * Not a stand-in treasury: the actual code cells from getgems-io/nft-contracts
 * @2727ec0d, hash-verified against the hashes that repo's readme publishes as
 * "actual sale contracts supported by getgems.io".
 *
 *   nft-fixprice-sale-v3r3  24221FA5…CFA1EB4D
 *   nft-fixprice-sale-v4r1  6B95A641…FB1FEB86
 *
 * R19/T8 read the DEPRECATED nft-fixprice-sale-v3.fc and recorded
 * `min_gas_amount = 1 TON`. Both CURRENT contracts use 0.1 TON. This file
 * re-measures every leg at the real number.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell, contractAddress, toNano, TupleReader } from '@ton/core';
import { internal } from '@ton/sandbox';
import { build19, C19, GRAM, YEAR, GRACE } from '../../round19/conformance/_c19';
import { applyFeeSchedule, MAINNET_LIVE } from '../../../tests/_chainfees';
import { V3R3_CODE_B64, V4R1_CODE_B64 } from './_ggcode';

const log = (s = '') => console.log('  ' + s);
const g = (n: bigint | number) => (Number(n) / 1e9).toFixed(6);

const OP_TRANSFER = 0x5fcc3d14;
const OP_OWNERSHIP_ASSIGNED = 0x05138d91;

// getgems readme.md: "For sale contracts — marketplace royalty: 5%,
// marketplaceFeeAddress EQCjk1hh…GEMS, marketplaceAddress EQBYTuYb…GEMS"
const GG_MARKETPLACE = Address.parse('EQBYTuYbLf8INxFtD8tQeNk5ZLy-nAX9ahQbG_yl1qQ-GEMS');
const GG_FEE_ADDR = Address.parse('EQCjk1hh952vWaE9bRguFkAhDAL5jj3xj9p0uPWrFBq_GEMS');

let c: C19;
beforeAll(async () => { c = await build19(); applyFeeSchedule(c.bc, MAINNET_LIVE); }, 900_000);

/** v3r3 storage, exactly buildNftFixPriceSaleV3R3DataCell. */
function v3r3Data(p: {
    nft: Address; owner: Address | null; fullPrice: bigint;
    mpFee: bigint; royaltyAddr: Address; royaltyAmount: bigint; createdAt: number;
}) {
    const fees = beginCell()
        .storeAddress(GG_FEE_ADDR).storeCoins(p.mpFee)
        .storeAddress(p.royaltyAddr).storeCoins(p.royaltyAmount)
        .endCell();
    return beginCell()
        .storeUint(0, 1)                    // is_complete
        .storeUint(p.createdAt, 32)
        .storeAddress(GG_MARKETPLACE)
        .storeAddress(p.nft)
        .storeAddress(p.owner)              // null -> addr_none, "not initialized"
        .storeCoins(p.fullPrice)
        .storeRef(fees)
        .storeUint(0, 32)                   // sold_at
        .storeUint(0, 64)                   // query_id
        .endCell();
}

/** v4r1 storage, exactly NftFixPriceSaleV4.data.ts / storage.tlb. */
function v4r1Data(p: {
    nft: Address; owner: Address | null; fullPrice: bigint;
    feePct: number; royaltyPct: number; royaltyAddr: Address; createdAt: number;
}) {
    const staticData = beginCell()
        .storeAddress(GG_FEE_ADDR)
        .storeAddress(p.royaltyAddr)
        .storeUint(p.feePct, 17)            // fee percent * 100k
        .storeUint(p.royaltyPct, 17)        // royalty percent * 100k
        .storeAddress(p.nft)
        .storeUint(p.createdAt, 32)
        .endCell();
    return beginCell()
        .storeUint(0, 1)                    // is_complete
        .storeAddress(GG_MARKETPLACE)
        .storeAddress(p.owner)
        .storeCoins(p.fullPrice)
        .storeUint(0, 32)                   // sold_at
        .storeUint(0, 64)                   // query_id
        .storeRef(staticData)
        .storeMaybeRef(null)                // jetton_price_dict
        .storeUint(0, 1)                    // key_exists = 0 (data_tail)
        .endCell();
}

/** The listing leg a seller's wallet sends: transfer NFT -> sale contract. */
const listBody = (sale: Address, seller: Address, fwd: bigint) => beginCell()
    .storeUint(OP_TRANSFER, 32).storeUint(0n, 64)
    .storeAddress(sale)          // new_owner  = the sale contract
    .storeAddress(seller)        // response_destination
    .storeBit(false)             // no custom_payload
    .storeCoins(fwd)             // forward amount -> triggers ownership_assigned
    .storeBit(false)             // empty forward_payload, 1 bit
    .endCell();

async function deploySale(code: Cell, data: Cell, fund: bigint) {
    const addr = contractAddress(0, { code, data });
    await c.bc.sendMessage(internal({
        from: c.admin.address, to: addr, value: fund,
        body: beginCell().endCell(), stateInit: { code, data },
    }));
    return addr;
}

const bal = async (a: Address) => (await c.bc.getContract(a)).balance;
const nftData = async (a: Address) => {
    const r = await c.bc.runGetMethod(a, 'get_nft_data');
    const t = new TupleReader(r.stack as any);
    return { init: t.readNumber(), index: t.readBigNumber(), col: t.readAddress(), owner: t.readAddressOpt() };
};

/** Find the transaction on `addr` inside a send result. */
const txOn = (res: any, addr: Address) =>
    res.transactions.filter((t: any) => t.inMessage?.info?.dest?.equals?.(addr));

const J = (o: any) => JSON.stringify(o, (_k, v) =>
    typeof v === 'bigint' ? (Number(v) / 1e9).toFixed(6) : v);

function describeTx(t: any) {
    const d = t.description;
    const cp = d.computePhase;
    return {
        exit: cp?.exitCode ?? null,
        aborted: !!d.aborted,
        actionCode: d.actionPhase?.resultCode ?? null,
        inValue: t.inMessage?.info?.value?.coins ?? 0n,
        // eslint-disable-next-line
        bounced: !!t.inMessage?.info?.bounced,
        outMsgs: t.outMessagesCount,
    };
}

describe('R29/GG-1 · fix-price v3r3, the contract getgems calls current', () => {
    it('full cycle: list -> buy at the real 0.1 min_gas -> item lands on the buyer', async () => {
        log();
        const st = c.states.minted;                  // 🚀🌙, live, owned by alice
        const price = GRAM('10');
        const mpFee = price * 5n / 100n;             // getgems 5%
        const royalty = price * 5n / 100n;           // ours, TEP-66 5/100
        const sale = await deploySale(
            Cell.fromBase64(V3R3_CODE_B64),
            v3r3Data({ nft: st.addr, owner: null, fullPrice: price, mpFee,
                       royaltyAddr: c.admin.address, royaltyAmount: royalty,
                       createdAt: c.bc.now! }),
            GRAM('0.05'));
        log(`sale contract ${sale.toString().slice(0, 12)}…  price 10  mpFee 0.5  royalty 0.5`);

        // ---- leg 1: seller lists. Value is the WALLET's, not getgems'.
        const before = await bal(st.addr);
        const list = await c.alice.send({ to: sale, value: 0n, body: beginCell().endCell() })
            .catch(() => null);   // no-op; keeps alice deployed
        const listRes = await c.alice.send({
            to: st.addr, value: GRAM('0.1'), body: listBody(sale, c.alice.address, GRAM('0.05')) });
        const lt = txOn(listRes, st.addr)[0];
        log(`LIST  item tx  ${J(describeTx(lt))}`);
        expect(describeTx(lt).exit).toBe(0);
        const afterList = await nftData(st.addr);
        log(`LIST  owner now = sale? ${afterList.owner?.equals(sale)}   item bal ${g(await bal(st.addr))} (was ${g(before)})`);
        expect(afterList.owner?.equals(sale)).toBe(true);

        // did the sale contract actually initialise (it needs ownership_assigned)?
        const saleTx = txOn(listRes, sale);
        log(`LIST  sale received ${saleTx.length} msg(s); first ${saleTx.length ? J(describeTx(saleTx[0])) : '—'}`);
        const sd = await c.bc.runGetMethod(sale, 'get_sale_data');
        const t0 = new TupleReader(sd.stack as any);
        t0.readBigNumber(); t0.readNumber(); t0.readNumber(); t0.readAddress(); t0.readAddress();
        const recordedOwner = t0.readAddressOpt();
        log(`LIST  sale.nft_owner_address = ${recordedOwner ? recordedOwner.toString().slice(0, 12) + '…' : 'ADDR_NONE (uninitialised!)'}`);
        expect(recordedOwner?.equals(c.alice.address)).toBe(true);

        // ---- leg 2: buyer buys at exactly full_price + min_gas_amount (0.1)
        const buyer = c.bob;
        const buyerBefore = await bal(buyer.address);
        const sellerBefore = await bal(c.alice.address);
        const royBefore = await bal(c.admin.address);
        const buy = await buyer.send({ to: sale, value: price + GRAM('0.1'), body: beginCell().endCell() });

        const saleBuyTx = txOn(buy, sale)[0];
        log(`BUY   sale tx  ${J(describeTx(saleBuyTx))}`);
        const itemBuyTx = txOn(buy, st.addr)[0];
        expect(itemBuyTx).toBeTruthy();
        const d = describeTx(itemBuyTx);
        log(`BUY   item tx  ${JSON.stringify({ ...d, inValue: g(d.inValue) })}`);
        log(`BUY   >>> VALUE REACHING OUR ITEM = ${g(d.inValue)} GRAM`);
        log(`BUY   >>> OUR FLOOR for this body  = ${g(GRAM('0.03') + GRAM('0.02') + GRAM('0.02'))} `
          + `(fwd 0.03 + NOTIFY 0.02 + MIN_TRANSFER_GAS 0.02)`);
        log(`BUY   >>> MARGIN = ${g(d.inValue - (GRAM('0.07')))} GRAM`);
        expect(d.exit).toBe(0);
        expect(d.aborted).toBe(false);

        const fin = await nftData(st.addr);
        log(`BUY   owner now = buyer? ${fin.owner?.equals(buyer.address)}   item bal ${g(await bal(st.addr))}`);
        expect(fin.owner?.equals(buyer.address)).toBe(true);
        log(`BUY   seller delta ${g((await bal(c.alice.address)) - sellerBefore)}   `
          + `royalty-dest delta ${g((await bal(c.admin.address)) - royBefore)}`);
        log(`BUY   buyer spent  ${g(buyerBefore - (await bal(buyer.address)))}`);
    });

    it('the margin: how far can the buy leg be squeezed before our item refuses?', async () => {
        log();
        // Drive the item directly with the EXACT body v3r3 emits, sweeping value.
        const st = c.states.transferred;    // 🎯🎨, owned by bob
        const body = beginCell()
            .storeUint(OP_TRANSFER, 32).storeUint(0n, 64)
            .storeAddress(c.stranger.address).storeAddress(c.stranger.address)
            .storeBit(false).storeCoins(GRAM('0.03')).storeBit(false)
            .endCell();
        let lastFail = 0n, firstOk = 0n;
        for (const v of ['0.060', '0.065', '0.069', '0.070', '0.071', '0.075', '0.080', '0.086', '0.100']) {
            const snap = c.bc.snapshot();
            const r = await c.bob.send({ to: st.addr, value: GRAM(v), body });
            const t = txOn(r, st.addr)[0];
            const dd = describeTx(t);
            log(`  value ${v}  exit ${dd.exit}  aborted ${dd.aborted}  action ${dd.actionCode}`);
            if (dd.exit === 0 && !dd.aborted) { if (firstOk === 0n) firstOk = GRAM(v); }
            else lastFail = GRAM(v);
            await c.bc.loadFrom(snap);
        }
        log(`  >>> v3r3 buy-leg body succeeds from ${g(firstOk)} GRAM up; last refusal ${g(lastFail)}`);
        expect(firstOk).toBeGreaterThan(0n);
    });

    it('cancel at exactly min_gas_amount 0.1 — the delisting leg', async () => {
        log();
        const st = c.states.permanent;      // 💫, permanent expiry, owned by alice
        const price = GRAM('5');
        const sale = await deploySale(
            Cell.fromBase64(V3R3_CODE_B64),
            v3r3Data({ nft: st.addr, owner: null, fullPrice: price, mpFee: price * 5n / 100n,
                       royaltyAddr: c.admin.address, royaltyAmount: price * 5n / 100n,
                       createdAt: c.bc.now! }),
            GRAM('0.05'));
        await c.alice.send({ to: st.addr, value: GRAM('0.1'),
                             body: listBody(sale, c.alice.address, GRAM('0.05')) });
        expect((await nftData(st.addr)).owner?.equals(sale)).toBe(true);

        // getgems' cancel is the text "cancel" as an op-0 comment
        const cancelBody = beginCell().storeUint(0, 32).storeStringTail('cancel').endCell();
        const res = await c.alice.send({ to: sale, value: GRAM('0.1'), body: cancelBody });
        const stx = txOn(res, sale)[0];
        log(`CANCEL sale tx ${J(describeTx(stx))}`);
        const itx = txOn(res, st.addr)[0];
        if (!itx) { log('CANCEL no message reached the item — sale refused'); }
        else {
            const dd = describeTx(itx);
            log(`CANCEL item tx ${JSON.stringify({ ...dd, inValue: g(dd.inValue) })}`);
            log(`CANCEL >>> value reaching item ${g(dd.inValue)}; floor for fwd=0 is 0.040000`);
            expect(dd.exit).toBe(0);
        }
        const fin = await nftData(st.addr);
        log(`CANCEL owner back to alice? ${fin.owner?.equals(c.alice.address)}`);
        expect(fin.owner?.equals(c.alice.address)).toBe(true);
    });
});

describe('R29/GG-2 · fix-price v4r1', () => {
    it('full cycle at v4r1 (forward amount = 1 nanoton, mode 130)', async () => {
        log();
        const st = c.states.reserved;   // 👑 — admin-held; reserved singles are non-transferable
        // reserved is deliberately non-transferable; use a live tradable one instead
        const target = c.states.adopted; // 🔥💎, alice
        const price = GRAM('20');
        const sale = await deploySale(
            Cell.fromBase64(V4R1_CODE_B64),
            v4r1Data({ nft: target.addr, owner: null, fullPrice: price,
                       feePct: 5000, royaltyPct: 5000,      // 5% each, x100k
                       royaltyAddr: c.admin.address, createdAt: c.bc.now! }),
            GRAM('0.05'));
        const listRes = await c.alice.send({
            to: target.addr, value: GRAM('0.1'), body: listBody(sale, c.alice.address, GRAM('0.05')) });
        const lt = describeTx(txOn(listRes, target.addr)[0]);
        log(`LIST item exit ${lt.exit} aborted ${lt.aborted}`);
        expect((await nftData(target.addr)).owner?.equals(sale)).toBe(true);

        const gd = await c.bc.runGetMethod(sale, 'get_fix_price_data_v4');
        const t = new TupleReader(gd.stack as any);
        t.readBigNumber(); t.readNumber(); t.readAddress(); t.readAddress();
        const owner = t.readAddressOpt();
        log(`LIST sale.nft_owner = ${owner ? owner.toString().slice(0, 12) + '…' : 'ADDR_NONE'}`);
        expect(owner?.equals(c.alice.address)).toBe(true);

        const buy = await c.bob.send({ to: sale, value: price + GRAM('0.1'),
                                       body: beginCell().storeUint(2, 32).storeUint(0n, 64).endCell() });
        const bt = txOn(buy, target.addr)[0];
        expect(bt).toBeTruthy();
        const dd = describeTx(bt);
        log(`BUY  item tx ${JSON.stringify({ ...dd, inValue: g(dd.inValue) })}`);
        log(`BUY  >>> VALUE REACHING OUR ITEM = ${g(dd.inValue)}; floor for fwd=1nano is 0.040000`);
        log(`BUY  >>> MARGIN = ${g(dd.inValue - GRAM('0.04'))}`);
        expect(dd.exit).toBe(0);
        expect((await nftData(target.addr)).owner?.equals(c.bob.address)).toBe(true);
    });
});

describe('R29/GG-3 · the escrow forfeiture hazard, measured', () => {
    it('a name listed on getgems that crosses expiry+GRACE while in escrow', async () => {
        log();
        const st = c.states.expired;   // 🌊🏝️ — 1h past term, grace hour 1, alice
        const price = GRAM('3');
        const sale = await deploySale(
            Cell.fromBase64(V3R3_CODE_B64),
            v3r3Data({ nft: st.addr, owner: null, fullPrice: price, mpFee: price * 5n / 100n,
                       royaltyAddr: c.admin.address, royaltyAmount: price * 5n / 100n,
                       createdAt: c.bc.now! }),
            GRAM('0.05'));
        const lr = await c.alice.send({ to: st.addr, value: GRAM('0.1'),
                                        body: listBody(sale, c.alice.address, GRAM('0.05')) });
        log(`LIST (in grace) item exit ${describeTx(txOn(lr, st.addr)[0]).exit}`);
        expect((await nftData(st.addr)).owner?.equals(sale)).toBe(true);

        // Now let the grace window close while the NFT sits in the sale contract.
        c.bc.now! += GRACE + 3600;
        log(`clock advanced ${GRACE + 3600}s — name is now past expiry+GRACE`);

        const sellerBefore = await bal(c.alice.address);
        const buyerBefore = await bal(c.bob.address);
        const buy = await c.bob.send({ to: sale, value: price + GRAM('0.1'), body: beginCell().endCell() });

        const stx = describeTx(txOn(buy, sale)[0]);
        log(`BUY  sale tx  exit ${stx.exit} aborted ${stx.aborted} outMsgs ${stx.outMsgs}`);
        const itxs = txOn(buy, st.addr);
        for (const t of itxs) {
            const dd = describeTx(t);
            log(`BUY  item tx  exit ${dd.exit} aborted ${dd.aborted} bounced ${dd.bounced} value ${g(dd.inValue)}`);
        }
        const fin = await nftData(st.addr);
        log(`AFTER  owner = ${fin.owner?.equals(sale) ? 'STILL THE SALE CONTRACT' :
                              fin.owner?.equals(c.bob.address) ? 'buyer' : 'other'}`);
        log(`AFTER  seller delta ${g((await bal(c.alice.address)) - sellerBefore)}  `
          + `buyer delta ${g((await bal(c.bob.address)) - buyerBefore)}`);
        log(`AFTER  sale contract balance ${g(await bal(sale))}  is_complete?`);
        const sd = await c.bc.runGetMethod(sale, 'get_sale_data');
        const tt = new TupleReader(sd.stack as any);
        tt.readBigNumber();
        log(`AFTER  sale.is_complete = ${tt.readNumber()}`);

        // And can the seller get it back?
        const cancelBody = beginCell().storeUint(0, 32).storeStringTail('cancel').endCell();
        const cx = await c.alice.send({ to: sale, value: GRAM('0.15'), body: cancelBody });
        const ctx = txOn(cx, sale)[0];
        log(`RESCUE cancel -> sale exit ${describeTx(ctx).exit} outMsgs ${describeTx(ctx).outMsgs}`);
        const citx = txOn(cx, st.addr)[0];
        log(`RESCUE cancel -> item ${citx ? J(describeTx(citx)) : 'no message'}`);
        const fin2 = await nftData(st.addr);
        log(`RESCUE owner now = ${fin2.owner?.equals(sale) ? 'STILL THE SALE CONTRACT' :
                                  fin2.owner?.equals(c.alice.address) ? 'alice (recovered)' : 'other'}`);
    });
});

describe('R29/GG-4 · what the marketplace reader sees', () => {
    it('get_nft_content, royalty, static data — the three calls a listing needs', async () => {
        log();
        const st = c.states.minted;
        const ind = (await c.bc.runGetMethod(st.addr, 'get_nft_data'));
        const t = new TupleReader(ind.stack as any);
        t.readNumber(); const index = t.readBigNumber(); const col = t.readAddress();
        t.readAddressOpt(); const individual = t.readCell();
        log(`item index (256-bit hash) = 0x${index.toString(16)}`);
        const nc = await c.bc.runGetMethod(col, 'get_nft_content',
            [{ type: 'int', value: index } as any, { type: 'cell', cell: individual } as any]);
        const content = (nc.stack[0] as any).cell as Cell;
        const cs = content.beginParse();
        const tag = cs.loadUint(8);
        const uri = cs.loadStringTail ? '' : '';
        // TEP-64 offchain: 0x01 then the URI as a snake string across the ref chain
        let s = cs.loadStringTail();
        log(`get_nft_content tag=0x${tag.toString(16).padStart(2, '0')}  uri="${s}"`);
        expect(tag).toBe(1);

        const roy = await c.bc.runGetMethod(col, 'royalty_params');
        const rt = new TupleReader(roy.stack as any);
        const num = rt.readNumber(), den = rt.readNumber(), dest = rt.readAddress();
        log(`royalty_params  ${num}/${den} = ${(num / den * 100).toFixed(2)}%  -> ${dest.toString().slice(0, 12)}…`);
        log(`  getgems v4r1 stores royalty as uint17 x100k: ${num / den * 100000} (max 131071) — fits`);
        expect(num / den * 100000).toBeLessThan(131072);

        const cd = await c.bc.runGetMethod(col, 'get_collection_data');
        log(`get_collection_data next_item_index = ${(cd.stack[0] as any).value}`);
    });
});
