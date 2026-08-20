// tests/_chainfees.ts — THE CHAIN'S FEE SCHEDULE, IN ONE PLACE, WITH ITS PROVENANCE.
//
// =============================================================================
// R23. THE HARNESS HARD-CODED A FEE SCHEDULE THAT STOPPED BEING TRUE ON
// 2026-04-29, AND NOTHING NOTICED FOR FOUR MONTHS.
// =============================================================================
//
// Eleven files carried a byte-identical copy of the same `mainnetFees()` patch,
// each one announcing itself as "a verbatim copy of" the one before it, and all
// eleven wrote `gas_price = 26214400` (400 nanoton/gas) and
// `{lump 400000, bit 26214400, cell 2621440000}` into params 21 and 25 under the
// name "mainnet". Basechain gas and forward fees were cut EXACTLY 6x on
// 2026-04-29 — alongside the move to ~400 ms blocks — so from that date the
// thing those files installed was not mainnet. It was mainnet's PREVIOUS
// schedule. Every round from R16 to R22 measured "at mainnet fees" in a world
// six times more expensive than the real one.
//
// THE DIRECTION IS SAFE. A budget calibrated against fees that are 6x too high
// is over-funded, never under-funded: no assert can fail for want of gas and
// every "the registrar stays net positive" result is conservative. This is a
// pricing-and-provenance defect, not a safety defect, and the fix is treated as
// one — nothing below trims a margin because the real chain turned out cheaper.
//
// THE SECOND HALF OF THE FINDING IS THE USEFUL HALF.
//
//   The @ton/sandbox zerostate config IS the live mainnet schedule, byte for
//   byte. Params 21 and 25 out of a bare `Blockchain.create()` serialise to the
//   SAME base64 as the two BOCs fetched from mainnet in docs/config-baseline.txt.
//
// So the suite has been running both schedules all along and mislabelling both:
// every unpatched spec was already at real mainnet prices, and `mainnetFees()`
// was the pessimistic one. That is why nothing broke, and it is why the fix is a
// rename plus a source of truth rather than a re-measurement of the world. The
// function that installs the pre-cut schedule is called `legacyFees` here, so a
// reader can see which schedule a spec asked for; `liveFees` is its counterpart
// and asserts rather than assumes that the sandbox default is the live row.
//
// -----------------------------------------------------------------------------
// PROVENANCE — WHERE THESE NUMBERS CAME FROM AND HOW TO REFRESH THEM
// -----------------------------------------------------------------------------
// MAINNET_LIVE was fetched from mainnet on 2026-08-13 with
// `getConfigParam?config_id=21` / `=25`, decoded independently, and recorded in
// docs/config-baseline.txt as base64 BOCs. A BOC is deterministic for a given
// value, so the base64 line IS the assertion; the struct below is a decoded view
// of it and `assertLiveMatchesBaseline()` proves the two agree.
//
//   TO REFRESH:  node scripts/config-snapshot.mjs > docs/config-baseline.txt
//                npm test -- tests/R10WireFormat.spec.ts
//
// If the chain moved, R10-10 goes red naming the field that moved. THAT IS THE
// WHOLE POINT: a stale calibration is now a diff instead of an invisible
// assumption. When it goes red, the chain is the truth — update MAINNET_LIVE,
// then re-derive every constant that was sized against it (the census in
// docs/WAITING_PERIOD_PLAN.md §4.1 lists them) before deciding the suite is fine.
//
// MAINNET_LEGACY_6X is the schedule mainnet ran until 2026-04-29. It is kept —
// not deleted — because it is the honest pessimistic case: a config vote can put
// it back, the contracts are immutable, and a funding constant that only works at
// today's prices is a latent bug. Specs that fund something size it against THIS
// row on purpose.
//
// MASTERCHAIN_FWD (param 24) was NOT cut. Masterchain gas is still 10,000
// nanoton/gas and its forward prices are unchanged, which is why the sandbox
// default and mainnet agree there too.
import { Blockchain } from '@ton/sandbox';
import { beginCell, Cell, Dictionary, Slice } from '@ton/core';
import { readFileSync } from 'fs';

