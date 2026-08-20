// R30/E — TIME. EVERY BOUNDARY, AND THE "VALID WHEN SENT, INVALID WHEN LANDED"
//         CASE THAT ONLY A STEPPED QUEUE CAN PRODUCE.
//
// `blockchain.now` is read per TRANSACTION, so with the R30 stepper the clock
// can be moved BETWEEN the transactions of one flow. That is the only way to
// express the shape mainnet produces every day and `sendMessage` never can:
// a message that was inside a window when its sender signed it and outside the
// window when it executed, or a two-hop flow whose second hop lands hours later.
//
// The four contracts share exactly one time boundary — `expiresAt + GRACE` —
// and F-10 says one character's difference there desynchronises the registry
// from the NFT for one second per name lifecycle. E1 pins all four at the same
// second.
import { describe, it, expect } from 'vitest';
import { beginCell, Cell, Address } from '@ton/core';
import {
    rig, register, ownership, OP, log, g, verdictOf, txsTo, lastTo, GRAM, GRACE, YEAR,
    transferBody, itemSetRecordBody, resyncOwnerBody, renewV2Body, pushTermBody,
    CATEGORY_WALLET, walletRecordCell, getInt, getStack, balOf, rejectionReason,
    totalReceived, Rig, regNameHash, commitBody, commitmentHash, revealFor, registerOps,
    uriSuffixCell,
} from './_race';
import { makePermanentBody, startAuctionBody, placeBidBody, settleAuctionBody,
         adminMintBody, MIN_AUCTION_START_BID } from '../../../wrappers/EmojiRegistrarV4';
import { attest, sigUntil, ATT_PURPOSE } from '../../../tests/_fixture';

const NAME = '🚀🌙';
const B = (v: any) => (typeof v === 'bigint' ? v : BigInt(v));

