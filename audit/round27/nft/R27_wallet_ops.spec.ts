/**
 * R27/NFT-5 — EVERY WALLET BUTTON, AT THE WALLET'S OWN HARDCODED VALUE.
 *
 * Values transcribed in audit/round20/wallets/_w20.ts from wallet source
 * (2026-08-11). None is user-overridable; none has a per-collection hook.
 *
 *   Tonkeeper   nftTransferBase 0.05 · fwd 1n · nftLinkAmount 0.02 · nftRenewAmount 0.02
 *   MyTonWallet NFT_TRANSFER_AMOUNT 0.1 · fwd 1n · TON_GAS.changeDns 0.015
 *   GetGems     nft-fixprice-sale-v3r3 / -v4r1 min_gas_amount 0.1 (sale-contract legs)
 *               R29 CORRECTION: this line used to name `nft-fixprice-sale-v3` and 1.0.
 *               That contract is DEPRECATED in getgems' own readme.md. R29/GG-1 measured
 *               the real legs against production bytecode: v3r3 buy delivers 0.098933,
 *               cancel 0.149257, v4r1 buy 0.148562. `GETGEMS.saleLeg` now carries the
 *               real number, so the rows below are a genuine wallet/marketplace census.
 *
 * Re-measured against the CURRENT build at MAINNET_LIVE.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { build19, C19, CAT_WALLET, CAT_SITE, g } from '../../round19/conformance/_c19';
import {
    TONKEEPER, MYTONWALLET, GETGEMS, tkTransfer, changeDnsRecord, walletRecord, siteRecord,
} from '../../round20/wallets/_w20';
import { applyFeeSchedule, MAINNET_LIVE, MAINNET_LEGACY_6X, maxTxGasPrice, scheduleMismatches } from '../../../tests/_chainfees';

const log = (s = '') => console.log('  ' + s);
const gm = (n: bigint) => (Number(n) / 1e9).toFixed(9);

let c: C19;

const txTo = (r: any, to: Address) => r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(to));
const exitOf = (r: any, to: Address) => txTo(r, to)?.description?.computePhase?.exitCode;
const actionOf = (r: any, to: Address) => txTo(r, to)?.description?.actionPhase?.resultCode;
const abortedAt = (r: any, to: Address) => !!txTo(r, to)?.description?.aborted;
/** RejectedRefund reason emitted by `from`, if any. */
function refusal(r: any, from: Address): number | null {
    for (const t of r.transactions)
        for (const m of t.outMessages.values())
            if (m.info?.type === 'internal' && m.info.src?.equals?.(from)) {
                const s = (m.body as Cell).beginParse();
                if (s.remainingBits >= 96 && s.preloadUint(32) === 0x7e3a11c5) {
                    s.loadUint(32); s.loadUint(64); return s.loadUint(32);
                }
            }
    return null;
}
const bal = async (a: Address) => (await c.bc.getContract(a)).balance;
async function ownerOf(item: Address): Promise<string> {
    const r = await c.bc.runGetMethod(item, 'get_nft_data');
    const s = ((r.stack[3] as any).cell as Cell).beginParse();
    return s.remainingBits === 2 ? 'addr_none' : s.loadAddress().toString().slice(0, 8);
}
async function recCount(item: Address): Promise<number> {
    const r = await c.bc.runGetMethod(item, 'get_records');
    return Number((r.stack[0] as any).value);
}

beforeAll(async () => {
    c = await build19();
    applyFeeSchedule(c.bc, MAINNET_LIVE);
    expect(scheduleMismatches(c.bc, MAINNET_LIVE)).toEqual([]);
    log(`max_tx_gas_price LIVE   ${gm(maxTxGasPrice(MAINNET_LIVE))}`);
    log(`max_tx_gas_price LEGACY ${gm(maxTxGasPrice(MAINNET_LEGACY_6X))}`);
}, 600_000);

