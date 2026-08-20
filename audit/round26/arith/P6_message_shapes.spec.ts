// =============================================================================
// P6 — THE MESSAGE-SHAPE SURFACE
// =============================================================================
//
// !!! THIS FILE FOUND A DEFECT. READ THE NEXT SECTION BEFORE THE REST. !!!
//
// -----------------------------------------------------------------------------
// R26-FUZZ-1 · `emoji_nft_collection.tolk` `SyncOwner` — a bare exit 9 that ANY
// sender reaches, and that eats a bounce-stripped wallet's whole attachment.
// -----------------------------------------------------------------------------
// This is R26-3's class, on the contract whose code hash did NOT move in R26, in
// the arm IMMEDIATELY ABOVE the arm R23-4 fixed for exactly this reason.
//
//   struct (0x4d92bb13) SyncOwner { queryId: uint64  index: uint256
//                                   newOwner: address  syncNonce: uint32 }
//
//   SyncOwner => {
//       val deploy = calcItemDeploy(storage.itemCode, msg.index);   // <-- lazy load
//       assert (in.senderAddress == deploy.calculateAddress()) throw ERR_NOT_ITEM;
//       ...
//   }
//
// Tolk's `lazy` load fires at first field access, so `msg.index` underflows on a
// short body — BEFORE the `ERR_NOT_ITEM` sender check, so every sender reaches
// it. There is no `remainingBitsCount()` guard on this arm. MEASURED on the
// shipped R26 bytecode (build 83BF3A15), body = the 32-bit opcode alone, from an
// ordinary treasury wallet with no relationship to the system, 0.1 GRAM:
//
//     bounceable      exit 9,  0.099850865 returned, collection keeps 0
//     NON-bounceable  exit 9,  0.000000000 returned, collection keeps 0.099919266
//
// and the arm directly BELOW it in the same `match`, which R23-4 fixed after TSA
// pointed at it:
//
//     AskRoyaltyParams op-only, NON-bounceable   exit 0, RejectedRefund 468,
//                                                0.099757932 returned
//
// Same file, same `match`, same shape of bug, one guard apart. R8-12 measured a
// real wallet stripping the bounce bit, so the second row is a real population;
// and the collection is a ONE-WAY VALUE SINK (AUDIT_R26_LAUNCH_READINESS.md §4:
// "no withdraw op, no RAWRESERVE, no setCode"), so anything absorbed here is
// burned, not merely mis-parked.
//
// Exit 9 is in no error table. No front end can translate it. It is the exact
// sentence R26-3 was written with, and R26-3 was rated MEDIUM.
//
// SECOND INSTANCE, LOWER SEVERITY: `emoji_resolver_v2.tolk` `SetRecord`
// (0xd4255c7a) is the same shape — op-only, truncated, or `Maybe` set with no
// ref, all exit 9, all reachable by any sender, 0.099910666 absorbed on a
// non-bounceable send. AUDIT_R26_LAUNCH_READINESS.md §4 half-records this
// ("the resolver's `ERR_BAD_BODY = 468` is declared and never thrown") but
// frames it as an unused constant rather than as a wallet-reachable exit 9. The
// resolver is inert (`resolverCount() == 0`), which is why it is second.
//
// The two are pinned below as `WALLET_REACHABLE_UNDERFLOW`. The assertion is a
// SUBSET check, not an equality: fixing either one keeps this file green and
// prints the fix, while a THIRD arm joining them turns it red.
//
// -----------------------------------------------------------------------------
// WHAT THIS FILE IS
// -----------------------------------------------------------------------------
// NOT SYMBOLIC EXECUTION — see `_fuzz.ts`. `scripts/tsa-gate.mjs` SKIPS on the
// R26 build (its ratchet was measured on R25) and its second assertion is a
// per-contract CELL-UNDERFLOW CEILING — 92 / 51 / 26 / 21 — i.e. the project's
// own position is that cell-underflow is BOUNDED, not zero. That ceiling is a
// count of symbolic paths and says nothing about WHICH arms or WHO can reach
// them, which is the distinction every fix in this class has turned on (R17-7,
// R21-1, R21-2, R23-4, R26-3 all closed the wallet-reachable ones and left the
// operator-only ones open, deliberately).
//
// So P6 measures the same property the ratchet does, but bucketed by SENDER, and
// asserts two different things about the two buckets:
//
//   TIER A — reachable by a NON-PRIVILEGED sender (a stranger, or the holder's
//            own wallet on the item). Zero tolerance, modulo the two arms named
//            above. This is the R26-3 class.
//   TIER B — reachable only by the ADMIN or by a SIBLING CONTRACT. Ratcheted
//            against a committed per-arm inventory, exactly as the TSA ceiling
//            is ratcheted: a new arm underflowing is a failure, a disappearing
//            one is a fix and is printed.
//
// AND, IN BOTH TIERS, ZERO ARITHMETIC FAULTS (exit 4 / 5 / 8). That is the gate's
// first assertion, and it is unconditional here too.
//
// The mutations are listed in `_fuzz.ts` MUTATIONS. Three are named for the
// finding they model: `op-only` is R23-4, `maybe-on-no-ref` is R26-3 generalised
// to every `Maybe ^Cell` in the system (it preserves the body LENGTH, which is
// what defeated `SetRecord`'s 353-bit assert), and `exact-len-wrong-refs` is the
// same idea for a fixed-length body with a required ref.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, toNano } from '@ton/core';
import {
    SEED, SCALE, N, Rng, Prop, banner, fuzzStack, FStack, GRAM, drive, outcome,
    incomingArms, buildBody, mutate, MUTATIONS, MutKind, errorCatalogue,
    isArithFault, isBareVmFault, isOutOfGas, faultName, Which, senderClasses, fuzzValue,
    received, balanceOf, register, genName, randomAddr, codeHash, unbuildable,
    MAINNET_LIVE, MAINNET_LEGACY_6X, FeeSchedule,
} from './_fuzz';

