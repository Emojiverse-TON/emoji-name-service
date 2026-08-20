// =============================================================================
// P1 — NO ARITHMETIC FAULT ANYWHERE, ON THE R26 BYTECODE
// =============================================================================
//
// PARTIAL COVER FOR A SYMBOLIC GATE THAT CANNOT RUN HERE. NOT A REPLACEMENT.
// `scripts/tsa-gate.mjs` asserts `arithmetic == 0` on receivers, where
// "arithmetic" is TSA's {integer-overflow, integer-out-of-range, cell-overflow,
// division-by-zero}. R26 moved the registrar and item code hashes, the committed
// ceilings in audit/round21/tsa/tsa-baseline.json were measured on R25, and the
// gate therefore SKIPS — "a skip, not a pass". TSA proves the property over ALL
// inputs on a path by constraint solving; this file SAMPLES concrete inputs. A
// fault behind a 256-bit equality is unreachable by sampling at any N. See the
// header of `_fuzz.ts` for exactly what a green run here does and does not
// license.
//
// WHAT P1 DRIVES: VALUES. Bodies are built at the shape the struct declares and
// filled with adversarial values — every edge of every declared field width,
// plus the small integers each semantic range starts and ends at. Shape
// corruption is P6's job, so a bare VM fault seen HERE is a fault reachable with
// a body a real front end could serialise, which is a strictly worse class.
//
// Prices, numYears, emojiCount, bid amounts, referral bps, royalty
// numerator/denominator, rent reserves and every `coins` field are driven across
// their full legal ranges AND just outside them, at BOTH rows of
// tests/_chainfees.ts (MAINNET_LIVE and the pessimistic MAINNET_LEGACY_6X).
import { describe, it, expect } from 'vitest';
import { Address, beginCell, toNano } from '@ton/core';
import {
    SEED, SCALE, N, Rng, Prop, banner, fuzzStack, FStack, drive, GRAM, MAX_COINS,
    incomingArms, armFor, buildBody, errorCatalogue, constOf, outcome, tryGet,
    isArithFault, isBareVmFault, isOutOfGas, faultName, TVM_ARITH, Which, senderClasses, fuzzValue,
    MAINNET_LIVE, MAINNET_LEGACY_6X, FeeSchedule, register, genName, genSingle,
    regNameHash, randomAddr,
} from './_fuzz';

// -----------------------------------------------------------------------------
// The integer corpus. Every boundary of every width the contracts declare, both
// signs, plus the int257 extremes a caller can actually push onto a get-method's
// stack. `priceRegister(2, -1000)` returned -9,990 GRAM and a huge numYears threw
// exit 4 before R10-3 bounded it; this is the corpus that finds the next one.
// -----------------------------------------------------------------------------
const WIDTHS = [1, 8, 16, 31, 32, 63, 64, 119, 120, 127, 128, 255, 256, 257];
const INT_CORPUS: bigint[] = (() => {
    const v = new Set<bigint>([0n, 1n, -1n, 2n, -2n, 5n, 6n, 7n, 8n, 10n, 11n, 100n, -100n]);
    for (const w of WIDTHS) {
        const p = 1n << BigInt(w);
        v.add(p); v.add(p - 1n); v.add(-p); v.add(-(p - 1n)); v.add(p + 1n); v.add(-(p + 1n));
    }
    // TVM's int257 extremes — the largest and smallest a stack entry can hold
    v.add((1n << 256n) - 1n); v.add(-(1n << 256n));
    return [...v];
})();