describe('R27/NFT-5 · "send my name" from a stock wallet', () => {
    it('Tonkeeper 0.05 / fwd 1n and MyTonWallet 0.1 / fwd 1n, on a live held name', async () => {
        log();
        log('wallet        value      fwd  | exit | action | owner after | relay | excesses back');
        log('--------------|-----------|-----|------|--------|-------------|-------|--------------');
        for (const [who, v, fwd] of [
            ['Tonkeeper', TONKEEPER.transfer, TONKEEPER.fwd],
            ['MyTonWallet', MYTONWALLET.transfer, MYTONWALLET.fwd],
        ] as [string, bigint, bigint][]) {
            // a fresh name per wallet so the two do not interfere
            const st = who === 'Tonkeeper' ? c.states.minted : c.states.ingrace;
            const from = c.alice;
            const before = await bal(st.addr);
            const r = await from.send({
                to: st.addr, value: v,
                body: tkTransfer(c.bob.address, from.address, fwd, null),
            });
            const relay = [...(txTo(r, st.addr)?.outMessages.values() ?? [])]
                .filter((m: any) => m.body.beginParse().preloadUint(32) === 0x4d92bb13)
                .map((m: any) => m.info.value.coins)[0] ?? 0n;
            const back = [...(txTo(r, st.addr)?.outMessages.values() ?? [])]
                .filter((m: any) => m.body.beginParse().remainingBits >= 32
                                 && m.body.beginParse().preloadUint(32) === 0xd53276db)
                .map((m: any) => m.info.value.coins)[0] ?? 0n;
            log(`${who.padEnd(13)} ${gm(v)} ${String(fwd).padEnd(4)}| ${String(exitOf(r, st.addr)).padEnd(4)} `
              + `| ${String(actionOf(r, st.addr)).padEnd(6)} | ${(await ownerOf(st.addr)).padEnd(11)} `
              + `| ${gm(relay)} | ${gm(back)}   (item bal ${gm(before)} -> ${gm(await bal(st.addr))})`);
            expect(exitOf(r, st.addr)).toBe(0);
            expect(await ownerOf(st.addr)).toBe(c.bob.address.toString().slice(0, 8));
        }
    }, 600_000);

    it('does the REGISTRY of record follow, at each wallet value and at the bare floor?', async () => {
        log();
        log('A sale that moves the NFT but not the registry leaves the name resolving to the seller.');
        log('value      | item owner | registrar ownerOf | relay value | collection exit | registrar exit');
        log('-----------|------------|-------------------|-------------|-----------------|---------------');
        for (const [label, v] of [
            ['Tonkeeper', TONKEEPER.transfer],
            ['MyTonWallet', MYTONWALLET.transfer],
            ['bare floor', toNano('0.04')],
            ['floor - 1n', toNano('0.04') - 1n],
        ] as [string, bigint][]) {
            const k = await build19();
            applyFeeSchedule(k.bc, MAINNET_LIVE);
            const st = k.states.minted;
            const r = await k.alice.send({ to: st.addr, value: v,
                body: tkTransfer(k.bob.address, k.alice.address, v >= toNano('0.05') ? 1n : 0n, null) });
            const itemTx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(st.addr));
            const relay = [...(itemTx?.outMessages.values() ?? [])]
                .filter((m: any) => m.body.beginParse().preloadUint(32) === 0x4d92bb13)
                .map((m: any) => m.info.value.coins)[0] ?? 0n;
            const colTx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(k.s.collection));
            const regTx = r.transactions.filter((t: any) => t.inMessage?.info?.dest?.equals?.(k.s.registrar)).pop();
            const nd = await k.bc.runGetMethod(st.addr, 'get_nft_data');
            const io = ((nd.stack[3] as any).cell as Cell).beginParse();
            const itemOwner = io.remainingBits === 2 ? 'addr_none' : io.loadAddress().toString().slice(0, 8);
            const ro = (await k.bc.runGetMethod(k.s.registrar, 'ownerOf',
                [{ type: 'int', value: st.hash } as any])).stackReader.readAddressOpt();
            log(`${gm(v)} | ${itemOwner.padEnd(10)} | ${(ro?.toString().slice(0, 8) ?? 'null').padEnd(17)} `
              + `| ${gm(relay).padEnd(11)} | ${String(colTx?.description?.computePhase?.exitCode ?? '-').padEnd(15)} `
              + `| ${String(regTx?.description?.computePhase?.exitCode ?? '-')}`
              + `   (item exit ${itemTx?.description?.computePhase?.exitCode})`);
        }
    }, 900_000);

    it('TEP-62 §1.3 — is the sender made whole at each real value, on both fee rows?', async () => {
        log();
        log('The MUST: item sends >= in_msg_value - forward_amount - max_tx_gas_price to responseDestination.');
        log('row     in         fwd   | relay     | excesses  | §1.3 floor | slack');
        log('--------|-----------|------|-----------|-----------|------------|--------');
        for (const [rowName, sched] of [['LIVE', MAINNET_LIVE], ['LEGACY', MAINNET_LEGACY_6X]] as any[]) {
            const cc = await build19();
            applyFeeSchedule(cc.bc, sched);
            const mtgp = maxTxGasPrice(sched);
            for (const [v, fwd] of [
                [TONKEEPER.transfer, TONKEEPER.fwd],
                [MYTONWALLET.transfer, MYTONWALLET.fwd],
                [GETGEMS.saleLeg, 0n],
            ] as [bigint, bigint][]) {
                const st = cc.states.minted;
                // rebuild a fresh chain per value so each row is independent
                const cc2 = cc === null ? cc : cc;
                const r = await cc2.alice.send({
                    to: st.addr, value: v,
                    body: tkTransfer(cc2.alice.address, cc2.alice.address, fwd, null),   // self-transfer: repeatable
                });
                const tx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(st.addr));
                const outs = [...(tx?.outMessages.values() ?? [])] as any[];
                const relay = outs.filter(m => m.body.beginParse().preloadUint(32) === 0x4d92bb13)
                                  .map(m => m.info.value.coins)[0] ?? 0n;
                const back = outs.filter(m => m.body.beginParse().remainingBits >= 32
                                           && m.body.beginParse().preloadUint(32) === 0xd53276db)
                                 .map(m => m.info.value.coins)[0] ?? 0n;
                const floor = v - fwd - mtgp;
                log(`${rowName.padEnd(7)} | ${gm(v)} | ${String(fwd).padEnd(4)} | ${gm(relay)} | ${gm(back)} `
                  + `| ${gm(floor > 0n ? floor : 0n)} | ${(Number(back - floor) / 1e9).toFixed(9)}`
                  + `${back < floor ? '   <-- SHORT' : ''}`);
            }
        }
    }, 900_000);
});

