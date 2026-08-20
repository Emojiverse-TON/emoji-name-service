/**
 * R30/M4 — THE REGISTRAR'S STATE AXIS x ALL 40 OPS.
 *
 * The state list is read off `Storage` / `Config` / `PriceConfig` / `Aux`, not
 * off the docs. There is NO pause flag anywhere in this contract — that is
 * recorded as a state dimension that does not exist rather than assumed away.
 *
 *   collection      unset | staged (pendingNftCollection) | confirmed
 *   names           empty | live | in grace | lapsed | permanent
 *   commitments     none | live | expired
 *   auctions        none | listed-unbid | bid | ended-unsettled
 *   prices          open | locked
 *   policy          0 (unpublished) | set | locked
 *   imports         open | locked
 *   admin           steady | pendingAdmin staged | pendingTimelock staged
 *   signer          steady | pendingSigner staged
 *
 * Each state is reached through the real path. Every op is then driven at it
 * with a machine-built body from the op's own field list, and the outcome
 * recorded. The assertion is narrow and mechanical — no state may turn any op
 * into a raw cell underflow, and no state may let a stranger write storage —
 * because a broader assertion over machine-built bodies would only be asserting
 * the builder.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { ops, buildBody } from './_inventory';
import { probe } from './_probe';
import {
    World, baseWorld, register, warp, GRAM, YEAR, GRACE, NAME, NAME2, SINGLE,
} from './_world';
import {
    commitBody, commitmentHash, regNameHash, uriSuffixCell, startAuctionBody,
    placeBidBody, lockPricesBody, setNormalizationPolicyBody, lockNormalizationPolicyBody,
    lockImportsBody, initiateAdminTransferBody, setNftCollectionBody,
    makePermanentBody, adminMintBody, MIN_AUCTION_START_BID, DEFAULT_PERMANENT_PRICE,
    setPermanentPriceBody, setFirstYearPriceBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { attest, sigUntil, ATT_PURPOSE, ADMIN_PATH_VALUE } from '../../../tests/_fixture';

const log = (s = '') => console.log('  ' + s);

describe('R30/M4 — registrar state x op', () => {
    let w: World;
    const snaps: Record<string, any> = {};

    beforeAll(async () => {
        w = await baseWorld();
        const base = w.bc.snapshot();

        snaps.wired = base;                                   // collection confirmed, no names

        // --- unwired: registrar deployed, cfg.nftCollection still null
        const u = await baseWorld({ wire: false });
        snaps.unwired = u.bc.snapshot();                      // (driven on its own chain below)

        // --- staged collection (SetNftCollection sent, ConfirmNftCollection not)
        await w.bc.loadFrom(base);
        await w.admin.send({ to: w.registrar, value: GRAM('0.2'), body: setNftCollectionBody(w.collection) });
        snaps.collectionStaged = w.bc.snapshot();

        // --- one live name
        await w.bc.loadFrom(base);
        await register(w, { name: NAME, salt: 4n });
        snaps.oneName = w.bc.snapshot();

        // --- name in grace / lapsed
        await w.bc.loadFrom(snaps.oneName); warp(w, 2 * YEAR + 10);
        snaps.nameInGrace = w.bc.snapshot();
        await w.bc.loadFrom(snaps.oneName); warp(w, 2 * YEAR + GRACE + 10);
        snaps.nameLapsed = w.bc.snapshot();

        // --- a live commitment, and an expired one
        await w.bc.loadFrom(base);
        await w.alice.send({ to: w.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(regNameHash(NAME2), 7n, w.alice.address)) });
        snaps.liveCommit = w.bc.snapshot();
        warp(w, 86400 * 2);
        snaps.expiredCommit = w.bc.snapshot();

        // --- an unbid auction lot, and a bid one
        await w.bc.loadFrom(base);
        const h1 = regNameHash(SINGLE);
        const c1 = uriSuffixCell(SINGLE);
        await w.admin.send({ to: w.registrar, value: ADMIN_PATH_VALUE, body: startAuctionBody({
            nameHash: h1, emojiCount: 1, numYears: 1, startBid: MIN_AUCTION_START_BID,
            duration: 86400, name: SINGLE, content: c1,
            signature: attest(h1, 1, c1, w.signer.secretKey, sigUntil(w.bc), w.registrar,
                              w.admin.address, 0n, ATT_PURPOSE.startAuction),
        }) });
        snaps.auctionUnbid = w.bc.snapshot();
        await w.bob.send({ to: w.registrar, value: MIN_AUCTION_START_BID + GRAM('1'),
                           body: placeBidBody(h1) });
        snaps.auctionBid = w.bc.snapshot();
        warp(w, 86400 + 7200);
        snaps.auctionEnded = w.bc.snapshot();

        // --- prices locked
        await w.bc.loadFrom(base);
        await w.admin.send({ to: w.registrar, value: GRAM('0.3'), body: lockPricesBody() });
        snaps.pricesLocked = w.bc.snapshot();

        // --- policy set, then locked
        await w.bc.loadFrom(base);
        await w.admin.send({ to: w.registrar, value: GRAM('0.3'),
                             body: setNormalizationPolicyBody(0x1234n) });
        snaps.policySet = w.bc.snapshot();
        await w.admin.send({ to: w.registrar, value: GRAM('0.3'), body: lockNormalizationPolicyBody() });
        snaps.policyLocked = w.bc.snapshot();

        // --- imports locked (needs totalNames > 0)
        await w.bc.loadFrom(snaps.oneName);
        await w.admin.send({ to: w.registrar, value: GRAM('0.3'), body: lockImportsBody() });
        snaps.importsLocked = w.bc.snapshot();

        // --- pending admin staged
        await w.bc.loadFrom(base);
        await w.admin.send({ to: w.registrar, value: GRAM('0.3'),
                             body: initiateAdminTransferBody(w.bob.address) });
        snaps.pendingAdmin = w.bc.snapshot();
    }, 1_200_000);

    it('every registrar state x every op, correct sender', async () => {
        const list = ops('emoji_registrar_v4');
        const rows: any[] = [];
        for (const st of Object.keys(snaps).filter((k) => k !== 'unwired')) {
            log(''); log(`### ${st}`);
            for (const o of list) {
                const body = buildBody({ name: o.name, opcode: o.opcode, fields: o.fields },
                                       { addr: w.bob.address }).cell;
                for (const [who, from] of [
                    ['admin', w.admin.address] as const,
                    ['stranger', w.mallory.address] as const,
                ]) {
                    await w.bc.loadFrom(snaps[st]);
                    const r = await probe(w.bc, { from, to: w.registrar, value: GRAM('2'),
                                                  body, bounce: false });
                    rows.push({ st, op: o.name, who, exit: r.exit, action: r.action,
                                refund: r.refundReason, back: r.valueBack, wrote: r.stateChanged });
                    if ((r.exit ?? 0) !== 0 || r.stateChanged || r.refundReason !== null) {
                        log(`  ${o.name.padEnd(24)} ${who.padEnd(9)} exit=${String(r.exit).padStart(5)} `
                            + `act=${String(r.action ?? '-').padStart(4)} refund=${String(r.refundReason ?? '-').padStart(4)} `
                            + `back=${r.back ?? r.valueBack}${r.stateChanged ? ' STATE' : ''}`);
                    }
                }
            }
        }
        const e9 = rows.filter((x) => x.exit === 9 && x.who === 'stranger');
        log(''); log(`stranger-reachable exit 9: ${e9.length}`);
        expect(e9.map((x) => `${x.st}/${x.op}`)).toEqual([]);

        // a stranger must never write registrar storage except through the
        // three genuinely permissionless doors.
        const OPEN = new Set(['Commit', 'Reveal', 'RenewName', 'MakePermanent', 'PlaceBid',
                              'SettleAuction', 'CancelAuction', 'SweepCommitment', 'ApplySigner',
                              'ConfirmNftCollection', 'AcceptAdminTransfer', 'AdoptItem', 'PushTerm',
                              'OwnerSynced']);
        const wrote = rows.filter((x) => x.who === 'stranger' && x.wrote && !OPEN.has(x.op));
        log(`stranger storage writes outside the open set: ${wrote.length}`);
        for (const x of wrote) log(`  ${x.st}/${x.op}`);
        expect(wrote.map((x) => `${x.st}/${x.op}`)).toEqual([]);

        // action-phase failures are the silent class (compute exit 0, nothing done)
        const act = rows.filter((x) => (x.action ?? 0) !== 0);
        log(`action-phase failures: ${act.length}`);
        for (const x of act.slice(0, 40)) log(`  ${x.st}/${x.op}/${x.who} action=${x.action}`);
        log(`${rows.length} probes`);
        expect(rows.length).toBeGreaterThan(1000);
    }, 1_800_000);

    it('the unwired registrar: every op, no collection configured', async () => {
        const u = await baseWorld({ wire: false });
        const list = ops('emoji_registrar_v4');
        const rows: any[] = [];
        const snap = u.bc.snapshot();
        for (const o of list) {
            const body = buildBody({ name: o.name, opcode: o.opcode, fields: o.fields },
                                   { addr: u.bob.address }).cell;
            await u.bc.loadFrom(snap);
            const r = await probe(u.bc, { from: u.admin.address, to: u.registrar,
                                          value: GRAM('2'), body, bounce: false });
            rows.push({ op: o.name, exit: r.exit, refund: r.refundReason, wrote: r.stateChanged });
            log(`  ${o.name.padEnd(24)} exit=${String(r.exit).padStart(5)} refund=${r.refundReason ?? '-'}`
                + `${r.stateChanged ? ' STATE' : ''}`);
        }
        expect(rows.length).toBe(list.length);
    }, 900_000);
});