// -----------------------------------------------------------------------------
// THE TWO COMMITTED INVENTORIES
// -----------------------------------------------------------------------------
/**
 * TIER A. Arms a NON-PRIVILEGED sender can drive into a bare TVM fault.
 *
 * This is not a ceiling to be widened. Both entries are the finding documented
 * at the top of this file; both are `<contract>.<arm>` exactly as the parser
 * names them. Adding to this list is a decision to ship a wallet-reachable exit
 * 9 and must be argued in the audit round that adds it.
 */
const WALLET_REACHABLE_UNDERFLOW = new Set<string>([
    'collection.SyncOwner',     // R26-FUZZ-1, MEDIUM — see the header
    'resolver.SetRecord',       // R26-FUZZ-2, LOW (resolverCount() == 0)
]);

/**
 * TIER B. Arms only the admin or a sibling contract can drive into a bare TVM
 * fault. Measured on build 38A83B19 / 61C10A36 / 83BF3A15 / 7BFE19CF.
 *
 * These are the arms R17-7 / R21-1 / R21-2 / R23-4 deliberately did NOT guard:
 * eleven registrar arms carry `remainingBitsCount() != BODY_…` and the rest rely
 * on Tolk's `lazy` load, which underflows on a short body. From an OPERATOR that
 * is a mis-built admin script, not an attack; from a SIBLING it needs one of the
 * four contracts to be replaced by something that builds bodies wrong.
 *
 * Committed as an inventory rather than a count so the ratchet says WHICH arm
 * moved — a count of 51 tells an operator nothing they can act on.
 */
