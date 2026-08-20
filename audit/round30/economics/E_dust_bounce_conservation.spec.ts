// R30-E. DUST, BOUNCE, AND PER-OP VALUE CONSERVATION.
//
// Assignment items #1 and #10, run as one sweep: send 1 nanoton to EVERY handler
// of every contract, then send a BOUNCED message to every handler, and after
// each one ask the only question that matters for an immutable contract holding
// other people's money:
//
//     did the contract's balance go DOWN by more than the fees it paid?
//
// A contract that answers a 1-nanoton message by sending out 0.02 GRAM is a free
// drain: the attacker's cost is one wallet fee and the victim is the contract's
// float. A contract that ABSORBS a 1-nanoton message is fine (nothing was
// promised). A contract that THROWS on a bounced message is a bug (TON re-bounces
// nothing, so the value is simply gone, and a bounce arriving at a handler that
// throws can strand a legitimate refund).
import { describe, it, expect } from 'vitest';
import { internal } from '@ton/sandbox';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import {
    rig, register, log, GRAM, gm, balOf, stateOf, itemAddress, ITEM_CODE, flows,
    verdict, Rig,
} from './_e30';

// Every opcode each contract declares an ingress arm for, plus the five the
// registrar EMITS (which have no ingress arm and hit the `else` refusal).
const REGISTRAR_OPS: [string, number][] = [
    ['Commit', 0x10], ['Reveal', 0x11], ['RenewName', 0x02], ['WithdrawFees', 0x04],
    ['UpdateSigner', 0x05], ['ApplySigner', 0x06], ['CancelSigner', 0x07],
    ['SetNftCollection', 0x0a], ['ConfirmNftCollection', 0x2a], ['CancelNftCollection', 0x2b],
    ['AddResolver', 0x0b], ['RemoveResolver', 0x0c], ['SetFirstYearPrice', 0x0d],
    ['SetFeeDestination', 0x0e], ['SetCommitTiming', 0x0f], ['InitiateAdminTransfer', 0x20],
    ['AcceptAdminTransfer', 0x21], ['CancelAdminTransfer', 0x22], ['SetAdminTimelock', 0x23],
    ['SetReferralBps', 0x24], ['MakePermanent', 0x4b], ['LockPrices', 0x4e],
    ['SetPermanentPrice', 0x4c], ['SetPartner', 0x4a], ['RemovePartner', 0x4d],
    ['SetReferrerRate', 0x25], ['RemoveReferrerRate', 0x26], ['StartAuction', 0x40],
    ['PlaceBid', 0x41], ['SettleAuction', 0x42], ['CancelAuction', 0x43],
    ['SetNormalizationPolicy', 0x48], ['LockNormalizationPolicy', 0x49],
    ['AdminMint', 0x44], ['AdminImport', 0x45], ['LockImports', 0x4f],
    ['SweepCommitment', 0x27], ['PushTerm', 0x28], ['AdoptItem', 0x29],
    ['OwnerSynced', 0x5ea3cc24], ['OutbidNotification', 0x557cea20],
    ['SweepBounty', 0x5be3a077], ['RejectedRefund', 0x7e3a11c5],
    ['MintFwd(emitted)', 0x1f04537a], ['SyncNameOwnerFwd(emitted)', 0xb2033a58],
    ['UpdateExpiryReqFwd(emitted)', 0x3c81aa02],
    ['unknown-op', 0xdeadbeef], ['empty-body', -1],
];
const ITEM_OPS: [string, number][] = [
    ['AskTransfer', 0x5fcc3d14], ['OwnershipAssigned', 0x05138d91], ['Excesses', 0xd53276db],
    ['AskStaticData', 0x2fcb26a2], ['RejectedRefund', 0x7e3a11c5],
    ['ReportStaticData', 0x8b771735], ['InitOrReassign', 0x2b71c34f],
    ['UpdateExpiry', 0x3c81aa02], ['SyncOwner', 0x4d92bb13], ['ResyncOwner', 0x7e5a9c01],
    ['SetRecord', 0x7e5a9c02], ['ChangeDnsRecord', 0x4eb1f0f9],
    ['unknown-op', 0xdeadbeef], ['empty-body', -1],
];
const COLLECTION_OPS: [string, number][] = [
    ['Mint', 0x1f04537a], ['UpdateExpiryReq', 0x3c81aa02], ['SyncOwner', 0x4d92bb13],
    ['OwnerSynced', 0x5ea3cc24], ['AskRoyaltyParams', 0x693d3950],
    ['ConfirmNftCollection', 0x2a], ['AnnounceMinter', 0x61b4dd3d],
    ['RejectedRefund', 0x7e3a11c5], ['ChangeAdmin', 0x94e81068], ['AcceptAdmin', 0x94e81069],
    ['CancelAdmin', 0x94e8106a], ['ApplyMinter', 0x61b4dd36], ['LockHandover', 0x61b4dd38],
    ['CancelMinter', 0x61b4dd37], ['SetMinter', 0x61b4dd35], ['SetResolver', 0x61b4dd3a],
    ['ApplyResolver', 0x61b4dd3b], ['CancelResolver', 0x61b4dd3c], ['SetContent', 0x72c5ee46],
    ['SetRoyalty', 0x83d6ff57], ['ApplyContent', 0x72c5ee47], ['CancelContent', 0x72c5ee48],
    ['ApplyRoyalty', 0x83d6ff58], ['CancelRoyalty', 0x83d6ff59],
    ['unknown-op', 0xdeadbeef], ['empty-body', -1],
];
const RESOLVER_OPS: [string, number][] = [
    ['SyncNameOwner', 0xb2033a58], ['UpdateNameExpiry', 0x9f81b3d2], ['DeleteName', 0xc3144b69],
    ['SetRecord', 0xd4255c7a], ['RejectedRefund', 0x7e3a11c5], ['ChangeAdmin', 0x94e81068],
    ['AcceptAdmin', 0x94e81069], ['CancelAdmin', 0x94e8106a], ['ApplyRegistrar', 0xe5366d8c],
    ['LockHandover', 0xe5366d8e], ['CancelRegistrar', 0xe5366d8d], ['SetRegistrar', 0xe5366d8b],
    ['unknown-op', 0xdeadbeef], ['empty-body', -1],
];