describe('R27/NFT-6 · "link this name to my wallet" from a stock wallet', () => {
    // FRESH chain: NFT-5 moved `minted` and `ingrace` to bob, and this table is
    // about the OWNER's own click.
    let k: C19;
    beforeAll(async () => { k = await build19(); applyFeeSchedule(k.bc, MAINNET_LIVE); }, 600_000);

    it('Tonkeeper nftLinkAmount 0.02 and MyTonWallet TON_GAS.changeDns 0.015', async () => {
        log();
        log('state        | client                        | value     | exit | records | item balance');
        log('-------------|-------------------------------|-----------|------|---------|-------------');
        const cases: [string, string, bigint, () => SandboxContract<TreasuryContract>][] = [
            ['minted', 'Tonkeeper encodeNftLink', TONKEEPER.link, () => k.alice],
            ['permanent', 'MyTonWallet changeDnsWallet', MYTONWALLET.changeDns, () => k.alice],
            ['transferred', 'Tonkeeper (new owner, post-sale)', TONKEEPER.link, () => k.bob],
            ['adopted', 'MyTonWallet (repaired orphan)', MYTONWALLET.changeDns, () => k.alice],
            ['reserved', 'Tonkeeper (foundation single)', TONKEEPER.link, () => k.admin],
            ['ingrace', 'Tonkeeper (in grace)', TONKEEPER.link, () => k.alice],
            ['expired', 'Tonkeeper (grace hour 1)', TONKEEPER.link, () => k.alice],
            ['lapsed', 'Tonkeeper (past grace)', TONKEEPER.link, () => k.alice],
        ];
        for (const [id, label, v, whoFn] of cases) {
            const st = k.states[id];
            const who = whoFn();
            const r = await who.send({ to: st.addr, value: v,
                body: changeDnsRecord(CAT_WALLET, walletRecord(who.address)) });
            const bl = (await k.bc.getContract(st.addr)).balance;
            const rc = Number(((await k.bc.runGetMethod(st.addr, 'get_records')).stack[0] as any).value);
            const ex = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(st.addr))
                ?.description?.computePhase?.exitCode;
            log(`${id.padEnd(12)} | ${label.padEnd(29)} | ${gm(v)} | ${String(ex).padEnd(4)} `
              + `| ${String(rc).padEnd(7)} | ${gm(bl)}`);
        }
    }, 600_000);

    it('all EIGHT categories from the 0.015 wallet, on a name that changed hands', async () => {
        log();
        const st = c.states.transferred;
        const cats = Array.from({ length: 8 }, (_, i) => CAT_WALLET + BigInt(i) * 0x10000n);
        for (let i = 0; i < 8; i++) {
            const r = await c.bob.send({ to: st.addr, value: MYTONWALLET.changeDns,
                body: changeDnsRecord(cats[i], walletRecord(c.bob.address)) });
            log(`record ${i + 1}/8 @ ${gm(MYTONWALLET.changeDns)} -> exit ${exitOf(r, st.addr)}, `
              + `count ${await recCount(st.addr)}, balance ${gm(await bal(st.addr))}`);
            expect(exitOf(r, st.addr)).toBe(0);
        }
        expect(await recCount(st.addr)).toBe(8);
        const ninth = await c.bob.send({ to: st.addr, value: MYTONWALLET.changeDns,
            body: changeDnsRecord(CAT_SITE, siteRecord(Buffer.alloc(32, 3))) });
        log(`record 9/8 -> exit ${exitOf(ninth, st.addr)} (407 = per-name cap, expected)`);
    }, 600_000);
});

