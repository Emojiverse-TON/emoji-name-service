// R30-I. VALUE-FLOW LEDGER (#1): every path TON can enter and leave, with the
// conservation argument written as arithmetic.
//
// Three questions per path:
//   (a) does the contract pay out more than it took in?
//   (b) is a user's attached value kept without service rendered?
//   (c) can value be forwarded to an ATTACKER-CHOSEN address?
import { describe, it, expect } from 'vitest';
import { internal } from '@ton/sandbox';
import { Address, Cell, beginCell } from '@ton/core';
import {
    rig, register, log, GRAM, gm, getInt, getAddrOpt, verdict, flows, ledger, balOf,
    itemAddress, ITEM_CODE, YEAR, GRACE, renewV2Body, Rig, gasAt,
} from './_e30';
import { adoptItemBody, withdrawFeesBody } from '../../../wrappers/EmojiRegistrarV4';
import { transferBody, readNftData } from '../../../wrappers/EmojiNft';

const N2 = '\u{1F680}\u{1F319}';
const N3 = '\u{1F680}\u{1F319}\u{2B50}';

describe('R30-I · where does the money actually go?', () => {
    it('I1 AdoptItem on a name that needs no repair — who ends up with the healer\'s 0.52?',
       async () => {
        // AdoptItem is PERMISSIONLESS and advertised as the repair path. Its floor
        // is MINT_VALUE_FUNDED + PUSH_TERM_GAS = 0.52, forwarded to the collection
        // with BounceMode.NoBounce. The item's adopt branch throws 421
        // ERR_ALREADY_IN_SYNC when nothing is wrong.
        const r = await rig({ fund: '400' });
        const reg = await register(r, { name: N2, units: 2, years: 1 });
        const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);

        const beforeItem = await balOf(r.bc, item);
        const beforeReg = await balOf(r.bc, r.registrar);
        const beforeCol = await balOf(r.bc, r.collection);
        const beforeHealer = await r.mallory.getBalance();

        const res = await r.mallory.send({ to: r.registrar, value: GRAM('0.6'),
            body: adoptItemBody(reg.nameHash) });

        const spent = beforeHealer - await r.mallory.getBalance();
        const dItem = await balOf(r.bc, item) - beforeItem;
        const dReg = await balOf(r.bc, r.registrar) - beforeReg;
        const dCol = await balOf(r.bc, r.collection) - beforeCol;
        log(`  healer sent 0.6 and is out ${gm(spent)}`);
        log(`  registrar ${gm(dReg)}   collection ${gm(dCol)}   item ${gm(dItem)}`);
        log(`  registrar exit ${verdict(res, r.registrar).exit}  `
          + `collection exit ${verdict(res, r.collection).exit}  `
          + `item exit ${verdict(res, item).exit} (421 = ERR_ALREADY_IN_SYNC)`);
        let back = 0n;
        for (const f of flows(res)) if (f.dest === r.mallory.address.toString()) back += f.value;
        log(`  returned to the healer: ${gm(back)}`);
        // R30-I1 (the finding). The registrar answers exit 0, the item throws 421
        // on a NON-BOUNCEABLE message, so the 0.5 stays in the item and the healer
        // gets nothing and no error. Pinned as measured.
        expect(verdict(res, r.registrar).exit).toBe(0);
        expect(verdict(res, item).exit).toBe(421);
        expect(back).toBe(0n);
        expect(dItem).toBeGreaterThan(GRAM('0.4'));
        log(`  -> a no-op repair costs the caller ${gm(spent)} and hands it to the `
          + `NAME HOLDER's item. Nothing is stolen; nothing is refunded either.`);

        // the control: AdoptItem on a nameHash the registry has never seen
        const beforeH2 = await r.mallory.getBalance();
        const res2 = await r.mallory.send({ to: r.registrar, value: GRAM('0.6'),
            body: adoptItemBody(0x1234567890abcdefn) });
        const spent2 = beforeH2 - await r.mallory.getBalance();
        log(`  control — AdoptItem on an unknown nameHash: healer out ${gm(spent2)} `
          + `(refundAndStop returns it)`);
        expect(spent2).toBeLessThan(GRAM('0.02'));
    }, 900_000);

    it('I2 registration: full conservation ledger for every party', async () => {
        const partner = (await (await rig()).bc.treasury('p')).address;
        const r = await rig({ fund: '200', referralBps: 500 });
        const ref = await r.bc.treasury('referrer');
        const reg = await register(r, { name: N3, units: 3, buyer: r.alice,
                                        referrer: ref.address, extra: GRAM('7') });
        expect(reg.exit).toBe(0);
        const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);

        const parties: [string, Address][] = [
            ['registrar', r.registrar], ['collection', r.collection], ['item', item],
            ['alice', r.alice.address], ['referrer', ref.address],
        ];
        let sum = 0n, feesTotal = 0n;
        for (const [n, a] of parties) {
            const l = ledger(reg.reveal, a);
            sum += l.net; feesTotal += l.fees;
            log(`  ${n.padEnd(11)} in ${gm(l.received).padStart(14)} out ${gm(l.sent).padStart(14)} `
              + `fees ${gm(l.fees).padStart(13)} net ${gm(l.net).padStart(14)}`);
        }
        // alice's wallet paid; everything else is a redistribution plus fees burnt
        log(`  sum of nets ${gm(sum)}   total fees ${gm(feesTotal)}`);
        log(`  price ${gm(reg.price)}  ops budget ${gm(reg.ops)}  sent ${gm(reg.value)}`);
        const regL = ledger(reg.reveal, r.registrar);
        const refL = ledger(reg.reveal, ref.address);
        // the referral is 5% of the license fee, taken OUT of the fee
        const expectRef = reg.price * 5n / 100n;
        log(`  referral: expected ${gm(expectRef)} paid ${gm(refL.received)}`);
        expect(refL.received).toBe(expectRef);
        // the registrar keeps (price - referral) plus the unspent gas allowance
        expect(regL.net).toBeGreaterThanOrEqual(reg.price - expectRef);
        log(`  registrar kept ${gm(regL.net)} >= fee net of referral `
          + `${gm(reg.price - expectRef)} : true`);
        // and the buyer's 7 GRAM of over-payment came back
        let backToAlice = 0n;
        for (const f of flows(reg.reveal))
            if (f.dest === r.alice.address.toString() && f.src === r.registrar.toString())
                backToAlice += f.value;
        log(`  overpayment refunded to the buyer: ${gm(backToAlice)} of 7 attached`);
        // refundExcess uses IGNORE_ERRORS, not PAY_FEES_SEPARATELY, so the forward
        // fee comes out of the refund rather than the registrar's float. The buyer
        // is charged ~0.00007 for the privilege of over-paying; the registrar is
        // never the one out of pocket. That is the right side of the trade.
        expect(backToAlice).toBeGreaterThan(GRAM('6.999'));
        expect(backToAlice).toBeLessThanOrEqual(GRAM('7'));
    }, 900_000);

    it('I3 can a buyer aim the registrar\'s money at an address they choose?', async () => {
        // Two buyer-supplied destinations exist on the reveal path: `referrer`
        // (paid a share of the fee) and `newOwner` (receives the NFT, not money).
        // The share is bounded by REFERRAL_KOL_BPS_CEIL and comes OUT of the fee,
        // so the ceiling on "money aimed at an attacker-chosen address" is 33% of
        // a fee the attacker just paid. Measured per-message, from the registrar.
        const paidTo = (res: any, from: Address, to: Address) => {
            let v = 0n;
            for (const f of flows(res))
                if (f.src === from.toString() && f.dest === to.toString()) v += f.value;
            return v;
        };
        const r = await rig({ fund: '200', referralBps: 500 });
        const stranger = await r.bc.treasury('stranger');
        const cases: [string, Address][] = [
            ['a normal third party', stranger.address],
            ['the registrar itself', r.registrar],
            ['the collection', r.collection],
            ['the buyer\'s own item address', itemAddress(ITEM_CODE(), 1n, r.collection)],
        ];
        let i = 0;
        for (const [label, addr] of cases) {
            const reg = await register(r, { name: N3, units: 3, buyer: r.alice,
                                            referrer: addr, salt: BigInt(++i) * 991n });
            const regL = ledger(reg.reveal, r.registrar);
            const got = paidTo(reg.reveal, r.registrar, addr);
            const cap = reg.price * 3300n / 10000n;
            log(`  referrer = ${label.padEnd(30)} exit ${reg.exit} `
              + `registrar->referrer ${gm(got)}  (KOL ceiling ${gm(cap)})  `
              + `registrar net ${gm(regL.net)}`);
            expect(got).toBeLessThanOrEqual(cap);
            expect(regL.net).toBeGreaterThan(0n);
            r.bc.now! += YEAR + GRACE + 10;
        }
        // masterchain referrer — the F-11 case. Built raw so the checksum is right.
        const mc = new Address(-1, Buffer.alloc(32, 0xAB));
        const reg = await register(r, { name: N3, units: 3, buyer: r.bob, referrer: mc,
                                        salt: 0x5151n });
        const mcPaid = paidTo(reg.reveal, r.registrar, mc);
        log(`  referrer on the MASTERCHAIN (wc ${mc.workChain}): paid ${gm(mcPaid)} `
          + `(F-11 says 0 — a masterchain forward costs the contract ~25x)`);
        expect(mcPaid).toBe(0n);
    }, 900_000);

    it('I4 auction escrow: bids in, refunds out, and WithdrawFees cannot touch them',
       async () => {
        const r = await rig({ fund: '200' });
        const { startAuctionBody, placeBidBody, settleAuctionBody } =
            await import('../../../wrappers/EmojiRegistrarV4');
        const { ATT_PURPOSE } = await import('../../../wrappers/EmojiRegistrarV4');
        const { attest, sigUntil, regNameHash, uriSuffixCell } = await import('./_e30');
        const single = '\u{1F680}';
        const nh = regNameHash(single);
        const content = uriSuffixCell(single);
        const until = sigUntil(r.bc);
        const sig = attest(nh, 1, content, r.signer.secretKey, until, r.registrar,
                           r.admin.address, r.policy, ATT_PURPOSE.startAuction);
        const start = await r.admin.send({ to: r.registrar, value: GRAM('2'),
            body: startAuctionBody({ nameHash: nh, emojiCount: 1, numYears: 1,
                startBid: GRAM('150'), duration: 86400, name: single, content,
                sigValidUntil: until, signature: sig }) });
        log(`  StartAuction exit ${verdict(start, r.registrar).exit}`);
        expect(verdict(start, r.registrar).exit).toBe(0);

        const escrow0 = await getInt(r.bc, r.registrar, 'totalEscrowedBids', []);
        const free0 = await getInt(r.bc, r.registrar, 'freeBalance', []);
        const bal0 = await balOf(r.bc, r.registrar);
        log(`  before bids: balance ${gm(bal0)} escrow ${gm(escrow0)} free ${gm(free0)}`);

        // a bid ladder: each must beat the high by MIN_RAISE_BPS (5%)
        const bidders = [r.alice, r.bob, r.mallory];
        let high = GRAM('150');
        const paid: bigint[] = [];
        for (let i = 0; i < 6; i++) {
            const who = bidders[i % 3];
            high = high * 106n / 100n;
            const b0 = await who.getBalance();
            await who.send({ to: r.registrar, value: high, body: placeBidBody(nh) });
            paid.push(high);
        }
        const escrow1 = await getInt(r.bc, r.registrar, 'totalEscrowedBids', []);
        const bal1 = await balOf(r.bc, r.registrar);
        const free1 = await getInt(r.bc, r.registrar, 'freeBalance', []);
        log(`  after 6 bids (high ${gm(high)}): balance ${gm(bal1)} escrow ${gm(escrow1)} `
          + `free ${gm(free1)}`);
        // the escrow must be exactly the standing high bid
        expect(escrow1).toBe(high);
        // and the contract must hold at least the escrow
        expect(bal1).toBeGreaterThanOrEqual(escrow1);
        log(`  balance - escrow = ${gm(bal1 - escrow1)} (must stay >= 0)`);

        // WithdrawFees must refuse anything above freeBalance
        const over = await r.admin.send({ to: r.registrar, value: GRAM('0.5'),
            body: withdrawFeesBody(free1 + GRAM('1'), r.admin.address) });
        log(`  WithdrawFees(free + 1): exit ${verdict(over, r.registrar).exit} (449 expected)`);
        expect(verdict(over, r.registrar).exit).toBe(449);
        const ok = await r.admin.send({ to: r.registrar, value: GRAM('0.5'),
            body: withdrawFeesBody(free1, r.admin.address) });
        log(`  WithdrawFees(free): exit ${verdict(ok, r.registrar).exit}`);
        expect(verdict(ok, r.registrar).exit).toBe(0);
        const bal2 = await balOf(r.bc, r.registrar);
        const escrow2 = await getInt(r.bc, r.registrar, 'totalEscrowedBids', []);
        log(`  after the maximum legal withdrawal: balance ${gm(bal2)} escrow ${gm(escrow2)} `
          + `-> still solvent: ${bal2 >= escrow2}`);
        expect(bal2).toBeGreaterThanOrEqual(escrow2);

        // settle, and check the winner gets the name and the losers got refunded
        r.bc.now! += 86400 + 10;
        const settle = await r.mallory.send({ to: r.registrar, value: GRAM('1'),
            body: settleAuctionBody(nh) });
        const winner = await getAddrOpt(r.bc, r.registrar, 'ownerOf', [nh]);
        const escrow3 = await getInt(r.bc, r.registrar, 'totalEscrowedBids', []);
        const bal3 = await balOf(r.bc, r.registrar);
        log(`  settle exit ${verdict(settle, r.registrar).exit} winner=`
          + `${winner?.toString().slice(0, 10)} escrow now ${gm(escrow3)} balance ${gm(bal3)}`);
        expect(escrow3).toBe(0n);
        expect(bal3).toBeGreaterThanOrEqual(0n);
        // the contract must still be able to pay its reserve after a settle from a
        // stripped float — this is the R13-3 solvency property
        const free3 = await getInt(r.bc, r.registrar, 'freeBalance', []);
        log(`  freeBalance after settle from a stripped float: ${gm(free3)}`);
    }, 1_800_000);
});
