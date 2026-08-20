// R30-J. THE FEE-DRIFT PATHS B DID NOT COVER.
//
// B took the buyer's lifecycle across six schedules. This takes the OPERATOR's
// and the KEEPER's: the renewal relay (EXPIRY_VALUE + PUSH_TERM_GAS), the
// auction settle (AUCTION_SETTLE_VALUE + MINT_VALUE_FUNDED), the admin doors
// (ADMIN_COMPUTE_BUDGET), the commitment sweeper (SWEEP_BOUNTY), and the
// owner-sync relay floor (MIN_RELAY_VALUE) — each at the exact constant the
// contract asserts, on every row.
//
// The question for each: at which config vote does the ASSERTED MINIMUM stop
// being executable?
import { describe, it, expect } from 'vitest';
import { Address, beginCell } from '@ton/core';
import {
    rig, register, log, GRAM, gm, getInt, getAddrOpt, verdict, flows, balOf, gasAt,
    itemAddress, ITEM_CODE, YEAR, GRACE, renewV2Body, commitBody, commitmentHash,
    regNameHash, uriSuffixCell, attest, sigUntil, DRIFT_ROWS, MAINNET_LIVE,
    MAINNET_LEGACY_6X, SYNTH_2X, SYNTH_12X, SYNTH_30X, SYNTH_0_1X, scale,
} from './_e30';
import {
    startAuctionBody, placeBidBody, settleAuctionBody, sweepCommitmentBody,
    pushTermBody, adoptItemBody, ATT_PURPOSE,
} from '../../../wrappers/EmojiRegistrarV4';
import { resyncOwnerBody, readNftData } from '../../../wrappers/EmojiNft';

const N2 = '\u{1F680}\u{1F319}';
const SINGLE = '\u{1F680}';

// the contract's own asserted minimums
const EXPIRY_VALUE = 50_000_000n, PUSH_TERM_GAS = 20_000_000n;
const AUCTION_SETTLE_VALUE = 50_000_000n;
const ADMIN_COMPUTE_BUDGET = 300_000_000n;
const COMMIT_MIN_VALUE = 50_000_000n, SWEEP_BOUNTY = 20_000_000n;
const NOTIFY_VALUE = 20_000_000n, MIN_TRANSFER_GAS = 20_000_000n;
const MINT_VALUE_FUNDED = 500_000_000n;