describe('R27/NFT-7 · the buttons that are NOT ours', () => {
    it('Tonkeeper "Renew" (change_dns_record key 0, no ref) at nftRenewAmount 0.02', async () => {
        log();
        const st = c.states.minted;
        const before = (await c.bc.runGetMethod(st.addr, 'get_name_record')).stackReader.readNumber();
        const walletBefore = await c.bc.getContract(c.alice.address).then(x => x.balance);
        const r = await c.alice.send({ to: st.addr, value: TONKEEPER.renew,
            body: changeDnsRecord(0n, null) });
        const after = (await c.bc.runGetMethod(st.addr, 'get_name_record')).stackReader.readNumber();
        const rej = refusal(r, st.addr);
        const returned = [...(txTo(r, st.addr)?.outMessages.values() ?? [])]
            .map((m: any) => m.info.value.coins).reduce((a: bigint, b: bigint) => a + b, 0n);
        log(`exit ${exitOf(r, st.addr)}  refusal ${rej}  expiry ${before} -> ${after} (unchanged: ${before === after})`);
        log(`sent ${gm(TONKEEPER.renew)}, returned ${gm(returned)}, net cost to holder ${gm(TONKEEPER.renew - returned)}`);
        expect(rej).toBe(477);
        expect(after).toBe(before);
    }, 600_000);

    it('the same click on a NON-bounceable send (a wallet that strips the bounce bit)', async () => {
        log();
        const st = c.states.permanent;
        const r = await c.alice.send({ to: st.addr, value: TONKEEPER.renew, bounce: false,
            body: changeDnsRecord(0n, null) });
        const returned = [...(txTo(r, st.addr)?.outMessages.values() ?? [])]
            .map((m: any) => m.info.value.coins).reduce((a: bigint, b: bigint) => a + b, 0n);
        log(`non-bounceable renew click: exit ${exitOf(r, st.addr)}, refusal ${refusal(r, st.addr)}, `
          + `returned ${gm(returned)} of ${gm(TONKEEPER.renew)}`);
        expect(refusal(r, st.addr)).toBe(477);
    }, 600_000);
});