/** Gas and forward prices are stored as "value << 16". */
export const PRICE_SCALE = 65536n;

export interface GasPrices {
    /** gas units charged at the flat price before per-unit pricing starts. */
    flatGasLimit: bigint;
    /** nanoton for the first `flatGasLimit` units, total. */
    flatGasPrice: bigint;
    /** nanoton per gas unit, << 16. */
    gasPrice: bigint;
    /**
     * ConfigParam 21 `gas_limit` — the most gas ONE transaction may burn.
     *
     * R23b: this is here because `max_tx_gas_price` is not a number, it is
     * `gasCost(sched, gas_limit)`, and TEP-62 §1.3 is written in terms of it.
     * Two audit specs had it hard-coded as `400000000n` — a mirror of a mirror,
     * since it is a chain constant DERIVED from two other chain constants. It
     * was not part of the 2026-04-29 price cut (both rows are 1,000,000), but
     * TON has raised block/transaction limits before and this is the field that
     * would move; see `maxTxGasPrice()`.
     */
    gasLimit: bigint;
}
export interface FwdPrices {
    /** flat nanoton per message. */
    lump: bigint;
    /** nanoton per bit, << 16. */
    bit: bigint;
    /** nanoton per cell, << 16. */
    cell: bigint;
}
export interface FeeSchedule {
    /** short label used in test output — this is what a log line means by "at X". */
    name: string;
    gas: GasPrices;
    fwd: FwdPrices;
}

/** nanoton per gas unit, as a number, for log lines and ratios. */
export const nanotonPerGas = (s: FeeSchedule) => Number(s.gas.gasPrice) / Number(PRICE_SCALE);

// -----------------------------------------------------------------------------
// THE TWO BASECHAIN SCHEDULES
// -----------------------------------------------------------------------------

/**
 * TON mainnet basechain, LIVE. Params 21 and 25 fetched 2026-08-13; identical to
 * the @ton/sandbox zerostate, which is why an unpatched sandbox spec has always
 * been a live-mainnet measurement. 66.6667 nanoton/gas.
 */
export const MAINNET_LIVE: FeeSchedule = {
    name: 'mainnet live (param 21/25, 2026-08-13)',
    gas: { flatGasLimit: 100n, flatGasPrice: 6667n, gasPrice: 4369067n, gasLimit: 1000000n },
    fwd: { lump: 66667n, bit: 4369067n, cell: 436906667n },
};

/**
 * TON mainnet basechain BEFORE the 2026-04-29 cut — exactly 6x the live row, and
 * exactly what eleven copies of `mainnetFees()` installed while calling it
 * mainnet. 400 nanoton/gas.
 *
 * KEPT DELIBERATELY. Fees on TON are a config vote, the contracts here are
 * immutable, and this row was live four months ago — so it is the pessimistic
 * case every funding constant is sized against, and the schedule that answers
 * "does this still work if the cut is reverted?".
 */
export const MAINNET_LEGACY_6X: FeeSchedule = {
    name: 'mainnet legacy 6x (pre-2026-04-29)',
    // gas_limit was NOT part of the cut — only the three price fields were — so
    // the pessimistic row carries the same 1,000,000 and `max_tx_gas_price`
    // differs between the rows purely through the price. That is the whole
    // reason TEP-62 §1.3 got STRICTER when the chain got cheaper.
    gas: { flatGasLimit: 100n, flatGasPrice: 40000n, gasPrice: 26214400n, gasLimit: 1000000n },
    fwd: { lump: 400000n, bit: 26214400n, cell: 2621440000n },
};

/**
 * MyLocalTon as MEASURED (P0, 2026-07-30): gas 1,000 nanoton/unit, forward lump
 * 0.001 GRAM. bit/cell were not in the P0 record and are scaled by the same 2.5x
 * the two measured numbers show against the legacy row — INFERRED, and labelled
 * so. 15x the live chain and 2.5x even the legacy row, so a localnet rehearsal
 * that passes is a rehearsal with room to spare.
 */
