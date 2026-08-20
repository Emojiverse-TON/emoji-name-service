// R7Invariants.spec.ts — R7-19. A randomised state machine, checked after every
// single action.
//
// WHY THIS EXISTS
// ---------------
// Every other suite in this repo asserts that a SPECIFIC sequence produces a
// specific result. That catches the failures somebody thought of. It cannot
// catch the failure that only appears when a renewal lands during a grace
// period, on a name that was transferred twice, while an auction on a different
// name is live and the clock has jumped — because nobody writes that test.
//
// So this file does the opposite. It drives a deterministic pseudo-random walk
// through the whole action space and, after EVERY action, re-checks a fixed set
// of properties that must hold no matter what happened. The properties are the
// spec; the walk is just a way of looking for a counterexample.
//
// DETERMINISM IS THE POINT. `rng()` is a seeded xorshift, the seeds are fixed
// constants, and every action is logged into a trail that is printed on failure.
// A failing run is therefore exactly reproducible from the seed printed in the
// message — a fuzz finding you cannot re-run is a rumour, not a bug report.
//
// The invariants, stated as promises to a user rather than as internal checks:
//
//   I1  The contract always physically holds at least the money it owes bidders.
//   I2  `freeBalance()` never counts a bidder's stake as the project's income.
//   I3  A name is available exactly when it is unregistered, or lapsed past
//       grace and not permanent. There is no third state, and no gap where it is
//       neither buyable nor owned.
//   I4  A permanent name never becomes available again, ever.
//   I5  The resolver never answers for a name past its own expiry + grace — so
//       a wallet can never be told to pay a former holder.
//   I6  Where the resolver answers at all, it answers with the registry's owner.
//   I7  The NFT item and the registry name the same owner for a live name.
//   I8  The sync nonce never decreases — the F-12 staleness guard depends on it.
//   I9  A live name's term is only ever extended, never silently shortened.
//   I10 Registry expiry and item expiry agree for a live name.
import { describe, it, expect } from 'vitest';
import { Address } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, GRACE, exitOf, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, renewV2Body,
} from '../wrappers/EmojiRegistrarV4';
import { transferBody, resyncOwnerBody , announceMinterBody } from '../wrappers/EmojiNft';
import { setRecordBody, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { beginCell } from '@ton/core';

let s: Stack;

/** xorshift32. Deterministic, tiny, and good enough to shuffle an action list. */
function makeRng(seed: number) {
    let x = seed >>> 0 || 1;
    return () => {
        x ^= x << 13; x >>>= 0;
        x ^= x >>> 17;
        x ^= x << 5;  x >>>= 0;
        return x / 0x100000000;
    };
}

const NAMES = [
    '\u{1F680}\u{1F319}', '\u{1F525}\u{1F40D}', '\u{1F48E}\u{1F31F}',
    '\u{1F30A}\u{1F40B}', '\u{1F947}\u{1F31F}', '\u{1F9ED}\u{1F5FA}',
];

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map((v) => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();
const flag = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    Number(await num(a, m, args)) !== 0;

async function registryOwner(h: bigint): Promise<string | null> {
    try {
        return (await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
            .stackReader.readAddress().toString();
    } catch { return null; }
}
async function itemState(h: bigint) {
    try {
        const r = await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data');
        const init = r.stackReader.readBoolean();
        r.stackReader.readBigNumber(); r.stackReader.readAddress();
        const owner = r.stackReader.readAddressOpt();
        const t = await s.bc.runGetMethod(s.itemAddr(h), 'get_name_record');
        return { init, owner: owner ? owner.toString() : null, expiresAt: t.stackReader.readNumber() };
    } catch { return null; }
}
async function resolverState(h: bigint) {
    const o = await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: h } as any]);
    const owner = o.stackReader.readAddressOpt();
    const t = await s.bc.runGetMethod(s.resolver, 'name_term', [{ type: 'int', value: h } as any]);
    const expiresAt = t.stackReader.readNumber();
    const live = t.stackReader.readBoolean();
    return { owner: owner ? owner.toString() : null, expiresAt, live };
}

