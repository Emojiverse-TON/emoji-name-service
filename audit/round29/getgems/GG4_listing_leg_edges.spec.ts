/**
 * R29/GG-4 — THE LISTING LEG IS SENT BY THE SELLER'S WALLET, NOT BY GETGEMS.
 *
 * Both getgems sale contracts refuse to initialise unless they receive
 * `ownership_assigned` (v3r3 L248 / v4r1 `throw_unless(501, ...)`), and TEP-62
 * items only emit that when `forward_amount > 0`. The forward amount on the
 * LISTING leg is chosen by the wallet/dapp, so it is the one number in the whole
 * flow that getgems does not control. This file measures what each choice costs.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell, contractAddress, TupleReader } from '@ton/core';
import { internal } from '@ton/sandbox';
import { build19, C19, GRAM } from '../../round19/conformance/_c19';
import { applyFeeSchedule, MAINNET_LIVE } from '../../../tests/_chainfees';
import { V3R3_CODE_B64 } from './_ggcode';

const log = (s = '') => console.log('  ' + s);
const g = (n: bigint | number) => (Number(n) / 1e9).toFixed(6);
const OP_TRANSFER = 0x5fcc3d14;
const GG_MARKETPLACE = Address.parse('EQBYTuYbLf8INxFtD8tQeNk5ZLy-nAX9ahQbG_yl1qQ-GEMS');
const GG_FEE_ADDR = Address.parse('EQCjk1hh952vWaE9bRguFkAhDAL5jj3xj9p0uPWrFBq_GEMS');

let c: C19; let clean: any;
beforeAll(async () => {
    c = await build19(); applyFeeSchedule(c.bc, MAINNET_LIVE); clean = c.bc.snapshot();
}, 900_000);

const txOn = (res: any, addr: Address) =>
    res.transactions.filter((t: any) => t.inMessage?.info?.dest?.equals?.(addr));
const dsc = (t: any) => ({
    exit: t.description.computePhase?.exitCode ?? null,
    aborted: !!t.description.aborted,
    value: g(t.inMessage?.info?.value?.coins ?? 0n),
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

function v3r3Data(nft: Address, price: bigint, createdAt: number) {
    const fees = beginCell()
        .storeAddress(GG_FEE_ADDR).storeCoins(price * 5n / 100n)
        .storeAddress(c.admin.address).storeCoins(price * 5n / 100n)
        .endCell();
    return beginCell()
        .storeUint(0, 1).storeUint(createdAt, 32)
        .storeAddress(GG_MARKETPLACE).storeAddress(nft).storeAddress(null)
        .storeCoins(price).storeRef(fees).storeUint(0, 32).storeUint(0, 64)
        .endCell();
}

async function freshSale(nft: Address, price: bigint) {
    const code = Cell.fromBase64(V3R3_CODE_B64);
    const data = v3r3Data(nft, price, c.bc.now!);
    const sale = contractAddress(0, { code, data });
    await c.bc.sendMessage(internal({ from: c.admin.address, to: sale, value: GRAM('0.05'),
        body: beginCell().endCell(), stateInit: { code, data } }));
    return sale;
}

const saleOwner = async (sale: Address) => {
    const sd = await c.bc.runGetMethod(sale, 'get_sale_data');
    const t = new TupleReader(sd.stack as any);
    t.readBigNumber(); t.readNumber(); t.readNumber(); t.readAddress(); t.readAddress();
    return t.readAddressOpt();
};

describe('R29/GG-4 · the forward amount on the listing leg', () => {
    for (const [label, fwd, value] of [
        ['fwd 0        (no notification emitted)', '0', '0.1'],
        ['fwd 0.000001 (1000 nano)', '0.000001', '0.1'],
        ['fwd 0.01', '0.01', '0.1'],
        ['fwd 0.05  (what our own suites use)', '0.05', '0.1'],
    ] as const) {
        it(`listing with ${label}`, async () => {
            await c.bc.loadFrom(clean);
            log();
            const st = c.states.minted;
            const sale = await freshSale(st.addr, GRAM('10'));
            const r = await c.alice.send({ to: st.addr, value: GRAM(value),
                                           body: listBody(sale, c.alice.address, GRAM(fwd)) });
            const it0 = txOn(r, st.addr)[0];
            log(`item   ${JSON.stringify(dsc(it0))}`);
            const owner = await nftOwner(st.addr);
            log(`owner  = sale contract? ${owner?.equals(sale)}`);
            const sTx = txOn(r, sale);
            log(`sale received ${sTx.length} message(s)`);
            const rec = await saleOwner(sale);
            const initialised = !!rec;
            log(`sale.nft_owner_address = ${rec ? rec.toString().slice(0, 12) + '…' : 'ADDR_NONE'}  `
              + `-> ${initialised ? 'INITIALISED, listing is live' : 'NOT INITIALISED — listing is DEAD'}`);
            if (!initialised) {
                log(`>>> the NFT is inside a sale contract that does not know it owns it.`);
                log(`>>> A buy would hit throw_unless(500/501); only getgems op-555 can free it.`);
            }
            expect(owner?.equals(sale)).toBe(true);
        });
    }

    it('the threshold: smallest forward amount that actually arms the listing', async () => {
        log();
        let firstOk = '';
        for (const fwd of ['0.000001', '0.0005', '0.001', '0.002', '0.003', '0.004',
                           '0.005', '0.0075', '0.01']) {
            await c.bc.loadFrom(clean);
            const st = c.states.minted;
            const sale = await freshSale(st.addr, GRAM('10'));
            const r = await c.alice.send({ to: st.addr, value: GRAM('0.1'),
                                           body: listBody(sale, c.alice.address, GRAM(fwd)) });
            const sTx = txOn(r, sale)[0];
            const rec = await saleOwner(sale);
            log(`fwd ${fwd.padEnd(9)} sale tx ${sTx ? 'exit ' + (sTx.description.computePhase?.exitCode ?? 'skipped')
                + ' aborted ' + !!sTx.description.aborted : 'none'}  -> ${rec ? 'ARMED' : 'dead'}`);
            if (rec && !firstOk) firstOk = fwd;
        }
        log(`>>> smallest forward amount that arms a v3r3 listing: ${firstOk} GRAM`);
        log(`>>> below it the item transfer SUCCEEDS and the listing is silently dead.`);
        expect(firstOk).toBeTruthy();
    });

    it('op-555 rescue DOES work while the name is still live', async () => {
        await c.bc.loadFrom(clean);
        log();
        const st = c.states.minted;
        const sale = await freshSale(st.addr, GRAM('10'));
        // list with fwd 0 -> uninitialised sale
        await c.alice.send({ to: st.addr, value: GRAM('0.1'), body: listBody(sale, c.alice.address, 0n) });
        expect(await saleOwner(sale)).toBeNull();
        log(`sale is uninitialised and holding the NFT`);

        const xfer = beginCell()
            .storeUint(OP_TRANSFER, 32).storeUint(0n, 64)
            .storeAddress(c.alice.address).storeAddress(c.alice.address)
            .storeBit(false).storeCoins(0n).storeBit(false).endCell();
        const inner = beginCell()
            .storeUint(0x18, 6).storeAddress(st.addr).storeCoins(GRAM('0.2'))
            .storeUint(1, 1 + 4 + 4 + 64 + 32 + 1 + 1).storeRef(xfer).endCell();
        await c.bc.sendMessage(internal({
            from: GG_MARKETPLACE, to: sale, value: GRAM('0.5'),
            body: beginCell().storeUint(555, 32).storeUint(0n, 64)
                .storeRef(beginCell().storeUint(3, 8).storeRef(inner).endCell()).endCell(),
        }));
        const own = await nftOwner(st.addr);
        log(`after op-555 -> owner ${own?.equals(c.alice.address) ? 'alice (RECOVERED)' : 'still the sale contract'}`);
        expect(own?.equals(c.alice.address)).toBe(true);
        log(`>>> so the fwd-0 failure is recoverable; the expiry failure in GG-3 is not.`);
    });
});