export const MYLOCALTON_MEASURED: FeeSchedule = {
    name: 'MyLocalTon (P0 measured 2026-07-30, bit/cell inferred)',
    gas: { flatGasLimit: 100n, flatGasPrice: 40000n, gasPrice: 1000n * PRICE_SCALE, gasLimit: 1000000n },
    fwd: {
        lump: 1_000_000n,
        bit: MAINNET_LEGACY_6X.fwd.bit * 5n / 2n,
        cell: MAINNET_LEGACY_6X.fwd.cell * 5n / 2n,
    },
};

/**
 * Masterchain forward prices (param 24). NOT part of the 2026-04-29 cut, which
 * only touched basechain — so this is both the sandbox default and mainnet, and
 * `applyMasterchainFwd` is a no-op that exists to say so out loud.
 */
export const MASTERCHAIN_FWD: FwdPrices = { lump: 10000000n, bit: 655360000n, cell: 65536000000n };

/**
 * The pair every value flow should be exercised at. A result that holds at one
 * and not the other is a finding, not a number to tune to — see R23 in
 * docs/WAITING_PERIOD_PLAN.md.
 */
export const BOTH_SCHEDULES: readonly FeeSchedule[] = [MAINNET_LIVE, MAINNET_LEGACY_6X];

// -----------------------------------------------------------------------------
// READING THE CONFIG A CHAIN IS ACTUALLY RUNNING
// -----------------------------------------------------------------------------

export function configDict(bc: Blockchain) {
    const root = Cell.fromBoc(Buffer.from(bc.config.toBoc()))[0];
    return Dictionary.loadDirect(Dictionary.Keys.Int(32), Dictionary.Values.Cell(), root);
}

/** ConfigParam 21 (basechain) or 20 (masterchain), the fields this repo funds against. */
export function readGasPrices(bc: Blockchain, id: 20 | 21 = 21): GasPrices {
    return decodeGasPrices(configDict(bc).get(id)!);
}
/** ConfigParam 25 (basechain) or 24 (masterchain). */
export function readFwdPrices(bc: Blockchain, id: 24 | 25 = 25): FwdPrices {
    return decodeFwdPrices(configDict(bc).get(id)!);
}

function decodeGasPrices(c: Cell): GasPrices {
    const s = c.beginParse();
    const t1 = s.loadUint(8);
    if (t1 !== 0xd1) throw new Error(`unexpected gas-prices tag 0x${t1.toString(16)} (want 0xd1)`);
    const flatGasLimit = s.loadUintBig(64);
    const flatGasPrice = s.loadUintBig(64);
    const t2 = s.loadUint(8);
    if (t2 !== 0xde) throw new Error(`unexpected nested gas tag 0x${t2.toString(16)} (want 0xde)`);
    // gas_prices_ext#de gas_price gas_limit special_gas_limit gas_credit
    //                   block_gas_limit freeze_due_limit delete_due_limit
    const gasPrice = s.loadUintBig(64);
    const gasLimit = s.loadUintBig(64);
    return { flatGasLimit, flatGasPrice, gasPrice, gasLimit };
}
function decodeFwdPrices(c: Cell): FwdPrices {
    const s = c.beginParse();
    const t = s.loadUint(8);
    if (t !== 0xea) throw new Error(`unexpected msg-prices tag 0x${t.toString(16)} (want 0xea)`);
    return { lump: s.loadUintBig(64), bit: s.loadUintBig(64), cell: s.loadUintBig(64) };
}

// -----------------------------------------------------------------------------
// INSTALLING A SCHEDULE
// -----------------------------------------------------------------------------

/**
 * Rewrite params 21 and 25 in place. ONLY the price fields move: the limits
 * (`flat_gas_limit`, `gas_limit`, `gas_credit`, `block_gas_limit`,
 * `freeze_due_limit`, `delete_due_limit`) and param 25's
 * `ihr_price_factor`/`first_frac`/`next_frac` are carried through unchanged, so
 * this changes what things COST and never what is allowed — which is the same
 * contract the eleven copied `mainnetFees()` implementations had, byte for byte.
 */