/** Per-name high-water marks, so monotonic properties can be checked. */
interface Watermark { nonce: number; expiry: number; wasPermanent: boolean }

async function checkInvariants(
    hashes: bigint[], marks: Map<string, Watermark>, trail: string[],
) {
    const where = (id: string) => `${id}\n--- action trail ---\n${trail.join('\n')}`;
    const now = s.bc.now!;

    // ---- global money invariants ----
    const balance = (await s.bc.getContract(s.registrar)).balance;
    const escrowed = await num(s.registrar, 'totalEscrowedBids');
    const freeBal = await num(s.registrar, 'freeBalance');
    expect(balance, where('I1 the registrar owes bidders more than it holds'))
        .toBeGreaterThanOrEqual(escrowed);
    expect(freeBal, where('I2 freeBalance is counting escrow as income'))
        .toBeLessThanOrEqual(balance - escrowed);

    for (const h of hashes) {
        const key = h.toString();
        const mark = marks.get(key)!;

        const registered = await flag(s.registrar, 'isRegistered', [h]);
        const available = await flag(s.registrar, 'isAvailable', [h]);
        const permanent = registered && await flag(s.registrar, 'isPermanent', [h]);
        const expiry = registered ? Number(await num(s.registrar, 'expiryOf', [h])) : 0;

        // ---- I3: availability is fully determined, with no third state ----
        const shouldBeAvailable = !registered || (!permanent && now >= expiry + GRACE);
        expect(available, where(`I3 availability disagrees with the record for ${key.slice(0, 10)}`))
            .toBe(shouldBeAvailable);

        // ---- I4: permanence is one-way ----
        if (mark.wasPermanent) {
            expect(permanent, where('I4 a permanent name stopped being permanent')).toBe(true);
            expect(available, where('I4 a permanent name became available')).toBe(false);
        }
        if (permanent) mark.wasPermanent = true;

        if (!registered) continue;

        const owner = await registryOwner(h);
        const res = await resolverState(h);
        const item = await itemState(h);
        const live = !permanent && now < expiry;
        const lapsedPastGrace = !permanent && now >= expiry + GRACE;

        // ---- I5: a lapsed name must go dark at the resolver ----
        if (res.expiresAt !== 0 && now >= res.expiresAt + GRACE) {
            expect(res.owner, where('I5 the resolver answered for a fully lapsed name')).toBeNull();
            expect(res.live, where('I5 name_term claims a lapsed name is live')).toBe(false);
        }

        // ---- I6/I7/I10: the three replicas agree while the name is live ----
        if (live) {
            if (res.owner !== null) {
                expect(res.owner, where(`I6 resolver names a different owner for ${key.slice(0, 10)}`))
                    .toBe(owner);
                expect(res.expiresAt, where('I6 resolver term disagrees with the registry')).toBe(expiry);
            }
            if (item && item.init) {
                expect(item.owner, where(`I7 the NFT and the registry disagree for ${key.slice(0, 10)}`))
                    .toBe(owner);
                expect(item.expiresAt, where('I10 item expiry disagrees with the registry')).toBe(expiry);
            }
        }

        // ---- I8: the F-12 staleness guard depends on a rising nonce ----
        const nonce = Number(await num(s.registrar, 'syncNonceOf', [h]));
        expect(nonce, where(`I8 the sync nonce went backwards for ${key.slice(0, 10)}`))
            .toBeGreaterThanOrEqual(mark.nonce);
        mark.nonce = nonce;

        // ---- I9: a live term is extend-only ----
        // (a name that fully lapsed and was re-registered legitimately restarts,
        // so the watermark resets there and only there)
        if (lapsedPastGrace) {
            mark.expiry = 0;
        } else if (!permanent) {
            expect(expiry, where(`I9 a live name's term was shortened for ${key.slice(0, 10)}`))
                .toBeGreaterThanOrEqual(mark.expiry);
            mark.expiry = expiry;
        }
    }
}