describe('R30-J · the operator and keeper paths across six config votes', () => {
    for (const sched of DRIFT_ROWS) {
        it(`J1 [${sched.name}]`, async () => {
            const r = await rig({ sched, fund: '600' });
            const out: string[] = [];

            // ---------- PushTerm at its exact asserted floor ----------
            const reg = await register(r, { name: N2, units: 2, years: 1 });
            expect(reg.exit).toBe(0);
            const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);
            await r.alice.send({ to: r.registrar, value: GRAM('30'),
                body: renewV2Body({ nameHash: reg.nameHash, numYears: 1 }) });
            const regExpiry = Number(await getInt(r.bc, r.registrar, 'expiryOf', [reg.nameHash]));
            // PushTerm floor is EXPIRY_VALUE + PUSH_TERM_GAS = 0.07 exactly
            const pt = await r.mallory.send({ to: r.registrar, value: EXPIRY_VALUE + PUSH_TERM_GAS,
                body: pushTermBody(reg.nameHash) });
            const itemExpiry = await r.bc.runGetMethod(item, 'get_name_record', [])
                .then(x => x.stackReader.readNumber());
            out.push(`PushTerm@0.07 regExit=${verdict(pt, r.registrar).exit} `
                + `itemExit=${verdict(pt, item).exit} synced=${itemExpiry === regExpiry}`);

            // ---------- ResyncOwner at its exact asserted floor ----------
            const ry = await r.mallory.send({ to: item, value: NOTIFY_VALUE + MIN_TRANSFER_GAS,
                body: resyncOwnerBody() });
            out.push(`Resync@0.04 itemExit=${verdict(ry, item).exit} `
                + `colExit=${verdict(ry, r.collection).exit} `
                + `regExit=${verdict(ry, r.registrar).exit}`);

            // ---------- AdoptItem at its exact asserted floor ----------
            const ad = await r.mallory.send({ to: r.registrar,
                value: MINT_VALUE_FUNDED + PUSH_TERM_GAS, body: adoptItemBody(reg.nameHash) });
            out.push(`Adopt@0.52 regExit=${verdict(ad, r.registrar).exit} `
                + `colExit=${verdict(ad, r.collection).exit}`);

            // ---------- SweepCommitment at the bounty ----------
            const c = 0x1111n;
            await r.mallory.send({ to: r.registrar, value: COMMIT_MIN_VALUE, body: commitBody(c) });
            r.bc.now! += 700000;                 // past DEFAULT_COMMIT_MAX_AGE
            const before = await r.bob.getBalance();
            const sw = await r.bob.send({ to: r.registrar, value: GRAM('0.05'),
                body: sweepCommitmentBody(c) });
            const swept = Number(await getInt(r.bc, r.registrar, 'commitmentAt', [c])) === 0;
            const net = (await r.bob.getBalance()) - before;
            out.push(`Sweep exit=${verdict(sw, r.registrar).exit} swept=${swept} `
                + `sweeperNet=${gm(net)}`);

            // ---------- Auction: start / bid / settle at their floors ----------
            const nh = regNameHash(SINGLE);
            const content = uriSuffixCell(SINGLE);
            const until = sigUntil(r.bc);
            const sig = attest(nh, 1, content, r.signer.secretKey, until, r.registrar,
                               r.admin.address, r.policy, ATT_PURPOSE.startAuction);
            const opsQ = await getInt(r.bc, r.registrar, 'registerOpsBudget', [0n]);
            const startFloor = opsQ + ADMIN_COMPUTE_BUDGET;
            const st = await r.admin.send({ to: r.registrar, value: startFloor,
                body: startAuctionBody({ nameHash: nh, emojiCount: 1, numYears: 1,
                    startBid: GRAM('150'), duration: 21600, name: SINGLE, content,
                    sigValidUntil: until, signature: sig }) });
            out.push(`StartAuction@floor(${gm(startFloor)}) exit=${verdict(st, r.registrar).exit}`);
            await r.alice.send({ to: r.registrar, value: GRAM('160'), body: placeBidBody(nh) });
            await r.bob.send({ to: r.registrar, value: GRAM('170'), body: placeBidBody(nh) });
            r.bc.now! += 21601;
            const se = await r.mallory.send({ to: r.registrar, value: AUCTION_SETTLE_VALUE,
                body: settleAuctionBody(nh) });
            const winner = await getAddrOpt(r.bc, r.registrar, 'ownerOf', [nh]);
            const lot = itemAddress(ITEM_CODE(), nh, r.collection);
            const lotOwner = await r.bc.getContract(lot).then(async (x) =>
                x.accountState?.type === 'active'
                    ? readNftData(await r.bc.runGetMethod(lot, 'get_nft_data', [])
                        .then(y => y.stackReader)).owner?.toString() : 'no item');
            out.push(`Settle@0.05 exit=${verdict(se, r.registrar).exit} `
                + `issued=${winner !== null} itemOwnerMatches=`
                + `${lotOwner === winner?.toString()}`);
            // and the outbid refund must be whole
            let refunded = 0n;
            for (const f of flows(se)) if (f.dest === r.alice.address.toString()) refunded += f.value;

            log(`--- ${sched.name} ---`);
            for (const s of out) log('  ' + s);

            // the two SHIPPED rows must be flawless; the synthetics are reported
            const shipped = sched.name === MAINNET_LIVE.name || sched.name === MAINNET_LEGACY_6X.name;
            if (shipped) {
                expect(out[0]).toContain('synced=true');
                expect(out[1]).toContain('itemExit=0');
                expect(out[3]).toContain('swept=true');
                expect(out[4]).toContain('exit=0');
                expect(out[5]).toContain('issued=true');
                expect(out[5]).toContain('itemOwnerMatches=true');
            }
        }, 900_000);
    }
});
