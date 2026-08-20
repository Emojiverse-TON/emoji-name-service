/**
 * R31 / G — GAS ON THE HOT PATHS, AND THE MIN_TRANSFER_GAS FUNDING FLOOR.
 *
 * Every R31 guard sits on a path that runs on every message of its kind:
 *   R31-1  two comparisons that replaced two asserts on SetRecord /
 *          change_dns_record — same work on the happy path, a SEND on the
 *          refusal path where there used to be a throw.
 *   R31-2  one `contract.getAddress()` + address compare inside rejectAndRefund
 *          (refusal paths only), and one extra 32-bit compare in the `else` arm.
 *   R31-3  one `contract.getAddress()` + compare per guarded admin setter.
 *
 * The number that matters is R30-C's: AskTransfer asserts
 * `value >= fwd + NOTIFY_VALUE + MIN_TRANSFER_GAS` (0.02) and that 0.02 must
 * cover {this item's compute} + {two PAY_FEES_SEPARATELY forward fees}. R30-C
 * bisected the break at ~23x the live gas price. If R31 moved the item's compute
 * on AskTransfer, it moved that threshold.
 */
import { describe, it, expect } from 'vitest';
import { toNano, beginCell } from '@ton/core';
import {
    rig, register, log as elog, GRAM, gm, gasAt, verdict, flows, balOf,
    itemAddress, ITEM_CODE, scale, MAINNET_LIVE, gasCost,
} from '../../round30/economics/_e30';
import { transferBody, readNftData, itemSetRecordBody, getStaticDataBody, resyncOwnerBody } from '../../../wrappers/EmojiNft';
import { walletRecordCell, catId } from '../../../wrappers/EmojiResolverV2';
import { TAG, banner, changeDnsBody, walletRec, catOf } from './_r31';

const NAME = '\u{1F680}\u{1F319}';
const MIN_TRANSFER_GAS = 20_000_000n;
const NOTIFY_VALUE = 20_000_000n;
const log = (s = '') => console.log(`  [${TAG}] ${s}`);

async function tryTransfer(mul: number, den: number, value: bigint, fwd = 0n) {
    const sched = scale(MAINNET_LIVE, BigInt(mul), BigInt(den), `${mul}/${den}x live`);
    const r = await rig({ sched, fund: '200' });
    const reg = await register(r, { name: NAME, units: 2 });
    if (reg.exit !== 0) return { ok: false, why: `reveal exit ${reg.exit}`, sched } as any;
    const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);
    const res = await r.alice.send({ to: item, value,
        body: transferBody({ newOwner: r.bob.address, responseDestination: r.alice.address,
                             forwardTonAmount: fwd }) });
    const v = verdict(res, item);
    const owner = readNftData(await r.bc.runGetMethod(item, 'get_nft_data', [])
        .then((x: any) => x.stackReader)).owner;
    const moved = owner?.toString() === r.bob.address.toString();
    return { moved, exit: v.exit, action: v.action, aborted: v.aborted,
             itemGas: gasAt(res, item), sched };
}