// ===========================================================================
// R21-I5 · REACHABILITY. THE SINGLE MOST IMPORTANT THING IN THIS FILE.
//
// The R21 regression-integrity meta-audit ran probe P4: make EVERY `Reveal`
// refuse before it does anything (`refundAndStop`, which returns COMPUTE EXIT 0).
// 73 of the 137 driven tests went red. All four of the 45-action fuzz seeds below
// stayed GREEN — every invariant held perfectly against a registry in which no
// name can be registered at all, because an invariant over an empty registry is
// vacuously true.
//
// The only thing standing between this file and total vacuity was ONE test, the
// coverage guard at the bottom, and even that guard was weaker than it looked: it
// counted `register ... -> 0` lines out of the trail, and `refundAndStop` RETURNS
// 0. An exit code cannot distinguish "the name was issued" from "the payment was
// handed back before anything happened" — which is the exact shape of the R16
// near-miss (400 silently-refused bids under a loop asserting `exit === 0`).
//
// So reachability is measured as OBSERVED STATE TRANSITIONS, not exit codes: a
// registration counts only if `isRegistered` flipped, a transfer only if the
// item's owner actually changed, a renewal only if the term actually moved, a
// lapse only if a live name actually became available. And every seed asserts it,
// not just one.
// ===========================================================================
interface Reach {
    issued: number;       // isRegistered flipped false -> true
    transferred: number;  // the item's owner actually changed
    renewed: number;      // expiryOf actually increased
    resynced: number;     // a ResyncOwner landed and left item.owner == registry owner
    recordSet: number;    // the resolver actually started answering for the name
    lapsed: number;       // a name that was live became available
    clockJumps: number;
}
const newReach = (): Reach => ({ issued: 0, transferred: 0, renewed: 0, resynced: 0,
                                 recordSet: 0, lapsed: 0, clockJumps: 0 });
const reachLine = (r: Reach) =>
    `issued=${r.issued} transferred=${r.transferred} renewed=${r.renewed} `
    + `resynced=${r.resynced} recordSet=${r.recordSet} lapsed=${r.lapsed} clock=${r.clockJumps}`;

/** Trails + reach profiles, shared across the tests in this describe so the
 *  aggregate guard does not have to re-run four walks. */
const WALKS = new Map<number, { trail: string[]; reach: Reach }>();