// -----------------------------------------------------------------------------
// P1a — THE PURE-COMPUTATION SURFACE (get-methods)
// -----------------------------------------------------------------------------
// Getters are the surface every front end, indexer and monitor reads, and the
// project already has two findings here: V7-34/R10-3 (unbounded numYears and
// tier fall-through, one of which threw exit 4) and R23-7 (`partnerBpsOf` and
// `referrerRate` underflowed on `addr_none`, a value one of this contract's own
// getters RETURNS). So the corpus includes both wild integers and the address
// arms a round-trip can produce.
interface GetSpec { name: string; arity: number; /** result must be >= 0 */ nonNeg?: boolean }
const REGISTRAR_GETTERS: GetSpec[] = [
    { name: 'priceRegister', arity: 2, nonNeg: true },
    { name: 'priceRenew', arity: 2, nonNeg: true },
    { name: 'registerOpsBudget', arity: 1, nonNeg: true },
    { name: 'expiryOf', arity: 1, nonNeg: true },
    { name: 'emojiCountOf', arity: 1, nonNeg: true },
    { name: 'isRegistered', arity: 1 },
    { name: 'isAvailable', arity: 1 },
    { name: 'isPermanent', arity: 1 },
    { name: 'inGracePeriod', arity: 1 },
    { name: 'syncNonceOf', arity: 1, nonNeg: true },
    { name: 'minNextBid', arity: 1, nonNeg: true },
    { name: 'auctionEndsAt', arity: 1, nonNeg: true },
    { name: 'hasAuction', arity: 1 },
    { name: 'commitmentAt', arity: 1, nonNeg: true },
    { name: 'ownerOf', arity: 1 },
    { name: 'auctionOf', arity: 1 },
    { name: 'permanentPrice', arity: 0, nonNeg: true },
    { name: 'freeBalance', arity: 0 },
    { name: 'totalEscrowedBids', arity: 0, nonNeg: true },
    { name: 'liveAuctionCount', arity: 0, nonNeg: true },
    { name: 'totalNames', arity: 0, nonNeg: true },
    { name: 'maxEmojiCount', arity: 0, nonNeg: true },
    { name: 'maxTotalTerm', arity: 0, nonNeg: true },
    { name: 'referralBps', arity: 0, nonNeg: true },
];

describe('P1a — the pure-computation surface answers, or refuses; it never faults', () => {
    it('every numeric getter, across the int257 corpus, at both fee schedules', async () => {
        banner('P1a getter arithmetic');
        const p = new Prop('P1a', 'get-methods across the int257 corpus');
        const rng = new Rng(SEED).child('P1a');
        const faults: string[] = [];
        const threw = new Map<string, number>();
        let unrepresentable = 0;

        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
            const s = await fuzzStack({ sched, fund: '200' });
            // put SOMETHING in every dictionary the getters read, so the probes
            // are not all answering "empty structure"
            const alice = await s.bc.treasury('alice', { balance: GRAM('10000000') });
            await register(s, alice, genName(3, 2), 2, 1);

            const rounds = N(2);
            for (let round = 0; round < rounds; round++) {
                for (const g of REGISTRAR_GETTERS) {
                    const argsets: bigint[][] = [];
                    if (g.arity === 0) argsets.push([]);
                    else if (g.arity === 1) for (const a of INT_CORPUS) argsets.push([a]);
                    else for (const a of INT_CORPUS) argsets.push([a, rng.pick(INT_CORPUS)]);

                    for (const args of argsets) {
                        const r = await tryGet(s.bc, s.registrar, g.name, args);
                        // `unrepresentable` is @ton/core refusing to put |v| > int257
                        // on the stack. The CHAIN never saw it, so it is counted
                        // apart from anything the contract did.
                        p.tick(r.ok ? 'ok' : r.unrepresentable ? 'unrepresentable' : `exit${r.exit}`);
                        if (!r.ok) {
                            if (r.unrepresentable) { unrepresentable++; continue; }
                            threw.set(`${g.name}/${r.exit}`, (threw.get(`${g.name}/${r.exit}`) ?? 0) + 1);
                            if (TVM_ARITH.has(r.exit)) {
                                faults.push(`${sched.name} ${g.name}(${args.join(',')}) -> `
                                    + `exit ${r.exit} ${faultName(r.exit)}`);
                            }
                            continue;
                        }
                        if (g.nonNeg) {
                            const v = r.stack.readBigNumber();
                            if (v < 0n) faults.push(`${sched.name} ${g.name}(${args.join(',')}) -> NEGATIVE ${v}`);
                        }
                    }
                }
                // R23-7's arm: an `addr_none` fed back into the two address getters
                for (const m of ['partnerBpsOf', 'referrerRate']) {
                    const none = beginCell().storeUint(0, 2).endCell();
                    const r = await tryGet(s.bc, s.registrar, m, [none]);
                    p.tick(r.ok ? 'ok' : `exit${r.exit}`);
                    if (!r.ok) faults.push(`${sched.name} ${m}(addr_none) -> exit ${r.exit} ${faultName(r.exit)}`);
                    const r2 = await tryGet(s.bc, s.registrar, m,
                        [beginCell().storeAddress(randomAddr(rng, rng.pick([0, -1, 1]))).endCell()]);
                    p.tick(r2.ok ? 'ok' : `exit${r2.exit}`);
                    if (!r2.ok) faults.push(`${sched.name} ${m}(random wc) -> exit ${r2.exit} ${faultName(r2.exit)}`);
                }
            }
        }

        // The DOMAIN invariants V7-34 / R10-3 installed, re-measured rather than assumed
        const s = await fuzzStack({ fund: '50' });
        const MAX_EC = Number(constOf('registrar', 'MAX_EMOJI_COUNT'));
        const MAX_Y = Number(constOf('registrar', 'MAX_YEARS'));
        for (let ec = -2; ec <= MAX_EC + 2; ec++) {
            let prev = -1n;
            for (let y = -2; y <= MAX_Y + 2; y++) {
                const r = await tryGet(s.bc, s.registrar, 'priceRegister', [BigInt(ec), BigInt(y)]);
                p.tick('domain');
                if (!r.ok) { faults.push(`priceRegister(${ec},${y}) faulted ${r.exit}`); continue; }
                const v = r.stack.readBigNumber();
                const inDomain = ec >= 2 && ec <= MAX_EC && y >= 1 && y <= MAX_Y;
                if (!inDomain && v !== 0n) faults.push(`priceRegister(${ec},${y}) = ${v} outside its domain (want 0)`);
                if (inDomain && v <= 0n) faults.push(`priceRegister(${ec},${y}) = ${v} inside its domain`);
                if (inDomain && y > 1 && v < prev) faults.push(`priceRegister(${ec},${y}) = ${v} < ${prev} at ${y - 1}`);
                if (inDomain) prev = v;
            }
        }
        p.report(`getters=${REGISTRAR_GETTERS.length} corpus=${INT_CORPUS.length} `
            + `chain-rejected=${[...threw.keys()].join(',') || 'none'} `
            + `client-unrepresentable(|v|>int257, chain never saw them)=${unrepresentable}`);
        for (const f of faults) console.log('   !!! ' + f);
        expect(faults).toEqual([]);
    }, 1_800_000);
});