const PRIVILEGED_UNDERFLOW = new Set<string>([
    // --- registrar, from the ADMIN (26 arms are admin-gated; these underflow
    //     after the admin check rather than before it)
    'registrar.WithdrawFees', 'registrar.UpdateSigner', 'registrar.AddResolver',
    'registrar.RemoveResolver', 'registrar.SetFirstYearPrice', 'registrar.SetFeeDestination',
    'registrar.SetCommitTiming', 'registrar.InitiateAdminTransfer', 'registrar.SetAdminTimelock',
    'registrar.SetReferralBps', 'registrar.SetPermanentPrice', 'registrar.SetPartner',
    'registrar.RemovePartner', 'registrar.SetReferrerRate', 'registrar.RemoveReferrerRate',
    'registrar.StartAuction', 'registrar.SetNormalizationPolicy', 'registrar.AdminMint',
    'registrar.AdminImport', 'registrar.SetNftCollection',
    // R25-6/R17-13: CancelAuction's body-length guard is `!isAdminCancel &&
    // remainingBitsCount() != BODY_OP_QUERYID_HASH`, i.e. it is DELIBERATELY
    // skipped for the admin — so the admin, and only the admin, underflows here.
    'registrar.CancelAuction',
    // --- registrar, from the COLLECTION
    'registrar.OwnerSynced',
    // --- collection, from the ADMIN and from the REGISTRAR
    'collection.Mint', 'collection.UpdateExpiryReq', 'collection.ChangeAdmin',
    'collection.SetMinter', 'collection.SetResolver', 'collection.SetContent',
    'collection.SetRoyalty',
    // --- item, from the COLLECTION
    'item.InitOrReassign', 'item.UpdateExpiry',
    // --- resolver, from the ADMIN and from the REGISTRAR
    'resolver.SyncNameOwner', 'resolver.UpdateNameExpiry', 'resolver.DeleteName',
    'resolver.ChangeAdmin', 'resolver.SetRegistrar',
]);

interface Hit { key: string; cls: string; mut: MutKind; code: number; }

async function sweep(s: FStack, rng: Rng, p: Prop, opts: {
    stranger: Address; owner: Address; item: Address;
    /** only drive these sender classes */
    classes: Set<string>;
    reps: number;
}): Promise<{ hits: Hit[]; arith: string[]; outOfGas: number }> {
    const hits: Hit[] = [];
    const arith: string[] = [];
    let outOfGas = 0;
    const snap = s.bc.snapshot();
    const targets: [Which, Address][] = [
        ['registrar', s.registrar], ['collection', s.collection],
        ['item', opts.item], ['resolver', s.resolver],
    ];
    for (const [w, to] of targets) {
        const cat = errorCatalogue(w);
        const catalogued = new Set<number>([0, ...cat.keys()]);
        for (const a of incomingArms(w)) {
            for (const { cls, from } of senderClasses(s, w, { stranger: opts.stranger, owner: opts.owner })) {
                if (!opts.classes.has(cls)) continue;
                await s.bc.loadFrom(snap);
                for (let rep = 0; rep < opts.reps; rep++) {
                    for (const m of MUTATIONS) {
                        const base = buildBody(a, rng, { hostile: rep % 2 === 1,
                            addr: rng.chance(0.3) ? randomAddr(rng, rng.pick([0, -1])) : opts.owner });
                        const body = mutate(base.cell, m, rng);
                        const r = await drive(s, from, to, body, fuzzValue(rng, cls as any), rng.chance(0.5));
                        const o = outcome(r, to);
                        p.tick(o.code);
                        if (isOutOfGas(o.code)) { outOfGas++; continue; }
                        if (isArithFault(o.code)) {
                            arith.push(`${w}.${a.name}/${m} from=${cls} -> exit ${o.code} ${faultName(o.code!)}`);
                        } else if (isBareVmFault(o.code) && o.refusal === null) {
                            hits.push({ key: `${w}.${a.name}`, cls, mut: m, code: o.code! });
                        } else if (o.code !== undefined && o.refusal === null && !catalogued.has(o.code)) {
                            // not a VM fault and not in the contract's own table
                            hits.push({ key: `${w}.${a.name}`, cls, mut: m, code: o.code });
                        }
                    }
                }
            }
        }
    }
    return { hits, arith, outOfGas };
}