async function runWalk(seed: number, steps: number) {
    const rng = makeRng(seed);
    s = await deployStack({ fund: '900' });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });

    const actors: SandboxContract<TreasuryContract>[] = [];
    for (let i = 0; i < 4; i++) actors.push(await s.bc.treasury(`w${seed}-a${i}`, { balance: GRAM('5000') }));

    const hashes = NAMES.map(regNameHash);
    const marks = new Map<string, Watermark>();
    for (const h of hashes) marks.set(h.toString(), { nonce: 0, expiry: 0, wasPermanent: false });

    const trail: string[] = [`seed=${seed}`];
    let salt = 1000n;
    const pick = <T>(xs: T[]): T => xs[Math.floor(rng() * xs.length) % xs.length];

    // R21-I5 reachability accounting (see the block above runWalk)
    const reach = newReach();
    const wasLive = new Map<string, boolean>();
    for (const h of hashes) wasLive.set(h.toString(), false);

    for (let step = 0; step < steps; step++) {
        const nameIdx = Math.floor(rng() * NAMES.length) % NAMES.length;
        const name = NAMES[nameIdx];
        const h = hashes[nameIdx];
        const who = pick(actors);
        const other = pick(actors);
        const roll = rng();

        try {
            if (roll < 0.3) {
                // REGISTER (only meaningful when available; when not, the
                // registrar's refusal is itself part of what we are testing)
                const wasRegistered = await flag(s.registrar, 'isRegistered', [h]);
                const ownerBefore = wasRegistered ? await registryOwner(h) : null;
                const content = uriSuffixCell(name);
                const sl = salt++;
                await who.send({ to: s.registrar, value: GRAM('0.1'),
                                 body: commitBody(commitmentHash(h, sl, who.address)) });
                s.bc.now! += 120;
                const r = await who.send({
                    to: s.registrar, value: GRAM('60'),
                    body: revealBody({
                        nameHash: h, salt: sl, emojiCount: 2, numYears: 1 + (Math.floor(rng() * 3) % 3),
                        newOwner: who.address, name, content,
                        signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, who.address),
                    }),
                });
                // R21-I5: the exit code cannot tell an issuance from a refund
                // (refundAndStop returns 0), so ask the registry what happened.
                const nowRegistered = await flag(s.registrar, 'isRegistered', [h]);
                const ownerAfter = nowRegistered ? await registryOwner(h) : null;
                const reallyIssued = nowRegistered && (!wasRegistered || ownerAfter !== ownerBefore);
                if (reallyIssued) reach.issued++;
                trail.push(`${step} register ${nameIdx} by ${who.address.toString().slice(0, 8)} -> ${exitOf(r, s.registrar)}`
                    + `${reallyIssued ? ' ISSUED' : ' (no issuance)'}`);
            } else if (roll < 0.45) {
                const expBefore = (await flag(s.registrar, 'isRegistered', [h]))
                    ? Number(await num(s.registrar, 'expiryOf', [h])) : 0;
                const r = await who.send({ to: s.registrar, value: GRAM('60'),
                                           body: renewV2Body({ nameHash: h, numYears: 1 }) });
                const expAfter = (await flag(s.registrar, 'isRegistered', [h]))
                    ? Number(await num(s.registrar, 'expiryOf', [h])) : 0;
                if (expAfter > expBefore) reach.renewed++;
                trail.push(`${step} renew ${nameIdx} -> ${exitOf(r, s.registrar)}`
                    + `${expAfter > expBefore ? ` TERM ${expBefore}->${expAfter}` : ' (term did not move)'}`);
            } else if (roll < 0.62) {
                const before = await itemState(h);
                const r = await who.send({
                    to: s.itemAddr(h), value: GRAM('1'),
                    body: transferBody({ newOwner: other.address, responseDestination: who.address,
                                         forwardTonAmount: 0n }),
                });
                const after = await itemState(h);
                const moved = !!before?.owner && !!after?.owner && before.owner !== after.owner;
                if (moved) reach.transferred++;
                trail.push(`${step} transfer ${nameIdx} ${who.address.toString().slice(0, 8)}->${other.address.toString().slice(0, 8)} -> ${exitOf(r, s.itemAddr(h))}`
                    + `${moved ? ' MOVED' : ' (owner unchanged)'}`);
            } else if (roll < 0.72) {
                const r = await who.send({ to: s.itemAddr(h), value: GRAM('0.5'), body: resyncOwnerBody() });
                const after = await itemState(h);
                const inStep = !!after?.owner && after.owner === (await registryOwner(h));
                if (exitOf(r, s.itemAddr(h)) === 0 && inStep) reach.resynced++;
                trail.push(`${step} resync ${nameIdx} -> ${exitOf(r, s.itemAddr(h))}`);
            } else if (roll < 0.84) {
                const before = await resolverState(h);
                const r = await who.send({
                    to: s.resolver, value: GRAM('0.2'),
                    body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET,
                                          record: beginCell().storeAddress(who.address).endCell() }),
                });
                const after = await resolverState(h);
                if (exitOf(r, s.resolver) === 0 && after.owner !== null
                    && (before.owner === null || before.expiresAt !== after.expiresAt
                        || before.owner !== after.owner || after.live)) reach.recordSet++;
                trail.push(`${step} setRecord ${nameIdx} -> ${exitOf(r, s.resolver)}`);
            } else {
                // TIME. The interesting jumps are the ones that land inside or
                // just past a grace window, so bias toward those rather than
                // sampling uniformly over a decade.
                const jumps = [3600, 86400, YEAR - 100, YEAR + 10, GRACE + 10, YEAR + GRACE + 10];
                const dt = pick(jumps);
                s.bc.now! += dt;
                reach.clockJumps++;
                trail.push(`${step} clock +${dt}`);
            }
        } catch (e: any) {
            trail.push(`${step} threw ${String(e.message).slice(0, 80)}`);
        }

        // R21-I5: a lapse is a state transition nobody sends a message for, so
        // it is counted here rather than in an action arm.
        for (const hh of hashes) {
            const k = hh.toString();
            const liveNow = (await flag(s.registrar, 'isRegistered', [hh]))
                && !(await flag(s.registrar, 'isAvailable', [hh]));
            if (wasLive.get(k) && !liveNow) reach.lapsed++;
            wasLive.set(k, liveNow);
        }

        await checkInvariants(hashes, marks, trail);
    }
    // eslint-disable-next-line no-console
    console.log(`  [reach seed 0x${seed.toString(16)}] ${reachLine(reach)}`);
    WALKS.set(seed, { trail, reach });
    return trail;
}