// -----------------------------------------------------------------------------
// P1b — THE RECEIVER SURFACE, DRIVEN BY VALUE
// -----------------------------------------------------------------------------
// Every arm of every incoming union, at the shape its struct declares, with
// adversarial field values, from every identity that can pass that contract's
// front door. Any TVM arithmetic exit here is a finding by construction: the
// body is well-formed, so no "nobody would send that" defence applies.
describe('P1b — every arm, well-formed shape, adversarial values', () => {
    it('no arithmetic fault on any arm of any contract, at both fee schedules', async () => {
        banner('P1b receiver value fuzz');
        const p = new Prop('P1b', 'well-formed bodies, hostile field values, all four contracts');
        const rng = new Rng(SEED).child('P1b');
        const faults: string[] = [];
        const bare: string[] = [];
        let outOfGas = 0;

        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
            const s = await fuzzStack({ sched, fund: '400' });
            const alice = await s.bc.treasury('alice', { balance: GRAM('10000000') });
            const bob = await s.bc.treasury('bob', { balance: GRAM('10000000') });
            const item = await register(s, alice, genName(21, 2), 2, 1);
            expect(item).not.toBeNull();
            const snap = s.bc.snapshot();

            const targets: [Which, Address, Address | undefined][] = [
                ['registrar', s.registrar, alice.address],
                ['collection', s.collection, alice.address],
                ['item', item!, alice.address],
                ['resolver', s.resolver, alice.address],
            ];
            const reps = N(2);
            for (const [w, to, owner] of targets) {
                for (const a of incomingArms(w)) {
                    for (const { cls, from } of senderClasses(s, w, { stranger: bob.address, owner })) {
                        await s.bc.loadFrom(snap);
                        for (let i = 0; i < reps; i++) {
                            const b = buildBody(a, rng, { hostile: true, addr: rng.chance(0.3)
                                ? randomAddr(rng, rng.pick([0, -1])) : alice.address });
                            const value = fuzzValue(rng, cls);
                            const r = await drive(s, from, to, b.cell, value, rng.chance(0.5));
                            const o = outcome(r, to);
                            p.tick(o.code);
                            if (isOutOfGas(o.code)) { outOfGas++; continue; }
                            if (isArithFault(o.code)) {
                                faults.push(`${sched.name} ${w}.${a.name} from=${cls} value=${value} `
                                    + `-> exit ${o.code} ${faultName(o.code!)}  body=${b.label}`);
                            } else if (isBareVmFault(o.code) && o.refusal === null) {
                                bare.push(`${w}.${a.name}/${cls}: exit ${o.code} ${faultName(o.code!)} — ${b.label}`);
                            }
                        }
                    }
                }
            }
        }
        p.report(`bare-VM (non-arithmetic) on well-formed shapes: ${bare.length}; `
            + `out-of-gas (a funding outcome, see _fuzz.ts OUT_OF_GAS): ${outOfGas}`);
        for (const b of new Set(bare)) console.log('       ' + b);
        for (const f of faults) console.log('   !!! ' + f);
        // The property the TSA gate asserts: ZERO arithmetic faults on receivers.
        expect(faults).toEqual([]);
        // A well-formed body must never produce a bare VM fault either — the
        // shape surface is P6's, and nothing here corrupts a shape.
        expect([...new Set(bare)]).toEqual([]);
    }, 1_800_000);
});

