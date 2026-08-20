// R30/G — ISSUANCE RACES. Two users, one nameHash; and the five doors that can
//         all write `names[h]` racing each other on the same hash.
//
//   Reveal        public purchase          -> issues + mints
//   SettleAuction permissionless hammer    -> issues + mints
//   AdminMint     admin issuance           -> issues + mints
//   AdminImport   admin migration          -> issues + mints
//   AdoptItem     permissionless repair    -> re-MINTS from the existing record
//
// The registrar serialises transactions on its own account, so a check-and-act
// inside one handler is atomic. What is NOT atomic is the two-hop mint that
// follows: `registrar -> collection -> item` leaves a two-transaction window in
// which a SECOND issuance can be accepted and a SECOND mint queued behind the
// first. This file drives both mints into the item and checks what it ends up
// holding.
import { describe, it, expect } from 'vitest';
import { beginCell, Cell, Address } from '@ton/core';
import {
    rig, register, ownership, OP, log, g, verdictOf, txsTo, lastTo, GRAM, GRACE, YEAR,
    transferBody, itemSetRecordBody, resyncOwnerBody, renewV2Body, pushTermBody,
    adoptItemBody, CATEGORY_WALLET, walletRecordCell, getInt, getStack, balOf,
    rejectionReason, totalReceived, Rig, regNameHash, commitBody, commitmentHash,
    revealFor, registerOps, uriSuffixCell,
} from './_race';
import {
    startAuctionBody, placeBidBody, settleAuctionBody, adminMintBody, adminImportBody,
    MIN_AUCTION_START_BID,
} from '../../../wrappers/EmojiRegistrarV4';
import { attest, sigUntil, ATT_PURPOSE } from '../../../tests/_fixture';

const NAME = '🚀🌙';