describe('R7-19 · invariants under a randomised walk', () => {
    // Several independent seeds: one walk explores one corner of the space, and
    // the whole value of the technique is in the corners nobody chose.
    for (const seed of [0x5eed, 0xc0ffee, 0x1337, 0xbeef]) {
        it(`holds across 45 random actions (seed 0x${seed.toString(16)})`, async () => {
            const trail = await runWalk(seed, 45);
            expect(trail.length).toBeGreaterThan(40);

            // R21-I5. EVERY SEED CARRIES ITS OWN REACHABILITY GUARD. Without this
            // the assertion above is `45 lines were appended to an array`, which is
            // true of a registry that refuses every message. Probe P4 proved that
            // is not hypothetical: with every Reveal refused these four tests were
            // the ones that stayed green while 73 other tests went red.
            const { reach } = WALKS.get(seed)!;
            const where = (m: string) => `${m}\n  reach: ${reachLine(reach)}\n`
                + `--- action trail ---\n${trail.join('\n')}`;
            expect(reach.issued,
                where('NO NAME WAS EVER ISSUED — every invariant below held vacuously'))
                .toBeGreaterThan(0);
            expect(reach.clockJumps,
                where('the clock never moved, so no expiry or grace edge was explored'))
                .toBeGreaterThan(0);
            // At least three DIFFERENT kinds of state change, so a walk that only
            // ever registers cannot claim to have explored the lifecycle.
            const kinds = [reach.issued, reach.transferred, reach.renewed,
                           reach.resynced, reach.recordSet, reach.lapsed]
                .filter((n) => n > 0).length;
            expect(kinds, where('the walk only ever reached one kind of state'))
                .toBeGreaterThanOrEqual(3);
        }, 180_000);
    }

    it('the walk actually reaches the interesting states, not just the easy ones', () => {
        // R21-I5. This test used to run a FIFTH walk and grep its trail for
        // `register ... -> 0`. Two problems, both now fixed:
        //
        //   1. `refundAndStop` returns compute exit 0, so `-> 0` matched a
        //      registration that was REFUSED AND REFUNDED just as well as one that
        //      issued a name. The guard could not see P4 coming.
        //   2. it covered one seed. The other three were unguarded.
        //
        // It is now the AGGREGATE over the four walks the seed tests already ran
        // (no fifth walk), and it is stated over observed state transitions.
        expect(WALKS.size, 'the four seed walks must have run first').toBe(4);
        const total = newReach();
        for (const { reach } of WALKS.values())
            for (const k of Object.keys(total) as (keyof Reach)[]) total[k] += reach[k];
        // eslint-disable-next-line no-console
        console.log(`\n  [reach TOTAL over 4 seeds x 45 actions] ${reachLine(total)}`);

        expect(total.issued, 'no registration ever issued a name across ANY seed').toBeGreaterThan(0);
        expect(total.transferred, 'no NFT ever actually changed hands').toBeGreaterThan(0);
        expect(total.renewed, 'no term was ever actually extended').toBeGreaterThan(0);
        expect(total.lapsed, 'no name ever actually lapsed, so grace was never explored')
            .toBeGreaterThan(0);
        expect(total.recordSet, 'the resolver was never actually written').toBeGreaterThan(0);
        expect(total.clockJumps).toBeGreaterThan(0);
    });
});