/** op-only body plus a queryId, which is the smallest thing that parses. */
const body = (op: number) => op < 0
    ? beginCell().endCell()
    : beginCell().storeUint(op >>> 0, 32).storeUint(0, 64).endCell();

interface Probe {
    name: string; op: number; delta: bigint; out: bigint; exit?: number;
    aborted?: boolean; state: string;
}

/** Deliver one raw internal message and report the target's balance delta. */
async function probe(r: Rig, to: Address, name: string, op: number,
                     opts: { value: bigint; bounced?: boolean; from?: Address }): Promise<Probe> {
    const before = await balOf(r.bc, to);
    const res = await r.bc.sendMessage(internal({
        from: opts.from ?? r.mallory.address, to, value: opts.value,
        body: body(op), bounced: opts.bounced ?? false,
    }));
    const after = await balOf(r.bc, to);
    let out = 0n;
    for (const f of flows(res)) if (f.src === to.toString()) out += f.value;
    const v = verdict(res, to);
    return {
        name, op, delta: after - before, out, exit: v.exit, aborted: v.aborted,
        state: await stateOf(r.bc, to),
    };
}

async function fullRig() {
    const r = await rig({ withResolver: true, fund: '200' });
    // wire the resolver so its handlers are reachable in a realistic config
    const { addResolverBody } = await import('../../../wrappers/EmojiRegistrarV4');
    await r.admin.send({ to: r.registrar, value: GRAM('0.3'), body: addResolverBody(r.resolver) });
    const reg = await register(r, { name: '\u{1F680}\u{1F319}', units: 2 });
    return { r, reg, item: itemAddress(ITEM_CODE(), reg.nameHash, r.collection) };
}