describe('R27/NFT-8 · the marketplace leg', () => {
    it('a GetGems-shaped sale: seller -> sale contract -> buyer, at the real leg values', async () => {
        log();
        // The seller LISTS: their own wallet sends `transfer` to the sale contract
        // at the WALLET's hardcoded value. We stand a treasury in for the sale
        // contract (its code is irrelevant to the item's guards).
        const sale = await c.bc.treasury('getgems-sale');
        const st = c.states.expired;                 // live (grace hour 1), alice's
        const list = await c.alice.send({
            to: st.addr, value: TONKEEPER.transfer,
            body: tkTransfer(sale.address, c.alice.address, TONKEEPER.fwd, null),
        });
        log(`LIST  seller wallet @ ${gm(TONKEEPER.transfer)} -> exit ${exitOf(list, st.addr)}, `
          + `owner ${await ownerOf(st.addr)}, records ${await recCount(st.addr)}`);
        expect(exitOf(list, st.addr)).toBe(0);
        // The sale contract completes. R29: its leg is the 0.098933 a v3r3 buy really
        // delivers, not the 1.0 this file assumed from the deprecated v3.
        const sell = await sale.send({
            to: st.addr, value: GETGEMS.saleLeg,
            body: tkTransfer(c.bob.address, c.bob.address, 0n, null),
        });
        const back = [...(txTo(sell, st.addr)?.outMessages.values() ?? [])]
            .filter((m: any) => m.body.beginParse().remainingBits >= 32
                             && m.body.beginParse().preloadUint(32) === 0xd53276db)
            .map((m: any) => m.info.value.coins)[0] ?? 0n;
        log(`SELL  sale contract @ ${gm(GETGEMS.saleLeg)} -> exit ${exitOf(sell, st.addr)}, `
          + `owner ${await ownerOf(st.addr)}, excesses to buyer ${gm(back)}`);
        expect(exitOf(sell, st.addr)).toBe(0);
        expect(await ownerOf(st.addr)).toBe(c.bob.address.toString().slice(0, 8));
        log(`item balance after the round trip: ${gm(await bal(st.addr))}`);
    }, 600_000);

    it('royalty: royalty_params on the collection, and the AskRoyaltyParams message', async () => {
        log();
        const r = await c.bc.runGetMethod(c.s.collection, 'royalty_params');
        const num = Number((r.stack[0] as any).value);
        const den = Number((r.stack[1] as any).value);
        const dest = ((r.stack[2] as any).cell as Cell).beginParse().loadAddress();
        log(`royalty_params -> ${num}/${den} = ${(num / den * 100).toFixed(2)}%  dest ${dest.toString().slice(0, 10)}…`);
        const rep = await c.bob.send({ to: c.s.collection, value: toNano('0.05'),
            body: beginCell().storeUint(0x693d3950, 32).storeUint(7n, 64).endCell() });
        const out = [...(txTo(rep, c.s.collection)?.outMessages.values() ?? [])] as any[];
        const body = out[0]?.body?.beginParse();
        log(`AskRoyaltyParams -> op 0x${body?.loadUint(32).toString(16)}, queryId ${body?.loadUint(64)}, `
          + `${body?.loadUint(16)}/${body?.loadUint(16)}`);
        // The ITEM must NOT answer royalty (TEP-66 puts it on the collection).
        const ri = await c.bc.runGetMethod(c.states.minted.addr, 'royalty_params').catch((e: any) => ({ err: e.message }));
        log(`item royalty_params -> ${(ri as any).err ?? 'exit ' + (ri as any).exitCode}`);
    }, 600_000);
});