export function applyFeeSchedule(bc: Blockchain, sched: FeeSchedule): void {
    const d = configDict(bc);

    const s21 = d.get(21)!.beginParse();
    if (s21.loadUint(8) !== 0xd1) throw new Error('unexpected param 21 shape');
    const flatLimit = s21.loadUintBig(64);
    s21.loadUintBig(64);                                    // flat_gas_price — replaced
    const t2 = s21.loadUint(8);
    s21.loadUintBig(64);                                    // gas_price — replaced
    const rest: bigint[] = [];
    while (s21.remainingBits >= 64) rest.push(s21.loadUintBig(64));
    const b21 = beginCell().storeUint(0xd1, 8)
        .storeUint(flatLimit, 64).storeUint(sched.gas.flatGasPrice, 64)
        .storeUint(t2, 8).storeUint(sched.gas.gasPrice, 64);
    for (const v of rest) b21.storeUint(v, 64);
    d.set(21, b21.endCell());

    const s25 = d.get(25)!.beginParse();
    if (s25.loadUint(8) !== 0xea) throw new Error('unexpected param 25 shape');
    s25.loadUintBig(64); s25.loadUintBig(64); s25.loadUintBig(64);
    const ihr = s25.loadUint(32), first = s25.loadUint(16), next = s25.loadUint(16);
    d.set(25, beginCell().storeUint(0xea, 8)
        .storeUint(sched.fwd.lump, 64).storeUint(sched.fwd.bit, 64).storeUint(sched.fwd.cell, 64)
        .storeUint(ihr, 32).storeUint(first, 16).storeUint(next, 16).endCell());

    bc.setConfig(beginCell().storeDictDirect(d).endCell());
}

/**
 * Install the PESSIMISTIC basechain row — mainnet before 2026-04-29, 6x the live
 * one. This is what every `mainnetFees(bc)` call in this repo used to do under a
 * name that stopped being true; the rename is the fix, because the choice of
 * schedule is now visible at the call site.
 *
 * USE THIS when the spec is asking "is this funded?", "does the sweeper still
 * profit?", "does the item still arrive above its rent floor?" — anything whose
 * answer must survive a config revert.
 */
export function legacyFees(bc: Blockchain): void {
    applyFeeSchedule(bc, MAINNET_LEGACY_6X);
}

/**
 * Install the LIVE basechain row — what mainnet charges today.
 *
 * On a fresh sandbox this is a no-op, and the assert below is the point: it
 * proves the zerostate the executor is running IS the live row rather than
 * assuming it, so a @ton/sandbox bump that changes the zerostate cannot silently
 * turn every unpatched spec into a measurement of something else.
 *
 * USE THIS when the spec is asking "what does this COST a user today?", or when
 * a suite has already applied `legacyFees` and needs to go back.
 */
export function liveFees(bc: Blockchain): void {
    applyFeeSchedule(bc, MAINNET_LIVE);
}

/** MyLocalTon's measured row, for the localnet dress rehearsal. */
export function localnetFees(bc: Blockchain): void {
    applyFeeSchedule(bc, MYLOCALTON_MEASURED);
}

/**
 * Real mainnet param 24. The sandbox already ships these values, so this is a
 * no-op — kept because a spec that reasons about a masterchain-destined message
 * should say out loud that it checked, rather than inheriting a default that
 * happens to be right. (`P1_costs` is the spec that does.)
 */
export function applyMasterchainFwd(bc: Blockchain): void {
    const d = configDict(bc);
    const s = d.get(24)!.beginParse();
    if (s.loadUint(8) !== 0xea) throw new Error('unexpected param 24 shape');
    s.loadUintBig(64); s.loadUintBig(64); s.loadUintBig(64);
    const ihr = s.loadUint(32), first = s.loadUint(16), next = s.loadUint(16);
    d.set(24, beginCell().storeUint(0xea, 8)
        .storeUint(MASTERCHAIN_FWD.lump, 64).storeUint(MASTERCHAIN_FWD.bit, 64)
        .storeUint(MASTERCHAIN_FWD.cell, 64)
        .storeUint(ihr, 32).storeUint(first, 16).storeUint(next, 16).endCell());
    bc.setConfig(beginCell().storeDictDirect(d).endCell());
}