describe('R30/G issuance races', () => {
    // -----------------------------------------------------------------------
    it('G1 two users race the same name: both reveals in flight, both bounce-stripped', async () => {
        const r = await rig();
        const h = regNameHash(NAME);
        const price = await getInt(r.bc, r.registrar, 'priceRegister', [2n, 1n]);
        const ops = await registerOps(r.bc, r.registrar, NAME);
        await r.alice.send({ to: r.registrar, value: GRAM('0.15'),
            body: commitBody(commitmentHash(h, 1n, r.alice.address)) });
        await r.bob.send({ to: r.registrar, value: GRAM('0.15'),
            body: commitBody(commitmentHash(h, 2n, r.bob.address)) });
        r.bc.now! += 120;

        const ra = revealFor(r, { name: NAME, units: 2, salt: 1n,
                                  owner: r.alice.address, payer: r.alice.address, queryId: 1n });
        const rb = revealFor(r, { name: NAME, units: 2, salt: 2n,
                                  owner: r.bob.address, payer: r.bob.address, queryId: 2n });
        // BOTH in the queue before either runs, both NON-bounceable (OpenMask shape)
        await r.st.pushInternal({ from: r.alice.address, to: r.registrar,
                                  value: price + ops, body: ra.body, bounce: false });
        await r.st.pushInternal({ from: r.bob.address, to: r.registrar,
                                  value: price + ops, body: rb.body, bounce: false });
        const txs = await r.st.drain();

        const o = await ownership(r, h);
        const aBack = totalReceived({ transactions: txs } as any, r.alice.address);
        const bBack = totalReceived({ transactions: txs } as any, r.bob.address);
        const loserCode = rejectionReason({ transactions: txs } as any, r.bob.address);
        log(`winner=${o.regOwner?.toString().slice(-6)} (alice=${r.alice.address.toString().slice(-6)}) ` +
            `agree=${o.agree} | alice got back ${g(aBack)}, bob got back ${g(bBack)} of ${g(price + ops)} ` +
            `code=${loserCode}`);
        expect(o.regOwner!.equals(r.alice.address)).toBe(true);
        expect(o.agree).toBe(true);
        expect(loserCode).toBe(405);                       // ERR_NAME_TAKEN
        expect(bBack).toBeGreaterThan(price);              // the loser is made whole
        expect(Number(await getInt(r.bc, r.registrar, 'totalNames'))).toBe(1);
    });

    // -----------------------------------------------------------------------
    it('G2 the loser\'s reveal lands INSIDE the winner\'s mint window', async () => {
        const r = await rig();
        const h = regNameHash(NAME);
        const price = await getInt(r.bc, r.registrar, 'priceRegister', [2n, 1n]);
        const ops = await registerOps(r.bc, r.registrar, NAME);
        await r.alice.send({ to: r.registrar, value: GRAM('0.15'),
            body: commitBody(commitmentHash(h, 1n, r.alice.address)) });
        await r.bob.send({ to: r.registrar, value: GRAM('0.15'),
            body: commitBody(commitmentHash(h, 2n, r.bob.address)) });
        r.bc.now! += 120;

        const ra = revealFor(r, { name: NAME, units: 2, salt: 1n,
                                  owner: r.alice.address, payer: r.alice.address });
        await r.st.pushInternal({ from: r.alice.address, to: r.registrar,
                                  value: price + ops, body: ra.body });
        await r.st.step();                                 // registrar accepted; mint queued
        log(`pending after Alice's reveal: ${JSON.stringify(r.st.describe())}`);
        const rb = revealFor(r, { name: NAME, units: 2, salt: 2n,
                                  owner: r.bob.address, payer: r.bob.address });
        // put Bob's reveal AHEAD of the pending mint
        await r.st.pushInternal({ from: r.bob.address, to: r.registrar,
                                  value: price + ops, body: rb.body, bounce: false });
        r.st.reorder(r.st.queue.length - 1, 0);
        const txs = await r.st.drain();

        const o = await ownership(r, h);
        log(`item=${o.itemOwner?.toString().slice(-6)} reg=${o.regOwner?.toString().slice(-6)} ` +
            `nonce ${o.itemNonce}/${o.regNonce} agree=${o.agree} ` +
            `bobCode=${rejectionReason({ transactions: txs } as any, r.bob.address)}`);
        expect(o.itemOwner!.equals(r.alice.address)).toBe(true);
        expect(o.agree).toBe(true);
        expect(o.itemNonce).toBe(1);
    });

    // -----------------------------------------------------------------------
    it('G3 AdoptItem fired INSIDE the mint window of a fresh purchase', async () => {
        // The permissionless repair costs 0.52 GRAM and can be aimed at any name
        // the registry holds — including one whose FIRST mint is still in flight.
        // The question is whether the repair's InitOrReassign (which deliberately
        // carries no `content` and no `label`) can land on the item before, or
        // instead of, the issuance's.
        //
        // ORDERING, FROM THE CHAIN'S RULES: the issuance MintFwd is created at
        // logical time T1 and the repair's at T2 > T1, both registrar ->
        // collection; the collection then creates both InitOrReassign messages
        // collection -> item in the order it processed them. Both hops are
        // single src->dst pairs, so TON delivers issuance-then-repair. Measured
        // below by reordering the ROOTS anyway: the mints re-serialise
        // themselves and the issuance still lands first.
        const r = await rig();
        const h = regNameHash(NAME);
        const item = r.itemAddr(h);
        const price = await getInt(r.bc, r.registrar, 'priceRegister', [2n, 1n]);
        const ops = await registerOps(r.bc, r.registrar, NAME);
        await r.alice.send({ to: r.registrar, value: GRAM('0.15'),
            body: commitBody(commitmentHash(h, 1n, r.alice.address)) });
        r.bc.now! += 120;
        const ra = revealFor(r, { name: NAME, units: 2, salt: 1n,
                                  owner: r.alice.address, payer: r.alice.address });
        await r.st.pushInternal({ from: r.alice.address, to: r.registrar,
                                  value: price + ops, body: ra.body });
        await r.st.step();                                 // names[h] written, MintFwd queued
        await r.st.pushInternal({ from: r.mallory.address, to: r.registrar,
                                  value: GRAM('0.7'), body: adoptItemBody(h, 9n) });
        r.st.reorder(r.st.queue.length - 1, 0);            // repair root AHEAD of the mint
        const order: string[] = [];
        for (;;) {
            const t = await r.st.step();
            if (!t) break;
            const sl = t.inMessage!.body.beginParse();
            const op = sl.remainingBits >= 32 ? sl.preloadUint(32) : -1;
            if ((t.inMessage!.info as any).dest?.equals(item))
                order.push(`init(exit=${verdictOf(t).exit})`);
        }
        const o = await ownership(r, h, item);
        let domain = '';
        try {
            const d = await r.bc.runGetMethod(item, 'get_domain', []);
            const sl = d.stackReader.readCell().beginParse();
            domain = sl.loadBuffer(sl.remainingBits / 8).toString('utf8');
        } catch { domain = '<throw>'; }
        log(`  item received: [${order.join(', ')}] owner=${o.itemOwner?.toString().slice(-6)} ` +
            `nonce ${o.itemNonce}/${o.regNonce} agree=${o.agree} get_domain='${domain}'`);
        expect(order.length).toBe(2);
        expect(order[0]).toBe('init(exit=0)');             // the ISSUANCE
        expect(order[1]).toBe('init(exit=421)');           // the repair, refused as in-sync
        expect(domain).toBe(NAME);                         // the buyer's name survived
        expect(o.agree).toBe(true);
        // WHAT THE OTHER ORDER WOULD DO, and why it is not a defect even so: the
        // repair's `adopt` branch on an owner==null item takes R17-1's first-init
        // path (the nonce guard is vacuous with no owner to seize), writing owner
        // /expiry/nonce and NOT content or label; the issuance then arrives
        // `authoritative`, skips the reassign guard and overwrites all of them.
        // The end state is identical. The only way to keep the empty-label state
        // is for the issuance never to land at all, which is C3's mis-wiring.
    });

    // -----------------------------------------------------------------------
    it('G7 REPLAY OF A CAPTURED RELAY: the F-12 nonce guard vs. relay reordering', async () => {
        // Capture the real `OwnerSynced` the collection sends, then re-inject it
        // verbatim after the state has moved on. Two variants:
        //   (a) after a RE-ISSUANCE (the registry nonce moved) -> F-12 must drop it;
        //   (b) after a SECOND TRANSFER (the nonce did NOT move, because a
        //       transfer is not a re-issue) -> nothing in the message
        //       distinguishes it from the current one.
        //
        // MAINNET NOTE for (b): both relays travel collection -> registrar, the
        // same src->dst pair, so the chain guarantees their order and cannot
        // duplicate one. (b) is therefore OUT OF MODEL for today's topology; it
        // is measured because the ONLY thing preventing it is that guarantee —
        // there is no sequence number in the relay itself.
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });

        const sale = await r.alice.send({ to: item, value: GRAM('0.3'),
            body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        const relay = sale.transactions
            .flatMap(t => [...t.outMessages.values()])
            .find(m => {
                const s2 = (m.body as Cell).beginParse();
                return s2.remainingBits >= 32 && s2.preloadUint(32) === OP.ownerSynced;
            })!;
        expect(relay).toBeTruthy();
        log(`captured OwnerSynced(newOwner=bob) collection -> registrar`);

        // (b) second transfer, then replay the FIRST relay
        await r.bob.send({ to: item, value: GRAM('0.3'),
            body: transferBody({ queryId: 2n, newOwner: r.carol.address,
                                 responseDestination: r.bob.address, forwardTonAmount: 1n }) });
        let o = await ownership(r, nameHash, item);
        log(`  after Bob -> Carol: item=${o.itemOwner?.toString().slice(-6)} ` +
            `reg=${o.regOwner?.toString().slice(-6)} nonce ${o.itemNonce}/${o.regNonce}`);
        const { internal } = await import('@ton/sandbox');
        await r.bc.sendMessage(internal({ from: r.collection, to: r.registrar,
            value: GRAM('0.05'), body: relay.body as Cell, bounce: true }));
        o = await ownership(r, nameHash, item);
        log(`  after replaying the STALE relay [OUT OF MODEL]: item=` +
            `${o.itemOwner?.toString().slice(-6)} reg=${o.regOwner?.toString().slice(-6)} ` +
            `agree=${o.agree}  <- the nonce did not move on a transfer, so nothing rejects it`);
        const rolledBack = o.regOwner!.equals(r.bob.address);
        // heal is always available and permissionless
        if (rolledBack) {
            await r.mallory.send({ to: item, value: GRAM('0.2'), body: resyncOwnerBody(3n) });
            o = await ownership(r, nameHash, item);
            log(`  ResyncOwner heals it: reg=${o.regOwner?.toString().slice(-6)} agree=${o.agree}`);
            expect(o.agree).toBe(true);
        }

        // (a) after a RE-ISSUANCE the same replay must be dropped by F-12
        r.bc.now! += YEAR + GRACE + 10;
        const salt = 0x5a17n;
        await r.mallory.send({ to: r.registrar, value: GRAM('0.15'),
            body: commitBody(commitmentHash(nameHash, salt, r.mallory.address)) });
        r.bc.now! += 120;
        const price = await getInt(r.bc, r.registrar, 'priceRegister', [2n, 1n]);
        const ops = await registerOps(r.bc, r.registrar, NAME);
        const rv = revealFor(r, { name: NAME, units: 2, salt,
                                  owner: r.mallory.address, payer: r.mallory.address });
        await r.mallory.send({ to: r.registrar, value: price + ops, body: rv.body });
        o = await ownership(r, nameHash, item);
        log(`  re-registered by Mallory: nonce ${o.itemNonce}/${o.regNonce}`);
        await r.bc.sendMessage(internal({ from: r.collection, to: r.registrar,
            value: GRAM('0.05'), body: relay.body as Cell, bounce: true }));
        o = await ownership(r, nameHash, item);
        log(`  stale relay after re-issuance: reg=${o.regOwner?.toString().slice(-6)} ` +
            `(mallory=${r.mallory.address.toString().slice(-6)}) agree=${o.agree}  <- F-12 dropped it`);
        expect(o.regOwner!.equals(r.mallory.address)).toBe(true);
        expect(o.agree).toBe(true);
    });

    // -----------------------------------------------------------------------
    it('G4 the five issuance doors are mutually exclusive on one nameHash under interleaving',
       async () => {
        const r = await rig();
        const single = '🚀';
        const h = regNameHash(single);
        const content = uriSuffixCell(single);
        const sig = (purpose: number) => attest(h, 1, content, r.signer.secretKey, sigUntil(r.bc),
                                                r.registrar, r.admin.address, r.policy, purpose);

        // (a) StartAuction, then AdminMint on the same hash
        await r.admin.send({ to: r.registrar, value: GRAM('1'),
            body: startAuctionBody({ nameHash: h, startBid: MIN_AUCTION_START_BID, duration: 86400,
                numYears: 1, emojiCount: 1, name: single, content,
                sigValidUntil: sigUntil(r.bc), signature: sig(ATT_PURPOSE.startAuction) }) });
        const am = await r.admin.send({ to: r.registrar, value: GRAM('3'),
            body: adminMintBody({ nameHash: h, emojiCount: 1, numYears: 1, owner: r.mallory.address,
                name: single, content, sigValidUntil: sigUntil(r.bc),
                signature: sig(ATT_PURPOSE.adminMint) }) });
        log(`AdminMint over a live lot: exit=${verdictOf(lastTo(am.transactions, r.registrar)).exit} ` +
            `(431 ERR_AUCTION_EXISTS)`);
        expect(await getInt(r.bc, r.registrar, 'isRegistered', [h])).toBe(0n);

        // (b) a bid, then a Reveal for the same hash while the lot is live
        await r.bob.send({ to: r.registrar, value: MIN_AUCTION_START_BID,
            body: placeBidBody(h, 1n) });
        await r.carol.send({ to: r.registrar, value: GRAM('0.15'),
            body: commitBody(commitmentHash(h, 3n, r.carol.address)) });
        r.bc.now! += 120;
        // singles are auction-only, so this is refused twice over; the point is
        // that the LOT survives and the bid is untouched.
        const escrowBefore = await getInt(r.bc, r.registrar, 'totalEscrowedBids');
        const rv = revealFor(r, { name: single, units: 1, salt: 3n,
                                  owner: r.carol.address, payer: r.carol.address });
        const rr = await r.carol.send({ to: r.registrar, value: GRAM('200'), bounce: false,
                                        body: rv.body });
        const escrowAfter = await getInt(r.bc, r.registrar, 'totalEscrowedBids');
        log(`Reveal over a live lot: code=${rejectionReason(rr as any, r.carol.address)} ` +
            `returned=${g(totalReceived(rr as any, r.carol.address))} of 200 ` +
            `| escrow ${g(escrowBefore)} -> ${g(escrowAfter)}`);
        expect(escrowAfter).toBe(escrowBefore);
        expect(totalReceived(rr as any, r.carol.address)).toBeGreaterThan(GRAM('199'));

        // (c) settle, then everything else
        const endsAt = Number(await getInt(r.bc, r.registrar, 'auctionEndsAt', [h]));
        r.bc.now = endsAt + 1;
        await r.mallory.send({ to: r.registrar, value: GRAM('0.2'),
            body: settleAuctionBody(h, 2n) });
        const o = await ownership(r, h);
        log(`after the hammer: reg=${o.regOwner?.toString().slice(-6)} ` +
            `(bob=${r.bob.address.toString().slice(-6)}) item=${o.itemOwner?.toString().slice(-6)} ` +
            `agree=${o.agree} escrow=${g(await getInt(r.bc, r.registrar, 'totalEscrowedBids'))}`);
        expect(o.regOwner!.equals(r.bob.address)).toBe(true);
        expect(o.agree).toBe(true);
        const dup = await r.mallory.send({ to: r.registrar, value: GRAM('0.2'), bounce: false,
            body: settleAuctionBody(h, 3n) });
        log(`double settle: code=${rejectionReason(dup as any, r.mallory.address)} ` +
            `returned=${g(totalReceived(dup as any, r.mallory.address))}`);
        expect(totalReceived(dup as any, r.mallory.address)).toBeGreaterThan(GRAM('0.19'));
    });

    // -----------------------------------------------------------------------
    it('G5 a settle and a bid racing the endsAt boundary in one queue', async () => {
        const r = await rig();
        const single = '🌙';
        const h = regNameHash(single);
        const content = uriSuffixCell(single);
        await r.admin.send({ to: r.registrar, value: GRAM('1'),
            body: startAuctionBody({ nameHash: h, startBid: MIN_AUCTION_START_BID, duration: 86400,
                numYears: 1, emojiCount: 1, name: single, content, sigValidUntil: sigUntil(r.bc),
                signature: attest(h, 1, content, r.signer.secretKey, sigUntil(r.bc), r.registrar,
                                  r.admin.address, r.policy, ATT_PURPOSE.startAuction) }) });
        await r.bob.send({ to: r.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h, 1n) });
        const endsAt = Number(await getInt(r.bc, r.registrar, 'auctionEndsAt', [h]));

        // Both queued at endsAt-1; the clock then crosses. Both orders.
        for (const settleFirst of [true, false]) {
            const snap = r.bc.snapshot();
            r.bc.now = endsAt - 1;
            const raise = MIN_AUCTION_START_BID * 2n;
            const bidMsg = { from: r.carol.address, to: r.registrar, value: raise,
                             body: placeBidBody(h, 2n), bounce: false };
            const setMsg = { from: r.mallory.address, to: r.registrar, value: GRAM('0.2'),
                             body: settleAuctionBody(h, 3n), bounce: false };
            if (settleFirst) { await r.st.pushInternal(setMsg); await r.st.pushInternal(bidMsg); }
            else             { await r.st.pushInternal(bidMsg); await r.st.pushInternal(setMsg); }
            r.bc.now = endsAt;                              // both execute AT the boundary
            const txs = await r.st.drain();
            const o = await ownership(r, h);
            const carolBack = totalReceived({ transactions: txs } as any, r.carol.address);
            const escrow = await getInt(r.bc, r.registrar, 'totalEscrowedBids');
            log(`  settleFirst=${settleFirst}: owner=${o.regOwner?.toString().slice(-6)} ` +
                `(bob=${r.bob.address.toString().slice(-6)} carol=${r.carol.address.toString().slice(-6)}) ` +
                `carolReturned=${g(carolBack)} of ${g(raise)} escrow=${g(escrow)} ` +
                `lots=${await getInt(r.bc, r.registrar, 'liveAuctionCount')}`);
            // whoever wins, the loser's money must be back and the escrow ledger flat
            expect(escrow).toBe(0n);
            expect(carolBack).toBeGreaterThan(raise - GRAM('0.01'));
            await r.bc.loadFrom(snap);
        }
    });

    // -----------------------------------------------------------------------
    it('G6 half-commit audit: no path takes payment and issues neither name nor refund', async () => {
        // Enumerate the paid public ops, drive each into its most likely failure,
        // and require: either the state moved, or the money came home.
        const r = await rig();
        const h = regNameHash(NAME);
        const price = await getInt(r.bc, r.registrar, 'priceRegister', [2n, 1n]);
        const ops = await registerOps(r.bc, r.registrar, NAME);
        const rows: string[] = [];

        const probe = async (label: string, send: () => Promise<any>, who: Address, paid: bigint) => {
            const snap = r.bc.snapshot();
            const res = await send();
            const back = totalReceived(res as any, who);
            const code = rejectionReason(res as any, who);
            const reg = await getInt(r.bc, r.registrar, 'isRegistered', [h]);
            const ok = reg === -1n || back > paid * 9n / 10n;
            rows.push(`${label.padEnd(42)} code=${String(code).padEnd(6)} ` +
                      `returned=${g(back).padStart(11)} of ${g(paid).padStart(11)} ` +
                      `registered=${reg === -1n} -> ${ok ? 'OK' : 'HALF-COMMIT'}`);
            await r.bc.loadFrom(snap);
            return ok;
        };

        // reveal with no commitment
        const rvNoCommit = revealFor(r, { name: NAME, units: 2, salt: 7n,
                                          owner: r.alice.address, payer: r.alice.address });
        let all = await probe('Reveal, no commitment', () => r.alice.send({
            to: r.registrar, value: price + ops, bounce: false, body: rvNoCommit.body }),
            r.alice.address, price + ops);

        // reveal underfunded
        await r.alice.send({ to: r.registrar, value: GRAM('0.15'),
            body: commitBody(commitmentHash(h, 8n, r.alice.address)) });
        r.bc.now! += 120;
        const rvUnder = revealFor(r, { name: NAME, units: 2, salt: 8n,
                                       owner: r.alice.address, payer: r.alice.address });
        all = (await probe('Reveal, underfunded by 1 nanoton', () => r.alice.send({
            to: r.registrar, value: price + ops - 1n, bounce: false, body: rvUnder.body }),
            r.alice.address, price + ops - 1n)) && all;

        // reveal with a corrupted signature
        const badSig = beginCell().storeUint(0, 32).storeUint(0n, 64)
            .storeUint(0, 256).endCell();
        all = (await probe('Reveal, wrong emojiCount (attestation mismatch)', () => {
            const rv = revealFor(r, { name: NAME, units: 3, salt: 8n,
                                      owner: r.alice.address, payer: r.alice.address });
            return r.alice.send({ to: r.registrar, value: price + ops, bounce: false, body: rv.body });
        }, r.alice.address, price + ops)) && all;

        // renewal of a nonexistent name
        all = (await probe('RenewName, no such name', () => r.alice.send({
            to: r.registrar, value: GRAM('20'), bounce: false,
            body: renewV2Body({ queryId: 1n, nameHash: 0xdeadn, numYears: 1 }) }),
            r.alice.address, GRAM('20'))) && all;

        // PushTerm / AdoptItem on an unknown name
        all = (await probe('PushTerm, no such name', () => r.alice.send({
            to: r.registrar, value: GRAM('0.2'), bounce: false,
            body: pushTermBody(0xdeadn, 1n) }), r.alice.address, GRAM('0.2'))) && all;
        all = (await probe('AdoptItem, no such name', () => r.alice.send({
            to: r.registrar, value: GRAM('0.7'), bounce: false,
            body: adoptItemBody(0xdeadn, 1n) }), r.alice.address, GRAM('0.7'))) && all;
        // AdoptItem underfunded (R25-4 raised the floor 5.2x)
        all = (await probe('AdoptItem, underfunded', () => r.alice.send({
            to: r.registrar, value: GRAM('0.3'), bounce: false,
            body: adoptItemBody(h, 1n) }), r.alice.address, GRAM('0.3'))) && all;
        // a bid on a lot that does not exist
        all = (await probe('PlaceBid, no lot (150 GRAM)', () => r.alice.send({
            to: r.registrar, value: MIN_AUCTION_START_BID, bounce: false,
            body: placeBidBody(h, 1n) }), r.alice.address, MIN_AUCTION_START_BID)) && all;

        for (const row of rows) log(row);
        expect(all).toBe(true);
    });
});