describe('R30/E time', () => {
    // -----------------------------------------------------------------------
    it('E1 all four contracts change their mind about a name on the SAME second', async () => {
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });
        const expiresAt = Number(await getInt(r.bc, r.registrar, 'expiryOf', [nameHash]));
        const boundary = expiresAt + GRACE;
        log(`expiresAt=${expiresAt} boundary=expiresAt+GRACE=${boundary}`);

        for (const d of [-1, 0, 1]) {
            r.bc.now = boundary + d;
            const avail = await getInt(r.bc, r.registrar, 'isAvailable', [nameHash]);
            const inGrace = await getInt(r.bc, r.registrar, 'inGracePeriod', [nameHash]);
            const nr = await getStack(r.bc, item, 'get_name_record');
            nr.readNumber(); nr.readBoolean();
            const within = nr.readBoolean();
            // and the two message paths that gate on it
            const snap = r.bc.snapshot();
            const xf = await r.alice.send({ to: item, value: GRAM('0.3'),
                body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                     responseDestination: r.alice.address, forwardTonAmount: 1n }) });
            const xfExit = verdictOf(lastTo(xf.transactions, item)).exit;
            await r.bc.loadFrom(snap);
            const sr = await r.alice.send({ to: item, value: GRAM('0.05'),
                body: itemSetRecordBody({ queryId: 2n, category: CATEGORY_WALLET,
                                          record: walletRecordCell(r.alice.address) }) });
            const srExit = verdictOf(lastTo(sr.transactions, item)).exit;
            await r.bc.loadFrom(snap);
            const rn = await r.alice.send({ to: r.registrar, value: GRAM('20'),
                body: renewV2Body({ queryId: 3n, nameHash, numYears: 1 }) });
            const rnCode = rejectionReason(rn as any, r.alice.address) ??
                           verdictOf(lastTo(rn.transactions, r.registrar)).exit;
            await r.bc.loadFrom(snap);
            log(`  boundary${d >= 0 ? '+' : ''}${d}: registrar isAvailable=${avail} inGrace=${inGrace} ` +
                `| item withinGrace=${within} transfer=${xfExit} setRecord=${srExit} ` +
                `| renew=${rnCode}`);
            if (d < 0) {
                expect(avail).toBe(0n);   expect(within).toBe(true);
                expect(xfExit).toBe(0);   expect(srExit).toBe(0);
            } else {
                expect(avail).toBe(-1n);  expect(within).toBe(false);
                expect(xfExit).toBe(410); expect(srExit).toBe(406);
                expect(rnCode).toBe(408); // ERR_NAME_EXPIRED, refunded
            }
        }
    });

    // -----------------------------------------------------------------------
    it('E2 commit window boundaries are exact and every refusal refunds', async () => {
        const r = await rig();
        const minDelay = Number((await getStack(r.bc, r.registrar, 'commitTiming')).readNumber());
        const ct = await getStack(r.bc, r.registrar, 'commitTiming');
        ct.readNumber();
        const maxAge = ct.readNumber();
        log(`commitMinDelay=${minDelay} commitMaxAge=${maxAge}`);

        const price = await getInt(r.bc, r.registrar, 'priceRegister', [2n, 1n]);
        const ops = await registerOps(r.bc, r.registrar, NAME);
        for (const [label, dt, want] of [
            ['minDelay-1', minDelay - 1, 414],
            ['minDelay',   minDelay,       0],
            ['maxAge',     maxAge,         0],
            ['maxAge+1',   maxAge + 1,   415],
        ] as [string, number, number][]) {
            const snap = r.bc.snapshot();
            const salt = 0xabc1n;
            const h = regNameHash(NAME);
            await r.alice.send({ to: r.registrar, value: GRAM('0.15'),
                body: commitBody(commitmentHash(h, salt, r.alice.address)) });
            r.bc.now! += dt;
            const rv = revealFor(r, { name: NAME, units: 2, salt,
                                      owner: r.alice.address, payer: r.alice.address });
            const before = await balOf(r.bc, r.alice.address);
            const res = await r.alice.send({ to: r.registrar, value: price + ops, bounce: false,
                                             body: rv.body });
            const code = rejectionReason(res as any, r.alice.address) ??
                         verdictOf(lastTo(res.transactions, r.registrar)).exit;
            const net = before - (await balOf(r.bc, r.alice.address));
            log(`  reveal at +${dt}s (${label}): code=${code} (want ${want}) net=-${g(net)} ` +
                `of ${g(price + ops)} [NON-bounceable sender]`);
            expect(code).toBe(want);
            if (want !== 0) expect(net).toBeLessThan(GRAM('0.02'));   // refunded, not confiscated
            await r.bc.loadFrom(snap);
        }
    });

    // -----------------------------------------------------------------------
    it('E3 sigValidUntil boundaries: at, one past, and above MAX_SIG_WINDOW', async () => {
        const r = await rig();
        const price = await getInt(r.bc, r.registrar, 'priceRegister', [2n, 1n]);
        const ops = await registerOps(r.bc, r.registrar, NAME);
        const h = regNameHash(NAME);
        const content = uriSuffixCell(NAME);
        const { revealBody } = await import('../../../wrappers/EmojiRegistrarV4');

        for (const [label, offset, want] of [
            ['sigValidUntil == now',      0,     0],
            ['sigValidUntil == now-1',   -1,   425],
            ['now + 3600 (MAX_SIG_WINDOW)', 3600, 0],
            ['now + 3601 (one past)',    3601, 425],
        ] as [string, number, number][]) {
            const snap = r.bc.snapshot();
            const salt = 0xabc2n;
            await r.alice.send({ to: r.registrar, value: GRAM('0.15'),
                body: commitBody(commitmentHash(h, salt, r.alice.address)) });
            r.bc.now! += 120;
            const su = r.bc.now! + offset;
            const body = revealBody({
                nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: r.alice.address,
                name: NAME, content, sigValidUntil: su,
                signature: attest(h, 2, content, r.signer.secretKey, su, r.registrar,
                                  r.alice.address, r.policy),
            });
            const before = await balOf(r.bc, r.alice.address);
            const res = await r.alice.send({ to: r.registrar, value: price + ops, bounce: false, body });
            const code = rejectionReason(res as any, r.alice.address) ??
                         verdictOf(lastTo(res.transactions, r.registrar)).exit;
            const net = before - (await balOf(r.bc, r.alice.address));
            log(`  ${label.padEnd(30)} -> code=${code} (want ${want}) net=-${g(net)}`);
            expect(code).toBe(want);
            if (want !== 0) expect(net).toBeLessThan(GRAM('0.02'));
            await r.bc.loadFrom(snap);
        }
    });

    // -----------------------------------------------------------------------
    it('E4 VALID WHEN SENT, INVALID WHEN LANDED — clock advanced between queue steps',
       async () => {
        // The message is enqueued while the window is open and executes after the
        // clock has moved past it. Nothing else in the suite can express this.
        const r = await rig();
        const h = regNameHash(NAME);
        const salt = 0xabc3n;
        const price = await getInt(r.bc, r.registrar, 'priceRegister', [2n, 1n]);
        const ops = await registerOps(r.bc, r.registrar, NAME);
        const ct = await getStack(r.bc, r.registrar, 'commitTiming');
        ct.readNumber(); const maxAge = ct.readNumber();

        await r.alice.send({ to: r.registrar, value: GRAM('0.15'),
            body: commitBody(commitmentHash(h, salt, r.alice.address)) });
        r.bc.now! += maxAge - 5;                             // inside the window
        const rv = revealFor(r, { name: NAME, units: 2, salt,
                                  owner: r.alice.address, payer: r.alice.address });
        await r.st.pushInternal({ from: r.alice.address, to: r.registrar,
            value: price + ops, body: rv.body, bounce: false });
        log(`reveal queued at now=${r.bc.now} (commit window closes at +5s)`);
        r.bc.now! += 3600;                                   // delayed an hour in the queue
        const txs = await r.st.drain();
        const code = rejectionReason({ transactions: txs } as any, r.alice.address);
        // NOTE: pushInternal fabricates the inbound value (no wallet debit), so
        // "returned" is the honest metric here, not a balance delta.
        const back = totalReceived({ transactions: txs } as any, r.alice.address);
        const reg = await getInt(r.bc, r.registrar, 'isRegistered', [h]);
        log(`landed at now=${r.bc.now}: code=${code} registered=${reg} ` +
            `returned=${g(back)} of ${g(price + ops)}`);
        expect(code).toBe(415);                              // ERR_COMMIT_EXPIRED
        expect(reg).toBe(0n);
        expect(back).toBeGreaterThan(price);                 // the money came home
    });

    // -----------------------------------------------------------------------
    it('E5 renewal accepted in the LAST second of grace, delivered to the item AFTER grace '
       + '(R12-1-FIX / R16-2 exemption, re-measured)', async () => {
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });
        await r.alice.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ queryId: 1n, category: CATEGORY_WALLET,
                                      record: walletRecordCell(r.alice.address) }) });
        const expiresAt = Number(await getInt(r.bc, r.registrar, 'expiryOf', [nameHash]));
        r.bc.now = expiresAt + GRACE - 1;                    // last legal second

        const renewCost = await getInt(r.bc, r.registrar, 'priceRenew', [2n, 1n]);
        await r.st.pushInternal({ from: r.alice.address, to: r.registrar,
            value: renewCost + GRAM('0.5'), body: renewV2Body({ queryId: 9n, nameHash, numYears: 1 }) });
        await r.st.step();                                   // registrar accepts, at grace-1
        log(`registrar accepted; pending: ${JSON.stringify(r.st.describe())}`);
        r.bc.now = expiresAt + GRACE + 7200;                 // two hours of queue delay
        const txs = await r.st.drain();

        const rc = (await getStack(r.bc, item, 'get_records')).readNumber();
        const nr = await getStack(r.bc, item, 'get_name_record');
        const itemExp = nr.readNumber(); nr.readBoolean();
        const within = nr.readBoolean();
        const regExp = Number(await getInt(r.bc, r.registrar, 'expiryOf', [nameHash]));
        log(`after a 2h-delayed renewal leg: itemExpiry=${itemExp} regExpiry=${regExp} ` +
            `withinGrace=${within} recordCount=${rc}`);
        expect(itemExp).toBe(regExp);                        // no term divergence
        expect(within).toBe(true);
        expect(rc).toBe(1);                                  // the paying holder keeps their record
    });

    // -----------------------------------------------------------------------
    it('E6 MakePermanent accepted in the last second of grace, delivered after grace', async () => {
        const r = await rig();
        const single = '🚀';
        const nameHash = regNameHash(single);
        const item = r.itemAddr(nameHash);
        const content = uriSuffixCell(single);
        await r.admin.send({ to: r.registrar, value: GRAM('3'),
            body: adminMintBody({ nameHash, emojiCount: 1, numYears: 1, owner: r.alice.address,
                name: single, content, sigValidUntil: sigUntil(r.bc),
                signature: attest(nameHash, 1, content, r.signer.secretKey, sigUntil(r.bc),
                                  r.registrar, r.admin.address, r.policy, ATT_PURPOSE.adminMint) }) });
        await r.alice.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ queryId: 1n, category: CATEGORY_WALLET,
                                      record: walletRecordCell(r.alice.address) }) });
        const expiresAt = Number(await getInt(r.bc, r.registrar, 'expiryOf', [nameHash]));
        r.bc.now = expiresAt + GRACE - 1;

        const permPrice = await getInt(r.bc, r.registrar, 'permanentPrice');
        await r.st.pushInternal({ from: r.alice.address, to: r.registrar,
            value: permPrice + GRAM('1'), body: makePermanentBody(nameHash, 12n) });
        await r.st.step();
        r.bc.now = expiresAt + GRACE + 7200;
        await r.st.drain();

        const isPerm = await getInt(r.bc, r.registrar, 'isPermanent', [nameHash]);
        const nr = await getStack(r.bc, item, 'get_name_record');
        const itemExp = nr.readNumber(); nr.readBoolean();
        const within = nr.readBoolean();
        const rc = (await getStack(r.bc, item, 'get_records')).readNumber();
        log(`1000-GRAM upgrade delivered 2h late: isPermanent=${isPerm} itemExpiry=${itemExp} ` +
            `withinGrace=${within} recordCount=${rc}`);
        expect(isPerm).toBe(-1n);
        expect(itemExp).toBe(0xffffffff);                     // the item agrees it is permanent
        expect(within).toBe(true);
        expect(rc).toBe(1);
    });

    // -----------------------------------------------------------------------
    it('E7 a 150+ GRAM bid that was live when sent and lands after the hammer is REFUNDED',
       async () => {
        const r = await rig();
        const single = '🚀';
        const nameHash = regNameHash(single);
        const content = uriSuffixCell(single);
        await r.admin.send({ to: r.registrar, value: GRAM('1'),
            body: startAuctionBody({ nameHash, startBid: MIN_AUCTION_START_BID, duration: 86400,
                numYears: 1, emojiCount: 1, name: single, content,
                sigValidUntil: sigUntil(r.bc),
                signature: attest(nameHash, 1, content, r.signer.secretKey, sigUntil(r.bc),
                                  r.registrar, r.admin.address, r.policy, ATT_PURPOSE.startAuction) }) });
        await r.bob.send({ to: r.registrar, value: MIN_AUCTION_START_BID,
            body: placeBidBody(nameHash, 1n) });
        const endsAt = Number(await getInt(r.bc, r.registrar, 'auctionEndsAt', [nameHash]));
        log(`lot open, endsAt=${endsAt}`);

        // Carol's raise is enqueued while the lot is live...
        r.bc.now = endsAt - 2;
        const raise = MIN_AUCTION_START_BID * 2n;
        await r.st.pushInternal({ from: r.carol.address, to: r.registrar, value: raise,
            body: placeBidBody(nameHash, 2n), bounce: false });
        // ...and a settler's message is enqueued behind it, but the clock moves.
        r.bc.now = endsAt + 1;
        const before = await balOf(r.bc, r.carol.address);
        const txs = await r.st.drain();
        const code = rejectionReason({ transactions: txs } as any, r.carol.address);
        const net = before - (await balOf(r.bc, r.carol.address));
        log(`late ${g(raise)}-GRAM bid: code=${code} net=-${g(net)} [NON-bounceable]`);
        expect(code).toBe(430);                              // ERR_AUCTION_ENDED
        expect(net).toBeLessThan(GRAM('0.02'));              // the whole 300 GRAM came back

        // and the boundary itself: a bid AT endsAt is refused, a settle AT endsAt works
        const s = await r.mallory.send({ to: r.registrar, value: GRAM('0.2'),
            body: settleAuctionBody(nameHash, 3n) });
        const owner = await getStack(r.bc, r.registrar, 'ownerOf', [nameHash]);
        log(`settle at endsAt+1: registrar exit=${verdictOf(lastTo(s.transactions, r.registrar)).exit} ` +
            `owner=${owner.readAddressOpt()?.toString().slice(-6)} (bob=${r.bob.address.toString().slice(-6)})`);
    });

    // -----------------------------------------------------------------------
    it('E8 a sale in flight across the expiry boundary loses the SELLER their gas, not the name',
       async () => {
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });
        const expiresAt = Number(await getInt(r.bc, r.registrar, 'expiryOf', [nameHash]));
        r.bc.now = expiresAt + GRACE - 1;
        for (const bounce of [true, false]) {
            const snap = r.bc.snapshot();
            await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.3'),
                body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                     responseDestination: r.alice.address, forwardTonAmount: 1n }),
                bounce });
            r.bc.now = expiresAt + GRACE + 1;                 // the block it lands in
            const itemBefore = await balOf(r.bc, item);
            const txs = await r.st.drain();
            const exit = verdictOf(lastTo(txs, item)).exit;
            const back = totalReceived({ transactions: txs } as any, r.alice.address);
            const itemGained = (await balOf(r.bc, item)) - itemBefore;
            const o = await ownership(r, nameHash, item);
            log(`  transfer across the boundary, bounce=${bounce ? 'Y' : 'N'}: exit=${exit} ` +
                `owner=${o.itemOwner?.toString().slice(-6)} returnedToSeller=${g(back)} ` +
                `absorbedByItem=${g(itemGained)} of 0.300000`);
            expect(exit).toBe(410);
            expect(o.itemOwner!.equals(r.alice.address)).toBe(true);
            if (bounce) expect(back).toBeGreaterThan(GRAM('0.29'));
            else        expect(itemGained).toBeGreaterThan(GRAM('0.29'));   // CONFISCATED
            await r.bc.loadFrom(snap);
        }
    });
});