describe('P6 — every opcode, malformed every way, from every identity', () => {
    it('TIER A · a non-privileged sender never reaches a bare TVM fault, except the two known arms', async () => {
        banner('P6 Tier A — wallet-reachable shapes');
        const p = new Prop('P6A', 'stranger + holder wallet vs every arm, every mutation');
        const seenA = new Set<string>();
        const arithAll: string[] = [];
        let oog = 0;

        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X] as FeeSchedule[]) {
            const rng = new Rng(SEED).child(`P6A/${sched.name}`);
            const s = await fuzzStack({ sched, fund: '400' });
            const alice = await s.bc.treasury('alice', { balance: toNano('9000000') });
            const bob = await s.bc.treasury('bob', { balance: toNano('9000000') });
            const item = await register(s, alice, genName(31, 2), 2, 1);
            expect(item).not.toBeNull();
            const { hits, arith, outOfGas } = await sweep(s, rng, p, {
                stranger: bob.address, owner: alice.address, item: item!,
                classes: new Set(['stranger', 'wallet-owner']), reps: N(2),
            });
            for (const h of hits) seenA.add(h.key);
            arithAll.push(...arith);
            oog += outOfGas;
            for (const h of hits) if (!WALLET_REACHABLE_UNDERFLOW.has(h.key))
                p.fail(`TIER A ${sched.name}: ${h.key}/${h.mut} from ${h.cls} -> `
                     + `exit ${h.code} ${faultName(h.code)} — NOT in the committed inventory`);
        }

        // A fix is not a failure — it is news, and it must be visible.
        for (const k of WALLET_REACHABLE_UNDERFLOW) if (!seenA.has(k))
            console.log(`       FIXED?  ${k} no longer reproduces a bare fault at this seed — `
                      + `re-measure and remove it from WALLET_REACHABLE_UNDERFLOW.`);
        // COVERAGE, STATED OUT LOUD. An arm whose struct carries a field type the
        // body builder cannot express is not fuzzed, and a silent gap in a fuzz
        // campaign is worse than no campaign — so the parser records them and this
        // summary prints them. Empty on this build: 79 incoming arms across the
        // four contracts, all buildable.
        const inc = (['registrar', 'collection', 'item', 'resolver'] as Which[])
            .map(w => `${w}:${incomingArms(w).length}`).join(' ');
        p.report(`arms ${inc} x ${MUTATIONS.length} mutations `
            + `(${[...unbuildable].join('; ') || 'no unbuildable arms'}); wallet-reachable `
            + `underflowing arms observed: ${[...seenA].join(', ') || 'none'}; `
            + `arithmetic faults: ${arithAll.length}; out-of-gas: ${oog}`);
        for (const a of arithAll) console.log('   !!! ' + a);
        // the TSA gate's first assertion, unconditional
        expect(arithAll).toEqual([]);
        expect(p.violations).toEqual([]);
    }, 1_800_000);

    it('TIER B · admin- and sibling-reachable faults stay inside the committed inventory', async () => {
        banner('P6 Tier B — privileged shapes');
        const p = new Prop('P6B', 'admin + sibling contract vs every arm, every mutation');
        const seenB = new Set<string>();
        const arithAll: string[] = [];
        let oog = 0;

        const rng = new Rng(SEED).child('P6B');
        const s = await fuzzStack({ fund: '400' });
        const alice = await s.bc.treasury('alice', { balance: toNano('9000000') });
        const bob = await s.bc.treasury('bob', { balance: toNano('9000000') });
        const item = await register(s, alice, genName(41, 2), 2, 1);
        expect(item).not.toBeNull();
        const { hits, arith, outOfGas } = await sweep(s, rng, p, {
            stranger: bob.address, owner: alice.address, item: item!,
            classes: new Set(['admin', 'peer']), reps: N(1),
        });
        arithAll.push(...arith);
        oog += outOfGas;
        for (const h of hits) {
            seenB.add(h.key);
            if (!PRIVILEGED_UNDERFLOW.has(h.key) && !WALLET_REACHABLE_UNDERFLOW.has(h.key))
                p.fail(`TIER B: ${h.key}/${h.mut} from ${h.cls} -> exit ${h.code} `
                     + `${faultName(h.code)} — NOT in the committed inventory (a NEW parse path lost its guard)`);
        }
        const gone = [...PRIVILEGED_UNDERFLOW].filter(k => !seenB.has(k));
        p.report(`privileged underflowing arms observed: ${seenB.size} of `
            + `${PRIVILEGED_UNDERFLOW.size} committed; arithmetic faults: ${arithAll.length}; out-of-gas: ${oog}`);
        console.log('       observed:', [...seenB].sort().join(', ') || 'none');
        if (gone.length) console.log(`       not reproduced at this seed (fixed, or simply not sampled): ${gone.join(', ')}`);
        for (const a of arithAll) console.log('   !!! ' + a);
        expect(arithAll).toEqual([]);
        expect(p.violations).toEqual([]);
    }, 1_800_000);

    it('R26-FUZZ-1 · the minimal reproducer, and the arm below it that was fixed', async () => {
        banner('P6 R26-FUZZ-1 reproducer');
        const p = new Prop('P6R', 'collection.SyncOwner op-only, bounceable and not');
        const s = await fuzzStack({ fund: '200' });
        const bob = await s.bc.treasury('bob', { balance: toNano('9000') });
        const OP_SYNC_OWNER = incomingArms('collection').find(a => a.name === 'SyncOwner')!.opcode;
        const OP_ASK_ROYALTY = incomingArms('collection').find(a => a.name === 'AskRoyaltyParams')!.opcode;

        const rows: string[] = [];
        for (const [label, op] of [['SyncOwner (unguarded)', OP_SYNC_OWNER],
                                   ['AskRoyaltyParams (R23-4 guarded)', OP_ASK_ROYALTY]] as [string, number][]) {
            for (const bounce of [true, false]) {
                const body = beginCell().storeUint(op, 32).endCell();   // the opcode ALONE
                const before = await balanceOf(s.bc, s.collection);
                const r = await drive(s, bob.address, s.collection, body, GRAM('0.1'), bounce);
                const o = outcome(r, s.collection);
                const back = received(r, bob.address);
                const kept = (await balanceOf(s.bc, s.collection)) - before;
                p.tick(o.code);
                rows.push(`| ${label} | ${bounce ? 'yes' : 'no'} | ${o.exit} | ${o.refusal ?? '-'} `
                    + `| ${(Number(back) / 1e9).toFixed(9)} | ${(Number(kept) / 1e9).toFixed(9)} |`);
                if (op === OP_SYNC_OWNER) {
                    // the finding, asserted as it stands so a fix is visible as a
                    // CHANGE rather than as a silent pass
                    if (o.exit !== 9) console.log(`       FIXED?  SyncOwner op-only now exits ${o.exit} `
                        + `(refusal ${o.refusal}) — R26-FUZZ-1 appears closed; update the header.`);
                    if (!bounce && o.exit === 9 && back !== 0n)
                        p.fail('R26-FUZZ-1: exit 9 but the non-bounceable sender was refunded — re-measure');
                } else {
                    // the contrast must hold: the guarded arm refunds, both ways
                    if (o.refusal === null) p.fail('AskRoyaltyParams op-only did not produce a RejectedRefund — R23-4 regressed');
                    if (back <= GRAM('0.09')) p.fail(`AskRoyaltyParams op-only returned only ${back}`);
                }
            }
        }
        console.log(`  build: collection ${codeHash('collection')}`);
        console.log('| arm | bounceable | exit | RejectedRefund reason | returned (GRAM) | contract kept (GRAM) |');
        console.log('|---|---|---|---|---|---|');
        for (const r of rows) console.log(r);
        p.report('4 sends: two arms x bounceable/not, same file, same match, one guard apart');
        expect(p.violations).toEqual([]);
    }, 1_800_000);
});