// -----------------------------------------------------------------------------
// THE SELF-CHECKS. THESE ARE WHY THE CALIBRATION CANNOT GO STALE AGAIN.
// -----------------------------------------------------------------------------

export interface Mismatch { field: string; want: bigint; got: bigint }

function diffSchedule(want: FeeSchedule, gas: GasPrices, fwd: FwdPrices): Mismatch[] {
    const out: Mismatch[] = [];
    const cmp = (field: string, w: bigint, g: bigint) => { if (w !== g) out.push({ field, want: w, got: g }); };
    cmp('param21.flat_gas_limit', want.gas.flatGasLimit, gas.flatGasLimit);
    cmp('param21.flat_gas_price', want.gas.flatGasPrice, gas.flatGasPrice);
    cmp('param21.gas_price', want.gas.gasPrice, gas.gasPrice);
    // R23b: gas_limit is compared too, because max_tx_gas_price is derived from
    // it and TEP-62 §1.3 is derived from that. A limits change — the one thing
    // TON has publicly said is coming (WAITING_PERIOD_PLAN §2) — lands HERE.
    cmp('param21.gas_limit', want.gas.gasLimit, gas.gasLimit);
    cmp('param25.lump_price', want.fwd.lump, fwd.lump);
    cmp('param25.bit_price', want.fwd.bit, fwd.bit);
    cmp('param25.cell_price', want.fwd.cell, fwd.cell);
    return out;
}

/** Every field of `sched` that the chain `bc` is running disagrees with. */
export function scheduleMismatches(bc: Blockchain, sched: FeeSchedule): Mismatch[] {
    return diffSchedule(sched, readGasPrices(bc, 21), readFwdPrices(bc, 25));
}

/**
 * The `paramNN <base64>` lines out of docs/config-baseline.txt, decoded.
 *
 * The baseline file is the RECORD of what was fetched from mainnet and the
 * snapshot script's output format, so parsing it here makes the file the source
 * of truth and `MAINNET_LIVE` a decoded view of it. Refresh the file, forget to
 * update the struct, and R10-10 says so.
 */
export function liveScheduleFromBaseline(path = 'docs/config-baseline.txt'): FeeSchedule {
    const src = readFileSync(path, 'utf-8');
    const grab = (id: number): Cell => {
        const m = new RegExp(`^param\\s*${id}\\s+([A-Za-z0-9+/=]{16,})\\s*$`, 'm').exec(src);
        if (!m) {
            throw new Error(`${path} has no usable base64 for param ${id}. `
                + `Re-run \`node scripts/config-snapshot.mjs > ${path}\` from a network that can `
                + `reach toncenter — do NOT delete this check to make it pass.`);
        }
        return Cell.fromBase64(m[1]);
    };
    return { name: `${path} param 21/25`, gas: decodeGasPrices(grab(21)), fwd: decodeFwdPrices(grab(25)) };
}

/** MAINNET_LIVE vs the base64 recorded in docs/config-baseline.txt. */
export function baselineMismatches(path?: string): Mismatch[] {
    const b = liveScheduleFromBaseline(path);
    return diffSchedule(MAINNET_LIVE, b.gas, b.fwd);
}

/**
 * The 6x claim, checked rather than asserted in prose.
 *
 * The cut was exactly 6x up to the rounding TON applied to the stored integers
 * (400,000/6 = 66,666.67 was stored as 66,667), so the tolerance is one unit of
 * the stored value, not a percentage.
 */
export function legacyOverLive(): { field: string; ratio: number }[] {
    return [
        ['flat_gas_price', MAINNET_LEGACY_6X.gas.flatGasPrice, MAINNET_LIVE.gas.flatGasPrice],
        ['gas_price', MAINNET_LEGACY_6X.gas.gasPrice, MAINNET_LIVE.gas.gasPrice],
        ['lump_price', MAINNET_LEGACY_6X.fwd.lump, MAINNET_LIVE.fwd.lump],
        ['bit_price', MAINNET_LEGACY_6X.fwd.bit, MAINNET_LIVE.fwd.bit],
        ['cell_price', MAINNET_LEGACY_6X.fwd.cell, MAINNET_LIVE.fwd.cell],
    ].map(([field, legacy, live]) =>
        ({ field: field as string, ratio: Number(legacy as bigint) / Number(live as bigint) }));
}

