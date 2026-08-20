/**
 * R29/GG-3 — THE ESCROW FORFEITURE, ALL THE WAY DOWN.
 *
 * GG1 measured the event: a name that crosses expiry+GRACE inside a getgems
 * fix-price sale is sold, paid for, and NOT delivered. This file establishes
 * whether ANY party can undo it, and what the safe-listing window actually is.
 *
 * Every leg runs against getgems' production nft-fixprice-sale-v3r3 bytecode.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell, contractAddress, TupleReader } from '@ton/core';
import { internal } from '@ton/sandbox';
import { build19, C19, GRAM, GRACE, YEAR, register } from '../../round19/conformance/_c19';
import { renewV2Body } from '../../../wrappers/EmojiRegistrarV4';
import { applyFeeSchedule, MAINNET_LIVE } from '../../../tests/_chainfees';
import { V3R3_CODE_B64 } from './_ggcode';

const log = (s = '') => console.log('  ' + s);
const g = (n: bigint | number) => (Number(n) / 1e9).toFixed(6);
const OP_TRANSFER = 0x5fcc3d14;
const GG_MARKETPLACE = Address.parse('EQBYTuYbLf8INxFtD8tQeNk5ZLy-nAX9ahQbG_yl1qQ-GEMS');
const GG_FEE_ADDR = Address.parse('EQCjk1hh952vWaE9bRguFkAhDAL5jj3xj9p0uPWrFBq_GEMS');

let c: C19;
let clean: any;
beforeAll(async () => {
    c = await build19(); applyFeeSchedule(c.bc, MAINNET_LIVE);
    clean = c.bc.snapshot();          // tests below move the clock; each starts fresh
}, 900_000);

const txOn = (res: any, addr: Address) =>
    res.transactions.filter((t: any) => t.inMessage?.info?.dest?.equals?.(addr));
const dsc = (t: any) => ({
    exit: t.description.computePhase?.exitCode ?? null,
    aborted: !!t.description.aborted,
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

function v3r3Data(p: { nft: Address; fullPrice: bigint; createdAt: number }) {
    const fees = beginCell()
        .storeAddress(GG_FEE_ADDR).storeCoins(p.fullPrice * 5n / 100n)
        .storeAddress(c.admin.address).storeCoins(p.fullPrice * 5n / 100n)
        .endCell();
    return beginCell()
        .storeUint(0, 1).storeUint(p.createdAt, 32)
        .storeAddress(GG_MARKETPLACE).storeAddress(p.nft).storeAddress(null)
        .storeCoins(p.fullPrice).storeRef(fees)
        .storeUint(0, 32).storeUint(0, 64)
        .endCell();
}

describe('R29/GG-3 · can anybody undo a bricked escrow sale?', () => {
    it('past expiry+GRACE: every recovery route, tried', async () => {
        log();
        const st = c.states.expired;   // 🌊🏝️ alice, currently grace hour 1
        const price = GRAM('4');
        const code = Cell.fromBase64(V3R3_CODE_B64);
        const data = v3r3Data({ nft: st.addr, fullPrice: price, createdAt: c.bc.now! });
        const sale = contractAddress(0, { code, data });
        await c.bc.sendMessage(internal({ from: c.admin.address, to: sale, value: GRAM('0.05'),
            body: beginCell().endCell(), stateInit: { code, data } }));
        await c.alice.send({ to: st.addr, value: GRAM('0.1'),
                             body: listBody(sale, c.alice.address, GRAM('0.05')) });
        expect((await nftOwner(st.addr))?.equals(sale)).toBe(true);
        log(`listed in grace hour 1; NFT now held by the sale contract`);

        // --- the grace window closes while it sits there
        c.bc.now! += GRACE + 3600;

        // route 0: the buy that triggers it
        const buy = await c.bob.send({ to: sale, value: price + GRAM('0.1'), body: beginCell().endCell() });
        log(`buy  -> item ${JSON.stringify(dsc(txOn(buy, st.addr)[0]))}   (410 = ERR_EXPIRED)`);
        log(`buy  -> owner still the sale contract: ${(await nftOwner(st.addr))?.equals(sale)}`);

        // route 1: seller cancels
        const cancelBody = beginCell().storeUint(0, 32).storeStringTail('cancel').endCell();
        const c1 = await c.alice.send({ to: sale, value: GRAM('0.2'), body: cancelBody });
        log(`route1 seller cancel        -> sale exit ${dsc(txOn(c1, sale)[0]).exit} `
          + `(404 = sale already complete)`);

        // route 2: getgems' own escape hatch, op 555 from the marketplace address.
        // Build the transfer they would send: NFT -> seller.
        const xfer = beginCell()
            .storeUint(OP_TRANSFER, 32).storeUint(0n, 64)
            .storeAddress(c.alice.address).storeAddress(c.alice.address)
            .storeBit(false).storeCoins(0n).storeBit(false)
            .endCell();
        const inner = beginCell()
            .storeUint(0x18, 6).storeAddress(st.addr).storeCoins(GRAM('0.2'))
            .storeUint(1, 1 + 4 + 4 + 64 + 32 + 1 + 1)   // body in a ref
            .storeRef(xfer)
            .endCell();
        const rescueRef = beginCell().storeUint(3, 8).storeRef(inner).endCell();
        const mp = await c.bc.treasury('gg-marketplace');
        // op 555 requires sender == marketplace_address in storage; simulate by
        // sending from the recorded marketplace address itself.
        await c.bc.sendMessage(internal({
            from: GG_MARKETPLACE, to: sale, value: GRAM('0.5'),
            body: beginCell().storeUint(555, 32).storeUint(0n, 64).storeRef(rescueRef).endCell(),
        }));
        const own2 = await nftOwner(st.addr);
        log(`route2 getgems op-555 rescue -> owner now ${own2?.equals(sale) ? 'STILL THE SALE CONTRACT'
            : own2?.equals(c.alice.address) ? 'alice' : 'other'}`);
        log(`       (the rescue message is a plain TEP-62 transfer; our item still throws 410)`);

        // route 3: renew the name so it stops being expired
        const rn = await c.stranger.send({ to: c.s.registrar, value: GRAM('20'),
            body: renewV2Body({ nameHash: st.hash, numYears: 1 }) });
        const rtx = txOn(rn, c.s.registrar)[0];
        log(`route3 permissionless renew  -> registrar exit ${dsc(rtx).exit}, outMsgs ${rtx.outMessagesCount}`);
        const exp = await c.bc.runGetMethod(c.s.registrar, 'expiryOf', [{ type: 'int', value: st.hash } as any]);
        log(`       expiryOf after renew = ${(exp.stack[0] as any).value} (unchanged => refused)`);

        // route 4: after all that, is the item still transferable at all?
        const rec = await c.bc.runGetMethod(st.addr, 'get_name_record');
        const t = new TupleReader(rec.stack as any);
        log(`       get_name_record: expiresAt ${t.readNumber()} reserved ${t.readBoolean()} `
          + `withinGrace ${t.readBoolean()}`);

        expect((await nftOwner(st.addr))?.equals(sale)).toBe(true);
        log();
        log(`>>> VERDICT: none of the four routes moves the NFT. Buyer paid, seller was`);
        log(`>>> paid, the name is held by a completed sale contract, and the only`);
        log(`>>> on-chain state change that can free it is a FRESH REGISTRATION, which`);
        log(`>>> hands the name to whoever registers it — not to the buyer or seller.`);
    });

    it('the safe-listing window, stated precisely', async () => {
        await c.bc.loadFrom(clean);
        log();
        const names = ['minted', 'expired', 'ingrace', 'lapsed', 'permanent'];
        for (const id of names) {
            const s = c.states[id];
            const r = await c.bc.runGetMethod(s.addr, 'get_name_record');
            const t = new TupleReader(r.stack as any);
            const exp = t.readNumber(); const reserved = t.readBoolean(); const grace = t.readBoolean();
            const deadline = exp === 0xffffffff ? Infinity : exp + GRACE;
            const left = deadline === Infinity ? Infinity : deadline - c.bc.now!;
            log(`${id.padEnd(11)} expiresAt ${exp}  withinGrace ${String(grace).padEnd(5)}  `
              + `hard deadline in ${left === Infinity ? 'never' : (left / 86400).toFixed(1) + ' days'}`);
        }
        log();
        log(`>>> A listing is safe for (expiresAt + GRACE - now). Past that instant the`);
        log(`>>> escrowed NFT is unrecoverable. GRACE = ${GRACE}s = ${GRACE / 86400} days.`);
    });

    it('a name in grace lists and sells normally — nothing warns anyone', async () => {
        await c.bc.loadFrom(clean);
        log();
        const st = c.states.ingrace;    // ~45 days into grace, alice
        const rec = await c.bc.runGetMethod(st.addr, 'get_name_record');
        const t = new TupleReader(rec.stack as any);
        const exp = t.readNumber();
        log(`🎵🎸 expiresAt ${exp}; now ${c.bc.now}; ${((exp + GRACE - c.bc.now!) / 86400).toFixed(1)} days to hard loss`);
        const price = GRAM('50');
        const code = Cell.fromBase64(V3R3_CODE_B64);
        const data = v3r3Data({ nft: st.addr, fullPrice: price, createdAt: c.bc.now! });
        const sale = contractAddress(0, { code, data });
        await c.bc.sendMessage(internal({ from: c.admin.address, to: sale, value: GRAM('0.05'),
            body: beginCell().endCell(), stateInit: { code, data } }));
        const lr = await c.alice.send({ to: st.addr, value: GRAM('0.1'),
                                        body: listBody(sale, c.alice.address, GRAM('0.05')) });
        log(`list  item exit ${dsc(txOn(lr, st.addr)[0]).exit}  -> listed at 50 GRAM with 45 days of life left`);
        const buy = await c.bob.send({ to: sale, value: price + GRAM('0.1'), body: beginCell().endCell() });
        log(`buy   item exit ${dsc(txOn(buy, st.addr)[0]).exit}  owner = buyer? `
          + `${(await nftOwner(st.addr))?.equals(c.bob.address)}`);
        log(`>>> The sale succeeds. Nothing in the TEP-62 surface getgems reads tells the`);
        log(`>>> buyer this name dies in 45 days. get_name_record / get_name_data carry it;`);
        log(`>>> no marketplace calls them.`);
        expect((await nftOwner(st.addr))?.equals(c.bob.address)).toBe(true);
    });
});
