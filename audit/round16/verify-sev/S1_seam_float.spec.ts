// INDEPENDENT SWEEP — the seam between "NFT layer" and "registrar value".
//
// The five angle agents each audited one contract's behaviour. Value
// conservation ACROSS the four contracts is nobody's angle: the registrar's
// float was measured (R13-3/V7-1), but the COLLECTION and the RESOLVER are pure
// relays with fixed-constant budgets set in a *different* contract, and both are
// reachable by permissionless traffic. If either is net-negative per relay, any
// unprivileged party can bleed it to the point where the relay stops — which is
// the mint path (names issued with no NFT) and the sync path (a sold name that
// still resolves to the seller).
import { describe, it, expect } from 'vitest';
import { Address, beginCell } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    deployStack, GRAM, register, wire, num, balOf, item, exitOf,
} from '../nft/_h';
import { legacyFees, g } from '../value/_lib';
import { addResolverBody, renewV2Body, pushTermBody, adoptItemBody,
         ADOPT_ITEM_MIN_VALUE } from '../../../wrappers/EmojiRegistrarV4';
import { transferBody, resyncOwnerBody } from '../../../wrappers/EmojiNft';

describe('SWEEP — cross-contract float conservation on the permissionless paths', () => {
    it('registrar / collection / item / resolver, per repeated op', async () => {
        const s = await deployStack({ fund: '50' });
        legacyFees(s.bc);
        await wire(s);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: addResolverBody(new Address(0, Buffer.alloc(32, 0xa1))) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: addResolverBody(new Address(0, Buffer.alloc(32, 0xa2))) });

        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const h = await register(s, '🦄🐉', 2, alice);
        const itA = item(s, h);
        const who = { registrar: s.registrar, collection: s.collection, item: itA, resolver: s.resolver };

        const snap = async () => {
            const o: Record<string, bigint> = {};
            for (const [k, a] of Object.entries(who)) o[k] = await balOf(s, a);
            return o;
        };
        async function measure(label: string, fn: () => Promise<any>) {
            const b0 = await snap(); await fn(); const b1 = await snap();
            const parts = Object.keys(who).map(k => {
                const d = b1[k] - b0[k];
                return `${k}=${d < 0n ? '-' : '+'}${g(d < 0n ? -d : d)}`;
            });
            console.log(`  ${label.padEnd(34)} ${parts.join('  ')}`);
            return Object.fromEntries(Object.keys(who).map(k => [k, b1[k] - b0[k]]));
        }

        console.log('--- per-op balance delta of each contract (mainnet fees, 3 resolvers) ---');
        let owner = alice, next = bob;
        const deltas: any[] = [];
        for (let i = 0; i < 4; i++) {
            deltas.push(await measure(`NFT transfer #${i + 1} (min value)`, () =>
                owner.send({ to: itA, value: GRAM('0.21'),
                    body: transferBody({ newOwner: next.address, responseDestination: owner.address,
                        forwardTonAmount: 0n, forwardPayload: null }) })));
            [owner, next] = [next, owner];
        }
        deltas.push(await measure('ResyncOwner (min value)', () =>
            bob.send({ to: itA, value: GRAM('0.21'), body: resyncOwnerBody() })));
        deltas.push(await measure('PushTerm (min value)', () =>
            bob.send({ to: s.registrar, value: GRAM('0.07'), body: pushTermBody(h) })));
        deltas.push(await measure('AdoptItem (min value)', () =>
            bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE, body: adoptItemBody(h) })));
        const price = await num(s, s.registrar, 'priceRenew', [2n, 1n]);
        deltas.push(await measure('RenewName (exact min)', async () => {
            const opsQ = 20_000_000n + 4n * 2_000_000n + 3n * 12_000_000n + 50_000_000n;
            return bob.send({ to: s.registrar, value: price + opsQ, body: renewV2Body({ nameHash: h, numYears: 1 }) });
        }));

        // A contract that LOSES on a repeatable permissionless op is drainable.
        for (const d of deltas) {
            for (const k of ['collection', 'resolver'] as const) {
                expect(d[k], `${k} must not be net-negative on a permissionless op`).toBeGreaterThanOrEqual(-1_000_000n);
            }
        }

        // How far does the collection's own float go? Hammer the transfer path.
        const c0 = await balOf(s, s.collection);
        for (let i = 0; i < 30; i++) {
            await owner.send({ to: itA, value: GRAM('0.21'),
                body: transferBody({ newOwner: next.address, responseDestination: owner.address,
                    forwardTonAmount: 0n, forwardPayload: null }) });
            [owner, next] = [next, owner];
        }
        const c1 = await balOf(s, s.collection);
        console.log(`[SWEEP] collection float over 30 more transfers: ${g(c0)} -> ${g(c1)} (${c1 >= c0 ? 'net gain' : 'NET LOSS'})`);
        console.log(`[SWEEP] item float after 34 transfers: ${g(await balOf(s, itA))} (floor 0.05)`);
        console.log(`[SWEEP] resolver float: ${g(await balOf(s, s.resolver))}`);
    }, 600000);
});
