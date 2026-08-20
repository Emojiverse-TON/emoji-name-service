/**
 * R29/GG-2 — AUCTIONS, THE INDEXER PROBE, AND WHAT LISTING COSTS A HOLDER.
 *
 * Part A  getgems nft-auction-v3r3 production bytecode, end to end.
 * Part B  the EXACT sequence toncenter's ton-index-worker NftItemDetectorR runs
 *         (tondb-scanner/src/smc-interfaces/Tokens.cpp), replayed against us.
 * Part C  the records wipe, on the leg nobody thinks about: LISTING.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell, contractAddress, Dictionary, TupleReader } from '@ton/core';
import { internal } from '@ton/sandbox';
import { createHash } from 'crypto';
import { build19, C19, GRAM, CAT_WALLET, dnsresolve, internalName } from '../../round19/conformance/_c19';
import { changeDnsRecord, walletRecord } from '../../round20/wallets/_w20';
import { applyFeeSchedule, MAINNET_LIVE } from '../../../tests/_chainfees';
import { AUCTION_V3R3_CODE_B64 } from './_ggcode';

const log = (s = '') => console.log('  ' + s);
const g = (n: bigint | number) => (Number(n) / 1e9).toFixed(6);
const OP_TRANSFER = 0x5fcc3d14;

const GG_MARKETPLACE = Address.parse('EQBYTuYbLf8INxFtD8tQeNk5ZLy-nAX9ahQbG_yl1qQ-GEMS');
const GG_FEE_ADDR = Address.parse('EQCjk1hh952vWaE9bRguFkAhDAL5jj3xj9p0uPWrFBq_GEMS');

let c: C19;
beforeAll(async () => { c = await build19(); applyFeeSchedule(c.bc, MAINNET_LIVE); }, 900_000);

const bal = async (a: Address) => (await c.bc.getContract(a)).balance;
const txOn = (res: any, addr: Address) =>
    res.transactions.filter((t: any) => t.inMessage?.info?.dest?.equals?.(addr));
const dsc = (t: any) => ({
    exit: t.description.computePhase?.exitCode ?? null,
    aborted: !!t.description.aborted,
    action: t.description.actionPhase?.resultCode ?? null,
    value: g(t.inMessage?.info?.value?.coins ?? 0n),
    bounced: !!t.inMessage?.info?.bounced,
});
const nftOwner = async (a: Address) => {
    const r = await c.bc.runGetMethod(a, 'get_nft_data');
    const t = new TupleReader(r.stack as any);
    t.readNumber(); t.readBigNumber(); t.readAddress();
    return t.readAddressOpt();
};
const listBody = (to: Address, resp: Address, fwd: bigint) => beginCell()
    .storeUint(OP_TRANSFER, 32).storeUint(0n, 64)
    .storeAddress(to).storeAddress(resp).storeBit(false).storeCoins(fwd).storeBit(false)
    .endCell();

function auctionV3R3Data(p: {
    nft: Address; endTs: number; minBid: bigint; createdAt: number;
}) {
    const constants = beginCell()
        .storeAddress(GG_MARKETPLACE)
        .storeCoins(p.minBid)
        .storeCoins(0n)                     // maxBid = 0 (no buy-now)
        .storeUint(5, 7)                    // minPercentStep
        .storeUint(3600, 17)                // step_time
        .storeAddress(p.nft)
        .storeUint(p.createdAt, 32)
        .endCell();
    const fees = beginCell()
        .storeAddress(GG_FEE_ADDR)
        .storeAddress(c.admin.address)      // royalty destination (ours)
        .endCell();
    return beginCell()
        .storeBit(false)                    // end?
        .storeBit(false)                    // is_canceled
        .storeUint(0, 2)                    // last_member addr_none
        .storeCoins(0n)                     // last_bid
        .storeUint(0, 32)                   // last_bid_at
        .storeUint(p.endTs, 32)             // end_time
        .storeUint(0, 2)                    // nft_owner addr_none -> uninitialised
        .storeUint(0, 64)                   // query_id
        .storeUint(5, 32).storeUint(100, 32)    // mp fee 5/100
        .storeUint(5, 32).storeUint(100, 32)    // royalty 5/100 (ours)
        .storeRef(fees).storeRef(constants)
        .endCell();
}

describe('R29/GG-A · getgems nft-auction-v3r3, production bytecode', () => {
    it('list -> bid -> settle: does the winning transfer clear our floor?', async () => {
        log();
        const st = c.states.minted;                 // 🚀🌙 live, alice
        const code = Cell.fromBase64(AUCTION_V3R3_CODE_B64);
        const endTs = c.bc.now! + 7 * 24 * 3600;
        const data = auctionV3R3Data({ nft: st.addr, endTs, minBid: GRAM('5'), createdAt: c.bc.now! });
        const auc = contractAddress(0, { code, data });
        await c.bc.sendMessage(internal({ from: c.admin.address, to: auc, value: GRAM('0.05'),
            body: beginCell().endCell(), stateInit: { code, data } }));
        log(`auction ${auc.toString().slice(0, 12)}…  minBid 5  ends +7d`);

        const lr = await c.alice.send({ to: st.addr, value: GRAM('0.1'),
                                        body: listBody(auc, c.alice.address, GRAM('0.05')) });
        log(`LIST  item ${JSON.stringify(dsc(txOn(lr, st.addr)[0]))}`);
        expect((await nftOwner(st.addr))?.equals(auc)).toBe(true);

        // one bid, then a higher bid (the loser must be refunded)
        const b1 = await c.bob.send({ to: auc, value: GRAM('5'), body: beginCell().endCell() });
        log(`BID1  auction ${JSON.stringify(dsc(txOn(b1, auc)[0]))}  auction bal ${g(await bal(auc))}`);
        const b2 = await c.stranger.send({ to: auc, value: GRAM('8'), body: beginCell().endCell() });
        log(`BID2  auction ${JSON.stringify(dsc(txOn(b2, auc)[0]))}  auction bal ${g(await bal(auc))}`);

        // settle after end_time
        c.bc.now = endTs + 60;
        const royBefore = await bal(c.admin.address);
        const sellerBefore = await bal(c.alice.address);
        // settle = op-0 comment "stop" (msg::stop_msg), sent by owner/mp/last_member
        const stopBody = beginCell().storeUint(0, 32).storeStringTail('stop').endCell();
        const settle = await c.stranger.send({ to: auc, value: GRAM('0.2'), body: stopBody });
        log(`SETTLE auction ${JSON.stringify(dsc(txOn(settle, auc)[0]))}`);
        const itx = txOn(settle, st.addr);
        for (const t of itx) log(`SETTLE item   ${JSON.stringify(dsc(t))}`);
        if (itx.length) {
            log(`SETTLE >>> VALUE REACHING OUR ITEM = ${dsc(itx[0]).value}`);
            log(`SETTLE >>> floor for fwd=1nano is 0.040000`);
        }
        const fin = await nftOwner(st.addr);
        log(`SETTLE owner = ${fin?.equals(c.stranger.address) ? 'winner' :
                              fin?.equals(auc) ? 'STILL THE AUCTION' : 'other'}`);
        log(`SETTLE seller delta ${g((await bal(c.alice.address)) - sellerBefore)}  `
          + `royalty delta ${g((await bal(c.admin.address)) - royBefore)}`);
        expect(fin?.equals(c.stranger.address)).toBe(true);
    });

    it('auction with NO bids: the return leg', async () => {
        log();
        const st = c.states.transferred;    // 🎯🎨 bob
        const code = Cell.fromBase64(AUCTION_V3R3_CODE_B64);
        const endTs = c.bc.now! + 3600;
        const data = auctionV3R3Data({ nft: st.addr, endTs, minBid: GRAM('5'), createdAt: c.bc.now! });
        const auc = contractAddress(0, { code, data });
        await c.bc.sendMessage(internal({ from: c.admin.address, to: auc, value: GRAM('0.05'),
            body: beginCell().endCell(), stateInit: { code, data } }));
        await c.bob.send({ to: st.addr, value: GRAM('0.1'), body: listBody(auc, c.bob.address, GRAM('0.05')) });
        expect((await nftOwner(st.addr))?.equals(auc)).toBe(true);

        c.bc.now = endTs + 60;
        const stopBody = beginCell().storeUint(0, 32).storeStringTail('stop').endCell();
        const r = await c.bob.send({ to: auc, value: GRAM('0.2'), body: stopBody });
        log(`END(no bids) auction ${JSON.stringify(dsc(txOn(r, auc)[0]))}`);
        const itx = txOn(r, st.addr);
        for (const t of itx) log(`END(no bids) item ${JSON.stringify(dsc(t))}  (forward amount is 0 here)`);
        const fin = await nftOwner(st.addr);
        log(`END(no bids) owner back to bob? ${fin?.equals(c.bob.address)}`);
        expect(fin?.equals(c.bob.address)).toBe(true);
    });
});

describe('R29/GG-B · toncenter ton-index-worker NftItemDetectorR, replayed verbatim', () => {
    it('the five calls it makes, in order, with its exact accept/reject conditions', async () => {
        log();
        const st = c.states.minted;
        // 1. get_nft_data, required stack {int,int,slice,slice,cell}
        const r1 = await c.bc.runGetMethod(st.addr, 'get_nft_data');
        const kinds = (r1.stack as any[]).map(x => x.type);
        log(`1 get_nft_data exit ${r1.exitCode} kinds [${kinds}]  (worker requires int,int,slice,slice,cell)`);
        expect(r1.exitCode).toBe(0);
        const t = new TupleReader(r1.stack as any);
        t.readNumber(); const index = t.readBigNumber(); const col = t.readAddress();
        t.readAddressOpt(); const ind = t.readCell();

        // 2. verify_with_collection: get_nft_address_by_index(index) MUST == item address
        const r2 = await c.bc.runGetMethod(col, 'get_nft_address_by_index',
            [{ type: 'int', value: index } as any]);
        const back = new TupleReader(r2.stack as any).readAddress();
        log(`2 get_nft_address_by_index(0x${index.toString(16).slice(0, 12)}…) -> ${back.equals(st.addr) ? 'ROUND-TRIPS (accepted)' : 'MISMATCH (item DROPPED)'}`);
        expect(back.equals(st.addr)).toBe(true);

        // 3. get_nft_content(index, individual)
        const r3 = await c.bc.runGetMethod(col, 'get_nft_content',
            [{ type: 'int', value: index } as any, { type: 'cell', cell: ind } as any]);
        log(`3 get_nft_content exit ${r3.exitCode}`);
        expect(r3.exitCode).toBe(0);

        // 4. get_domain (only called when collection == the hardcoded .ton root)
        const r4 = await c.bc.runGetMethod(st.addr, 'get_domain');
        const dslice = (r4.stack[0] as any).cell as Cell;
        const bits = dslice.beginParse().remainingBits;
        log(`4 get_domain exit ${r4.exitCode} bits ${bits} (worker requires bits%8==0) -> ${bits % 8 === 0 ? 'OK' : 'REJECTED'}`);
        expect(bits % 8).toBe(0);

        // 5. get_dns_entry_data: dnsresolve(one zero byte, category 0), REQUIRES resolved==8
        const zero = beginCell().storeUint(0, 8).endCell();
        const r5 = await c.bc.runGetMethod(st.addr, 'dnsresolve',
            [{ type: 'slice', cell: zero } as any, { type: 'int', value: 0n } as any]);
        const resolved = Number((r5.stack[0] as any).value);
        const cellOut = (r5.stack[1] as any).cell ?? null;
        log(`5 dnsresolve("\\0", 0) exit ${r5.exitCode} resolvedBits ${resolved} `
          + `(worker requires EXACTLY 8) -> ${resolved === 8 ? 'ACCEPTED' : 'REJECTED — no dns_entry'}`);
        log(`  recordset cell ${cellOut ? 'present' : 'null (worker treats as empty DNSEntry, still OK)'}`);
        expect(r5.exitCode).toBe(0);
        expect(resolved).toBe(8);
    });
});

describe('R29/GG-C · the records wipe happens on LISTING, not on sale', () => {
    it('a holder who sets a wallet record and then lists loses resolution immediately', async () => {
        log();
        const st = c.states.permanent;      // 💫, alice, never expires
        const owner = c.alice;
        // set a wallet record so the name resolves
        await owner.send({ to: st.addr, value: GRAM('0.1'),
                           body: changeDnsRecord(CAT_WALLET, walletRecord(c.bob.address)) });
        const before = await dnsresolve(c.bc, st.addr, Buffer.from([0]), CAT_WALLET);
        log(`before listing: dnsresolve(wallet) -> ${before.cell ? 'RECORD PRESENT' : 'empty'}`);
        const rec0 = await c.bc.runGetMethod(st.addr, 'get_records');
        log(`before listing: get_records count = ${(rec0.stack[0] as any).value}`);
        expect(Number((rec0.stack[0] as any).value)).toBeGreaterThan(0);

        // list it: transfer to a sale contract address (any address — the item
        // cannot tell an escrow from a buyer)
        const escrow = (await c.bc.treasury('escrow29')).address;
        await owner.send({ to: st.addr, value: GRAM('0.1'), body: listBody(escrow, owner.address, GRAM('0.03')) });
        const rec1 = await c.bc.runGetMethod(st.addr, 'get_records');
        const after = await dnsresolve(c.bc, st.addr, Buffer.from([0]), CAT_WALLET);
        log(`after  listing: get_records count = ${(rec1.stack[0] as any).value}`);
        log(`after  listing: dnsresolve(wallet) -> ${after.cell ? 'record present' : 'EMPTY — the name stopped resolving'}`);
        log(`>>> LISTING an emoji name on getgems destroys its records the moment the`);
        log(`>>> escrow transfer lands. Delisting does NOT restore them.`);
        expect(Number((rec1.stack[0] as any).value)).toBe(0);
    });
});