// -----------------------------------------------------------------------------
// P1c — THE `coins` FIELDS AND THE MESSAGE VALUE, AT THEIR CEILINGS
// -----------------------------------------------------------------------------
// `coins` is varuint16: 2^120-1. Three fields carry it (StartAuction.startBid,
// WithdrawFees.amount, and the message value itself) and every one of them feeds
// an arithmetic expression — the 1.05x min-raise, the escrow total, the free
// balance. R25-A already proved a lot LISTED at the ceiling fits in its dict
// leaf; this drives the ARITHMETIC downstream of that.
describe('P1c — every `coins` field at and around the varuint16 ceiling', () => {
    it('startBid, withdraw amount and msg value across the full coins range', async () => {
        banner('P1c coins ceiling');
        const p = new Prop('P1c', 'coins fields at 2^120-1 and around it');
        const rng = new Rng(SEED).child('P1c');
        const faults: string[] = [];
        const COINS: bigint[] = [
            0n, 1n, 2n, GRAM('0.05'), GRAM('150'), GRAM('1000'),
            (1n << 63n) - 1n, 1n << 63n, (1n << 64n) - 1n, 1n << 64n,
            (1n << 119n) - 1n, 1n << 119n, MAX_COINS - 1n, MAX_COINS,
        ];

        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
            const s = await fuzzStack({ sched, fund: '400' });
            const alice = await s.bc.treasury('alice', { balance: GRAM('100000000') });
            const snap = s.bc.snapshot();
            const start = armFor('registrar', 'StartAuction');
            const wd = armFor('registrar', 'WithdrawFees');

            for (const c of COINS) {
                // --- StartAuction at every coins value, then a bid against it
                await s.bc.loadFrom(snap);
                const name = genSingle(rng.int(400));
                const h = regNameHash(name);
                const body = buildBody(start, rng, {
                    values: { emojiCount: 1n, numYears: 1n, nameHash: h, duration: 86400n,
                              sigValidUntil: BigInt((s.bc.now as number) + 900), startBid: c },
                });
                const r = await drive(s, s.admin.address, s.registrar, body.cell, GRAM('2'));
                const o = outcome(r, s.registrar);
                p.tick(o.code);
                if (isArithFault(o.code)) faults.push(`StartAuction startBid=${c} -> ${faultName(o.code!)}`);

                // minNextBid must be answerable and sane at any listed price
                const mnb = await tryGet(s.bc, s.registrar, 'minNextBid', [h]);
                p.tick(mnb.ok ? 'ok' : `exit${mnb.exit}`);
                if (!mnb.ok) faults.push(`minNextBid after startBid=${c} -> exit ${mnb.exit} ${faultName(mnb.exit)}`);
                else { const v = mnb.stack.readBigNumber();
                       if (v < 0n) faults.push(`minNextBid negative (${v}) at startBid=${c}`); }

                // --- WithdrawFees at every coins value
                const wbody = buildBody(wd, rng, { values: { amount: c }, addr: s.admin.address });
                const rw = await drive(s, s.admin.address, s.registrar, wbody.cell, GRAM('0.05'));
                const ow = outcome(rw, s.registrar);
                p.tick(ow.code);
                if (isArithFault(ow.code)) faults.push(`WithdrawFees amount=${c} -> ${faultName(ow.code!)}`);

                // --- the message VALUE itself, on the two paid public arms
                for (const armName of ['PlaceBid', 'RenewName']) {
                    const a = armFor('registrar', armName);
                    const b = buildBody(a, rng, { values: { nameHash: h, numYears: 1n } });
                    // a treasury cannot send 2^120, so the value sweep is bounded
                    // by what an account can hold; the FIELD sweep above is not.
                    const v = c > GRAM('9000000') ? GRAM('9000000') : c;
                    const rr = await drive(s, alice.address, s.registrar, b.cell, v);
                    const oo = outcome(rr, s.registrar);
                    p.tick(oo.code);
                    if (isArithFault(oo.code)) faults.push(`${armName} value=${v} -> ${faultName(oo.code!)}`);
                }
            }
        }
        p.report(`coins values driven: ${COINS.length} x 2 schedules x 4 sites`);
        for (const f of faults) console.log('   !!! ' + f);
        expect(faults).toEqual([]);
    }, 1_800_000);
});

