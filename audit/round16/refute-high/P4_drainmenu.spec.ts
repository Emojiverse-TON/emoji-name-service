import { announceMinterBody } from '../../../wrappers/EmojiNft';
// P4 — is the masterchain outbid cycle really the cheapest way to push the
// registrar's slack negative? Menu of every permissionless op, each driven at
// EXACTLY its own advertised floor, measuring the registrar's net balance delta.
// A net-negative op would make the deficit free (no capital, no bidding).
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, toNano, beginCell } from '@ton/core';
import {
    deployStack, sigUntil, regNameHash, uriSuffixCell, ATT_PURPOSE, exitOrRefusal,
    registerOps, attest,
} from '../../../tests/_fixture';
import {
    signAttestationV2, commitBody, commitmentHash, revealBody, setNftCollectionBody,
    pushTermBody, adoptItemBody, placeBidBody, settleAuctionBody, sweepCommitmentBody,
    renewV2Body, DEFAULT_PRICES,
} from '../../../wrappers/EmojiRegistrarV4';
import { legacyFees, phases, received, bal, getInt, g } from './_rig';

const NM = '\u{1F680}\u{1F319}';
const H = regNameHash(NM);

describe('P4 · the drain menu', () => {
    let s: any, spam: any;

    beforeAll(async () => {
        s = await deployStack({ fund: '50', withResolver: false });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: toNano('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: toNano('0.2'), body: announceMinterBody() });
        const buyer = await s.bc.treasury('b4', { balance: toNano('100000') });
        await buyer.send({ to: s.registrar, value: toNano('0.05'),
            body: commitBody(commitmentHash(H, 1n, buyer.address)) });
        s.bc.now! += 120;
        const ops = await registerOps(s.bc, s.registrar, NM);
        const r = await buyer.send({ to: s.registrar, value: DEFAULT_PRICES.p2 + ops + toNano('1'),
            body: revealBody({ nameHash: H, salt: 1n, emojiCount: 2, numYears: 1,
                newOwner: buyer.address, name: NM, content: uriSuffixCell(NM),
                signature: attest(H, 2, uriSuffixCell(NM), s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
        expect(exitOrRefusal(r, s.registrar)).toBe(0);
        spam = await s.bc.treasury('spam', { balance: toNano('100000') });
    }, 300000);

    async function probe(label: string, value: string, body: any, times = 3) {
        const before = await bal(s.bc, s.registrar);
        let code: any;
        for (let i = 0; i < times; i++) {
            const r = await spam.send({ to: s.registrar, value: toNano(value), body });
            code = exitOrRefusal(r, s.registrar);
        }
        const after = await bal(s.bc, s.registrar);
        const per = (after - before) / BigInt(times);
        console.log(`  ${label.padEnd(42)} @${value.padStart(6)}  code=${String(code).padStart(4)}  `
                  + `net/call = ${per >= 0n ? '+' : ''}${g(per)}`);
        return per;
    }

    it('P4.1 every permissionless op at its floor, net effect on the registrar', async () => {
        console.log('\n[P4.1] registrar NET balance change per call (negative = the caller drains it):');
        // PushTerm at exactly EXPIRY_VALUE + PUSH_TERM_GAS
        await probe('PushTerm @ floor (0.05+0.02)', '0.07', pushTermBody(H));
        // AdoptItem at exactly MINT_VALUE + PUSH_TERM_GAS
        await probe('AdoptItem @ floor (0.08+0.02)', '0.10', adoptItemBody(H));
        // rejected ops: refundAndStop is CARRY_ALL_REMAINING, so should be net 0
        await probe('PlaceBid on a nonexistent lot', '1', placeBidBody(12345n));
        await probe('SettleAuction on a nonexistent lot', '0.05', settleAuctionBody(12345n));
        await probe('RenewName on an unknown name', '60', renewV2Body({ nameHash: 999n, numYears: 1 }));
        await probe('SweepCommitment on nothing', '0.05', sweepCommitmentBody(4242n));
        await probe('plain top-up (empty body)', '0.05', beginCell().endCell());
    }, 300000);
});