describe('R30-E · dust to every handler', () => {
    it('E1 one nanoton to every op of all four contracts — does anything pay out?', async () => {
        const { r, item } = await fullRig();
        const targets: [string, Address, [string, number][]][] = [
            ['registrar', r.registrar, REGISTRAR_OPS],
            ['collection', r.collection, COLLECTION_OPS],
            ['item', item, ITEM_OPS],
            ['resolver', r.resolver, RESOLVER_OPS],
        ];
        const bad: string[] = [];
        for (const [label, addr, ops] of targets) {
            log(`--- ${label} ---`);
            for (const [name, op] of ops) {
                const p = await probe(r, addr, name, op, { value: 1n });
                const drained = p.delta < 0n;
                if (drained || p.out > 1n) {
                    bad.push(`${label}.${name}: delta ${gm(p.delta)} out ${gm(p.out)} exit ${p.exit}`);
                    log(`  !! ${name.padEnd(28)} delta ${gm(p.delta).padStart(14)} `
                      + `out ${gm(p.out).padStart(14)} exit ${p.exit} aborted ${p.aborted}`);
                } else if (p.state !== 'active') {
                    bad.push(`${label}.${name}: state became ${p.state}`);
                    log(`  !! ${name.padEnd(28)} state -> ${p.state}`);
                }
            }
            log(`  (${ops.length} ops probed; only anomalies printed)`);
        }
        if (bad.length) { log(''); log('ANOMALIES:'); for (const b of bad) log('  ' + b); }
        // A 1-nanoton message must never make a contract poorer than the fee it
        // pays, and must never buy an outbound message worth more than 1 nanoton.
        expect(bad).toEqual([]);
    }, 900_000);

    it('E2 a BOUNCED message to every op — nothing throws, nothing pays out', async () => {
        const { r, item } = await fullRig();
        const targets: [string, Address, [string, number][]][] = [
            ['registrar', r.registrar, REGISTRAR_OPS],
            ['collection', r.collection, COLLECTION_OPS],
            ['item', item, ITEM_OPS],
            ['resolver', r.resolver, RESOLVER_OPS],
        ];
        const bad: string[] = [];
        for (const [label, addr, ops] of targets) {
            for (const [name, op] of ops) {
                // a real bounce carries the value that failed to be delivered
                const p = await probe(r, addr, name, op, { value: GRAM('0.05'), bounced: true });
                if (p.out > 0n) {
                    bad.push(`${label}.${name}: a BOUNCE produced ${gm(p.out)} of out-messages`);
                }
                if (p.exit !== undefined && p.exit !== 0) {
                    bad.push(`${label}.${name}: bounce handler exit ${p.exit}`);
                }
                if (p.delta < 0n) bad.push(`${label}.${name}: bounce made it poorer ${gm(p.delta)}`);
            }
            log(`${label}: ${ops.length} bounced ops probed`);
        }
        if (bad.length) { log('ANOMALIES:'); for (const b of bad) log('  ' + b); }
        expect(bad).toEqual([]);
    }, 900_000);

    it('E3 a REAL-sized message to every op from a stranger — net effect on the float', async () => {
        // 0.05 GRAM, unbounced, from a nobody. This is the shape a confused wallet
        // or a hostile script produces. The question is the same: net drain?
        const { r, item } = await fullRig();
        const targets: [string, Address, [string, number][]][] = [
            ['registrar', r.registrar, REGISTRAR_OPS],
            ['collection', r.collection, COLLECTION_OPS],
            ['item', item, ITEM_OPS],
            ['resolver', r.resolver, RESOLVER_OPS],
        ];
        const drains: string[] = [];
        for (const [label, addr, ops] of targets) {
            for (const [name, op] of ops) {
                const p = await probe(r, addr, name, op, { value: GRAM('0.05') });
                if (p.delta < 0n) {
                    drains.push(`${label}.${name}: 0.05 in, net ${gm(p.delta)}, out ${gm(p.out)}, `
                        + `exit ${p.exit}`);
                }
            }
        }
        if (drains.length) { log('NET-NEGATIVE HANDLERS (0.05 GRAM in):'); for (const d of drains) log('  ' + d); }
        else log('no handler is net-negative on a 0.05 GRAM stranger message');
        expect(drains).toEqual([]);
    }, 900_000);
});