// -----------------------------------------------------------------------------
// P1d — THE BPS AND ROYALTY ARITHMETIC
// -----------------------------------------------------------------------------
// Referral bps, per-referrer overrides, partner splits and the collection's
// royalty numerator/denominator are the four places this system divides. TSA's
// `division-by-zero` checker is in the gate's ARITHMETIC set; a zero denominator
// is the input that would trip it.
describe('P1d — bps and royalty: every split, including the zero denominator', () => {
    it('referral / partner / royalty across 0..2^16-1 with no division fault', async () => {
        banner('P1d bps + royalty');
        const p = new Prop('P1d', 'referral, partner and royalty splits incl. zero denominator');
        const rng = new Rng(SEED).child('P1d');
        const faults: string[] = [];
        const BPS: bigint[] = [0n, 1n, 499n, 500n, 1999n, 2000n, 2001n, 2999n, 3000n, 3001n,
                               3299n, 3300n, 3301n, 9999n, 10000n, 10001n, 32767n, 65534n, 65535n];

        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
            const s = await fuzzStack({ sched, fund: '300' });
            const alice = await s.bc.treasury('alice', { balance: GRAM('10000000') });
            const snap = s.bc.snapshot();

            for (const bps of BPS) {
                await s.bc.loadFrom(snap);
                for (const [w, armName, field] of [
                    ['registrar', 'SetReferralBps', 'referralBps'],
                    ['registrar', 'SetPartner', 'bps'],
                    ['registrar', 'SetReferrerRate', 'bps'],
                ] as [Which, string, string][]) {
                    const a = armFor(w, armName);
                    const b = buildBody(a, rng, { values: { [field]: bps }, addr: alice.address });
                    const r = await drive(s, s.admin.address, s.registrar, b.cell, GRAM('0.2'));
                    const o = outcome(r, s.registrar);
                    p.tick(o.code);
                    if (isArithFault(o.code)) faults.push(`${armName} ${field}=${bps} -> ${faultName(o.code!)}`);
                }
                // and then a real registration, so the split is actually COMPUTED
                const nm = genName(500 + Number(bps % 97n), 2);
                const it = await register(s, alice, nm, 2, 1);
                p.tick(it ? 'registered' : 'refused');
                const share = await tryGet(s.bc, s.registrar, 'partnerShare', []);
                p.tick(share.ok ? 'ok' : `exit${share.exit}`);
                if (!share.ok) faults.push(`partnerShare after bps=${bps} -> exit ${share.exit}`);
            }

            // royalty numerator/denominator, including denominator 0
            const setRoyalty = armFor('collection', 'SetRoyalty');
            const hasRoyaltyRef = setRoyalty.fields.some(f => f.kind === 'ref');
            for (const [num, den] of [[0n, 0n], [1n, 0n], [0n, 1n], [1n, 1n], [5n, 100n],
                                      [100n, 5n], [65535n, 1n], [1n, 65535n],
                                      [(1n << 16n) - 1n, (1n << 16n) - 1n]] as [bigint, bigint][]) {
                const ref = beginCell().storeUint(num, 16).storeUint(den, 16)
                    .storeAddress(alice.address).endCell();
                const b = hasRoyaltyRef
                    ? buildBody(setRoyalty, rng, { refCell: ref, addr: alice.address })
                    : buildBody(setRoyalty, rng, { values: { numerator: num, denominator: den } });
                const r = await drive(s, s.admin.address, s.collection, b.cell, GRAM('0.2'));
                const o = outcome(r, s.collection);
                p.tick(o.code);
                if (isArithFault(o.code)) faults.push(`SetRoyalty ${num}/${den} -> ${faultName(o.code!)}`);
                // and read it back the way a marketplace does
                const rr = await tryGet(s.bc, s.collection, 'royalty_params', []);
                p.tick(rr.ok ? 'ok' : `exit${rr.exit}`);
                if (!rr.ok && isArithFault(rr.exit))
                    faults.push(`royalty_params after ${num}/${den} -> ${faultName(rr.exit)}`);
            }
        }
        p.report(`bps values: ${BPS.length} x 3 arms x 2 schedules; royalty pairs: 9 x 2`);
        for (const f of faults) console.log('   !!! ' + f);
        expect(faults).toEqual([]);
    }, 1_800_000);
});