describe(`R31/G — gas [${TAG}]`, () => {
    it('G1 — compute gas at the ITEM on every hot path', async () => {
        banner();
        const r = await rig({ sched: MAINNET_LIVE, fund: '200', withResolver: true });
        const reg = await register(r, { name: NAME, units: 2 });
        const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);
        const snap = r.bc.snapshot();

        const cases: [string, () => Promise<any>][] = [
            ['AskTransfer happy (fwd=0)', () => r.alice.send({ to: item, value: GRAM('0.1'),
                body: transferBody({ newOwner: r.bob.address, responseDestination: r.alice.address }) })],
            ['AskTransfer happy (fwd=0.05)', () => r.alice.send({ to: item, value: GRAM('0.2'),
                body: transferBody({ newOwner: r.bob.address, responseDestination: r.alice.address,
                                     forwardTonAmount: GRAM('0.05'), forwardPayload: beginCell().storeUint(1, 8).endCell() }) })],
            ['AskTransfer malformed body', () => r.alice.send({ to: item, value: GRAM('0.1'),
                body: beginCell().storeUint(0x5fcc3d14, 32).storeUint(0, 64).endCell() })],
            ['SetRecord happy', () => r.alice.send({ to: item, value: GRAM('0.06'),
                body: itemSetRecordBody({ category: catOf('g1'), record: walletRec(r.alice.address) }) })],
            ['SetRecord bad shape', () => r.alice.send({ to: item, value: GRAM('0.06'),
                body: beginCell().storeUint(0x7e5a9c02, 32).storeUint(0, 64).storeUint(1n, 256).endCell() })],
            ['change_dns_record happy', () => r.alice.send({ to: item, value: GRAM('0.06'),
                body: changeDnsBody(catOf('g2'), walletRec(r.alice.address)) })],
            ['change_dns_record bad shape', () => r.alice.send({ to: item, value: GRAM('0.06'),
                body: beginCell().storeUint(0x4eb1f0f9, 32).storeUint(1n, 256).endCell() })],
            ['change_dns_record key=0 (renew)', () => r.alice.send({ to: item, value: GRAM('0.02'),
                body: changeDnsBody(0n, null) })],
            ['AskStaticData', () => r.alice.send({ to: item, value: GRAM('0.05'), body: getStaticDataBody() })],
            ['ResyncOwner', () => r.alice.send({ to: item, value: GRAM('0.06'), body: resyncOwnerBody() })],
            ['unknown op', () => r.alice.send({ to: item, value: GRAM('0.05'),
                body: beginCell().storeUint(0xdeadbeef, 32).storeUint(0, 64).endCell() })],
            ['RejectedRefund inbound', () => r.alice.send({ to: item, value: GRAM('0.05'),
                body: beginCell().storeUint(0x7e3a11c5, 32).storeUint(0, 64).storeUint(465, 32).endCell() })],
            ['bodiless top-up', () => r.alice.send({ to: item, value: GRAM('0.05'), body: beginCell().endCell() })],
        ];
        log('');
        log('item path                          gas     nanoton @ live');
        for (const [n, run] of cases) {
            await r.bc.loadFrom(snap);
            const res = await run();
            const g = gasAt(res, item);
            log(`${n.padEnd(34)} ${String(g).padStart(6)}  ${gasCost(MAINNET_LIVE, g ?? 0n)}`);
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('G2 — compute gas at the COLLECTION and the RESOLVER on their hot paths', async () => {
        const r = await rig({ sched: MAINNET_LIVE, fund: '200', withResolver: true });
        const reg = await register(r, { name: NAME, units: 2 });
        const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);
        const snap = r.bc.snapshot();
        const cases: [string, any, () => Promise<any>][] = [
            ['collection: SyncOwner relay (via transfer)', r.collection, () => r.alice.send({ to: item,
                value: GRAM('0.1'),
                body: transferBody({ newOwner: r.bob.address, responseDestination: r.alice.address }) })],
            ['collection: unknown op', r.collection, () => r.alice.send({ to: r.collection, value: GRAM('0.1'),
                body: beginCell().storeUint(0xdeadbeef, 32).storeUint(0, 64).endCell() })],
            ['collection: RejectedRefund', r.collection, () => r.alice.send({ to: r.collection, value: GRAM('0.1'),
                body: beginCell().storeUint(0x7e3a11c5, 32).storeUint(0, 64).storeUint(465, 32).endCell() })],
            ['collection: op0 top-up', r.collection, () => r.alice.send({ to: r.collection, value: GRAM('0.1'),
                body: beginCell().storeUint(0, 32).storeStringTail('gm').endCell() })],
            ['collection: ChangeAdmin(bob)', r.collection, () => r.admin.send({ to: r.collection, value: GRAM('0.1'),
                body: beginCell().storeUint(0x94e81068, 32).storeUint(0, 64).storeAddress(r.bob.address).endCell() })],
            ['resolver: unknown op', r.resolver, () => r.alice.send({ to: r.resolver, value: GRAM('0.1'),
                body: beginCell().storeUint(0xdeadbeef, 32).storeUint(0, 64).endCell() })],
            ['resolver: RejectedRefund', r.resolver, () => r.alice.send({ to: r.resolver, value: GRAM('0.1'),
                body: beginCell().storeUint(0x7e3a11c5, 32).storeUint(0, 64).storeUint(465, 32).endCell() })],
            ['resolver: op0 top-up', r.resolver, () => r.alice.send({ to: r.resolver, value: GRAM('0.1'),
                body: beginCell().storeUint(0, 32).storeStringTail('gm').endCell() })],
            ['resolver: ChangeAdmin(bob)', r.resolver, () => r.admin.send({ to: r.resolver, value: GRAM('0.1'),
                body: beginCell().storeUint(0x94e81068, 32).storeUint(0, 64).storeAddress(r.bob.address).endCell() })],
        ];
        log('');
        log('path                                        gas');
        for (const [n, at, run] of cases) {
            await r.bc.loadFrom(snap);
            const res = await run();
            log(`${n.padEnd(43)} ${String(gasAt(res, at)).padStart(6)}`);
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('G3 — dnsresolve and the other get methods', async () => {
        const r = await rig({ sched: MAINNET_LIVE, fund: '200', withResolver: true });
        const reg = await register(r, { name: NAME, units: 2 });
        const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);
        await r.alice.send({ to: item, value: GRAM('0.06'),
            body: changeDnsBody(catOf('wallet'), walletRec(r.alice.address)) });
        log('');
        for (const [n, at, m, args] of [
            ['item.dnsresolve(cat)', item, 'dnsresolve',
                [{ type: 'slice', cell: beginCell().storeUint(0, 8).endCell() },
                 { type: 'int', value: catOf('wallet') }]] as const,
            ['item.dnsresolve(0)', item, 'dnsresolve',
                [{ type: 'slice', cell: beginCell().storeUint(0, 8).endCell() },
                 { type: 'int', value: 0n }]] as const,
            ['item.get_nft_data', item, 'get_nft_data', []] as const,
            ['item.get_records', item, 'get_records', []] as const,
            ['collection.royalty_params', r.collection, 'royalty_params', []] as const,
            ['resolver.version', r.resolver, 'version', []] as const,
        ]) {
            const g = await r.bc.runGetMethod(at as any, m, args as any);
            log(`${n.padEnd(30)} gasUsed=${(g as any).gasUsed}`);
        }
        expect(true).toBe(true);
    }, 900_000);

    it('G4 — R30-C re-run: the gas price at which MIN_TRANSFER_GAS stops covering the transfer', async () => {
        const floor = NOTIFY_VALUE + MIN_TRANSFER_GAS;     // 0.04
        log('');
        log(`asserted minimum transfer value (fwd=0): ${gm(floor)}`);
        log('mult   moved  exit  action  aborted  itemGas  gasCost');
        for (const [mul, den] of [[1, 1], [6, 1], [12, 1], [20, 1], [21, 1], [22, 1],
                                  [23, 1], [24, 1], [25, 1], [30, 1]] as const) {
            const t = await tryTransfer(mul, den, floor);
            log(`${String(mul + 'x').padStart(5)}  ${String(t.moved).padEnd(6)} ${String(t.exit).padStart(4)}  `
              + `${String(t.action).padStart(6)}  ${String(t.aborted).padEnd(7)}  ${String(t.itemGas).padStart(7)}  `
              + `${gasCost(t.sched, t.itemGas ?? 0n)}`);
        }
        const live = await tryTransfer(1, 1, floor);
        const legacy = await tryTransfer(6, 1, floor);
        expect(live.moved).toBe(true);
        expect(legacy.moved).toBe(true);
    }, 1_800_000);
});