// -----------------------------------------------------------------------------
// COSTING, so a spec can say what a measurement WOULD cost on the other row
// -----------------------------------------------------------------------------

/** What `gasUsed` units cost at `sched`, including the flat-rate first tranche. */
export function gasCost(sched: FeeSchedule, gasUsed: bigint): bigint {
    if (gasUsed <= sched.gas.flatGasLimit) return sched.gas.flatGasPrice;
    return sched.gas.flatGasPrice
        + (gasUsed - sched.gas.flatGasLimit) * sched.gas.gasPrice / PRICE_SCALE;
}

/** What forwarding a `cells`/`bits` message costs at `sched` (the full lump+size fee). */
export function fwdCost(sched: FeeSchedule, cells: bigint, bits: bigint): bigint {
    return sched.fwd.lump + (cells * sched.fwd.cell + bits * sched.fwd.bit) / PRICE_SCALE;
}

/**
 * TEP-62's `max_tx_gas_price`: what ONE transaction burning the whole
 * ConfigParam-21 `gas_limit` would cost.
 *
 * =============================================================================
 * R23b. THIS IS THE CONSTANT THAT GOT STRICTER WHEN THE CHAIN GOT CHEAPER.
 * =============================================================================
 *
 * TEP-62 §1.3 obliges an item to send at least
 * `in_msg_value - forward_amount - max_tx_gas_price` to `response_destination`.
 * That is a floor expressed as a SUBTRACTION of a chain constant, so when the
 * constant shrinks the floor RISES. Every other funding rule in this repo
 * relaxes when gas gets cheaper; this one tightens, which is exactly why the
 * 2026-04-29 cut broke it silently:
 *
 *   pessimistic row   0.400000000    <- what R20-2 sized NOTIFY_MAX 0.39 against
 *   live row          0.066666672    <- 6x stricter §1.3 floor, from that morning
 *
 * DERIVED, NEVER TYPED. `audit/round19/conformance/T1_tep62_item.spec.ts` and
 * `audit/round20/wallets/W3_relay_solvency.spec.ts` both carried it as a literal
 * `400000000n`, so both were asserting §1.3 against a floor 0.333 GRAM too
 * lenient while running on the sandbox's (live) row. R10-10a now bans the
 * literal for both rows.
 */
export function maxTxGasPrice(sched: FeeSchedule): bigint {
    return gasCost(sched, sched.gas.gasLimit);
}

/**
 * The inverse of `gasCost`: how many gas units `value` nanoton buys at `sched`.
 *
 * R23b. This exists because the repo kept writing the inverse by hand as
 * `Number(someBudget) / 400` — thirteen sites, all asserting or reporting "the
 * gas ceiling this funding constant buys", all with the pre-2026-04-29 price
 * spelled into the divisor. Two of them were live assertions
 * (`expect(gasUsed).toBeLessThan(Number(floor) / 400)`), so a fee change moved a
 * test's PASS/FAIL boundary with nothing to notice.
 *
 * Exact against `gasCost` on both shipped rows: the flat tranche is priced at
 * exactly `flatGasLimit x per-unit` on each, so `gasCost(s, gasBudget(s, v))`
 * round-trips.
 */
export function gasBudget(sched: FeeSchedule, value: bigint): bigint {
    if (value <= sched.gas.flatGasPrice) return sched.gas.flatGasLimit;
    return sched.gas.flatGasLimit
        + (value - sched.gas.flatGasPrice) * PRICE_SCALE / sched.gas.gasPrice;
}

/** GRAM, 9dp — the format every fee log line in this repo already uses. */
export const gm = (n: bigint) => (Number(n) / 1e9).toFixed(9);
