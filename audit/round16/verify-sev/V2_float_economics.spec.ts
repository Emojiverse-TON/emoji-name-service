// Independent sweep at the seam between the NFT layer and registrar value:
// WHICH permissionless op, if any, is net-NEGATIVE for the registrar's float?
//
// This matters for R16V-1's severity. R16V-1's precondition ("drive slack
// negative") costs ~1,000 GRAM of escrowed bid capital if the only lever is the
// +5% bid ladder. If ANY permissionless op is net-negative for the registrar,
// the same deficit is reachable for pocket change and the abort-refund strand
// (V1 test E) stops being exotic.
//
// Every op is measured as: (registrar balance delta) - (registrar escrow delta),
// i.e. the change in slack, at the mainnet fee schedule with MAX_RESOLVERS live.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, toNano } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    deployStack, GRAM, register, wire, num, balOf, item, exitOrRefusal,
    regNameHash, uriSuffixCell, ATT_PURPOSE, attest, pushTermBody, adoptItemBody,
    ADOPT_ITEM_MIN_VALUE,
} from '../nft/_h';
import { legacyFees, g } from '../value/_lib';
import {
    addResolverBody, placeBidBody, settleAuctionBody, startAuctionBody,
    commitBody, commitmentHash, sweepCommitmentBody, withdrawFeesBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { transferBody, resyncOwnerBody } from '../../../wrappers/EmojiNft';

const D = (b: bigint) => (b < 0n ? `LOSS ${g(-b)}` : `gain ${g(b)}`);

describe('float economics of the permissionless surface (registrar slack delta per op)', () => {
    it('measures every op an unprivileged party can send repeatedly', async () => {
        const s = await deployStack({ fund: '50' });
        legacyFees(s.bc);
        await wire(s);
        // MAX_RESOLVERS = 3 live — the shape AUCTION_OPS_RESERVE/SYNC reserve is sized for
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: addResolverBody(new Address(0, Buffer.alloc(32, 0xa1))) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: addResolverBody(new Address(0, Buffer.alloc(32, 0xa2))) });
        expect(await num(s, s.registrar, 'resolverCount')).toBe(3n);

        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const h = await register(s, '🦄🐉', 2, alice);

        const slack = async () =>
            (await balOf(s, s.registrar)) - (await num(s, s.registrar, 'totalEscrowedBids'));

        async function measure(label: string, fn: () => Promise<any>) {
            const b0 = await slack();
            const res = await fn();
            const b1 = await slack();
            console.log(`  ${label.padEnd(46)} slack ${D(b1 - b0)}`);
            return { delta: b1 - b0, res };
        }

        console.log('--- permissionless ops, registrar float delta each ---');

        // 1. NFT transfer -> collection -> OwnerSynced -> 3-resolver fan-out.
        //    Funded ONLY by the item's NOTIFY_VALUE (a constant in another contract).
        let owner = alice, next = bob;
        for (let i = 0; i < 3; i++) {
            await measure(`OwnerSynced (NFT transfer #${i + 1}, min value)`, async () => {
                const r = await owner.send({
                    to: item(s, h), value: GRAM('0.21'),      // NOTIFY_VALUE + MIN_TRANSFER_GAS
                    body: transferBody({ newOwner: next.address, responseDestination: owner.address,
                                         forwardTonAmount: 0n, forwardPayload: null }),
                });
                return r;
            });
            [owner, next] = [next, owner];
        }

        // 2. permissionless ResyncOwner on the item (heals a desync; same fan-out)
        await measure('ResyncOwner (item, min value, any caller)', () =>
            bob.send({ to: item(s, h), value: GRAM('0.21'), body: resyncOwnerBody() }));

        // 3. PushTerm / AdoptItem — permissionless, forward PAY_FEES_SEPARATELY
        await measure('PushTerm (min value 0.07)', () =>
            bob.send({ to: s.registrar, value: GRAM('0.07'), body: pushTermBody(h) }));
        await measure('AdoptItem (min value 0.10)', () =>
            bob.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE, body: adoptItemBody(h) }));

        // 4. refused ops — do they pay for themselves? (CARRY_ALL_REMAINING refunds)
        await measure('rejected PlaceBid (no such auction)', () =>
            bob.send({ to: s.registrar, value: GRAM('1'), body: placeBidBody(12345n) }));
        await measure('rejected SettleAuction (no such auction)', () =>
            bob.send({ to: s.registrar, value: GRAM('1'), body: settleAuctionBody(12345n) }));
        await measure('unknown opcode (refunded)', () =>
            bob.send({ to: s.registrar, value: GRAM('1'),
                       body: beginCell().storeUint(0xdeadbeef, 32).endCell() }));
        await measure('rejected PushTerm (name not found)', () =>
            bob.send({ to: s.registrar, value: GRAM('1'), body: pushTermBody(999n) }));

        // 5. Commit + SweepCommitment round trip (the R14-2 bounty)
        const salt = 0x99n;
        const cm = commitmentHash(regNameHash('🐉'), salt, bob.address);
        await measure('Commit (0.05, min)', () =>
            bob.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(cm) }));
        s.bc.now! += 86400 + 10;
        await measure('SweepCommitment (bounty paid to sweeper)', () =>
            bob.send({ to: s.registrar, value: GRAM('0.02'), body: sweepCommitmentBody(cm) }));

        // 6. a bid on a live lot, for comparison (the R16V-1 lever)
        const hb = regNameHash('🐉');
        await s.admin.send({ to: s.registrar, value: GRAM('0.5'), body: startAuctionBody({
            nameHash: hb, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: 86400,
            name: '🐉', content: uriSuffixCell('🐉'),
            signature: attest(hb, 1, uriSuffixCell('🐉'), s.signer.secretKey, undefined, s.registrar, s.admin.address, 0n,
                              ATT_PURPOSE.startAuction) }) });
        await measure('first PlaceBid (no refund leg)', () =>
            s.bc.sendMessage(internal({ from: new Address(-1, Buffer.alloc(32, 5)), to: s.registrar,
                value: toNano('150'), body: placeBidBody(hb) })));
        const need = await num(s, s.registrar, 'minNextBid', [hb]);
        await measure('outbid a masterchain leader', () =>
            s.bc.sendMessage(internal({ from: new Address(-1, Buffer.alloc(32, 6)), to: s.registrar,
                value: need, body: placeBidBody(hb) })));
    }, 600000);
});
