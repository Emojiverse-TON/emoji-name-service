// R23/C1 — THE FUNDING CENSUS. Every constant against its own measured cost.
//
// Read audit/round23/calibration/_c23.ts first: it explains why the asserts are
// against the PESSIMISTIC row for everything the system pays for, and against
// the LIVE row for TEP-62 §1.3, which is the one rule that tightens when the
// chain gets cheaper.
//
// WHAT THIS FILE IS FOR. Not "do the flows work" — forty other files cover that.
// This one answers the question no test asked for nine rounds: IS EACH FUNDING
// CONSTANT STILL ABOVE THE THING IT FUNDS? It prints the multiple every run, so
// a constant drifting toward its cost is visible long before it crosses.
import { describe, it, expect, beforeAll } from 'vitest';
import { toNano } from '@ton/core';
import {
    ROWS, WORST, MAINNET_LIVE, MAINNET_LEGACY_6X, world, buy, g, pad, headroom,
    balanceOf, exitOf, gasAt, sentWithOp, transferBody, nextName, WALLETS,
    OP_SYNC_OWNER, OP_EXCESSES, maxTxGasPrice, gasCost, gasBudget, nanotonPerGas, nameWithEmoji,
    tolkConst, REGISTRAR, ITEM, C23,
} from './_c23';

const ITEM_FULL_RENT = tolkConst(ITEM, 'ITEM_FULL_RENT');
const NOTIFY_VALUE = tolkConst(ITEM, 'NOTIFY_VALUE');
const NOTIFY_MAX = tolkConst(ITEM, 'NOTIFY_MAX');
const MIN_TRANSFER_GAS = tolkConst(ITEM, 'MIN_TRANSFER_GAS');
const ITEM_MIN_STORAGE = tolkConst(ITEM, 'ITEM_MIN_STORAGE');
const MINT_HOP_GAS = tolkConst(REGISTRAR, 'MINT_HOP_GAS');
const MINT_VALUE_FUNDED = tolkConst(REGISTRAR, 'MINT_VALUE_FUNDED');
const COMMIT_MIN_VALUE = tolkConst(REGISTRAR, 'COMMIT_MIN_VALUE');
const SWEEP_BOUNTY = tolkConst(REGISTRAR, 'SWEEP_BOUNTY');
const AUCTION_SETTLE_VALUE = tolkConst(REGISTRAR, 'AUCTION_SETTLE_VALUE');
const REGISTER_COMPUTE_PER_BYTE = tolkConst(REGISTRAR, 'REGISTER_COMPUTE_PER_BYTE');

const TRANSFER_FLOOR = NOTIFY_VALUE + MIN_TRANSFER_GAS;

describe('R23/C1 — the chain the constants were sized against', () => {
    it('C1-0 both rows, and the quantity that moves in the wrong direction', () => {
        console.log('');
        for (const s of ROWS) {
            console.log(`  ${pad(s.name, 40)} ${nanotonPerGas(s).toFixed(4)} nanoton/gas`
                + `   max_tx_gas_price ${g(maxTxGasPrice(s))}`);
        }
        // The 6x cut made TEP-62 §1.3 SIX TIMES STRICTER, because §1.3 subtracts
        // max_tx_gas_price from what the item owes response_destination. Every
        // other rule here relaxed. This asymmetry is the reason the folder
        // measures both rows instead of only the expensive one.
        expect(maxTxGasPrice(MAINNET_LIVE)).toBeLessThan(maxTxGasPrice(MAINNET_LEGACY_6X));
        console.log(`\n  TEP-62 §1.3 allowance shrank ${(Number(maxTxGasPrice(MAINNET_LEGACY_6X))
            / Number(maxTxGasPrice(MAINNET_LIVE))).toFixed(2)}x on 2026-04-29 — the floor it `
            + `defines ROSE by that much.`);
    });
});

// ---------------------------------------------------------------------------
// THE MINT HOP. The tightest constraint in the system, and it is tight on the
// PESSIMISTIC row — which is why MINT_HOP_GAS is not a candidate for trimming.
// ---------------------------------------------------------------------------
describe('R23/C1 — MINT_VALUE_FUNDED arrives at the item above its rent floor', () => {
    for (const row of ROWS) {
        it(`C1-1 [${row.name}] the item ends the mint holding >= ITEM_FULL_RENT`, async () => {
            const c = await world(row, 0);
            const alice = await c.bc.treasury('c1alice');
            const b = await buy(c, nextName(), alice);
            const arrived = await balanceOf(c.bc, b.item);
            const lost = MINT_VALUE_FUNDED - arrived;
            console.log(`\n  MINT_VALUE_FUNDED sent ${g(MINT_VALUE_FUNDED)}`
                + `  -> item holds ${g(arrived)}  (hop cost ${g(lost)})`);
            console.log(`  ITEM_FULL_RENT floor    ${g(ITEM_FULL_RENT)}`
                + `  -> slack ${g(arrived - ITEM_FULL_RENT)}`);
            headroom({
                what: 'MINT_HOP_GAS', constant: MINT_HOP_GAS, measured: lost, row: row.name,
                note: 'the hop must cost less than this or the item lands under its rent floor',
            });
            // THE ASSERT THAT MATTERS. An item that arrives below ITEM_FULL_RENT
            // has not prepaid its ten years of record rent, which is the whole
            // promise R22-1 sized that constant to keep.
            expect(arrived, `the minted item arrived holding ${g(arrived)}, under the `
                + `${g(ITEM_FULL_RENT)} rent floor it is supposed to prepay`)
                .toBeGreaterThanOrEqual(ITEM_FULL_RENT);
            expect(lost, 'the mint hop cost more than MINT_HOP_GAS budgets')
                .toBeLessThan(MINT_HOP_GAS);
        }, 600000);
    }
});

// ---------------------------------------------------------------------------
// THE TRANSFER FLOOR AND THE WALLET MATRIX
// ---------------------------------------------------------------------------
describe('R23/C1 — the wallet acceptance matrix, re-measured on both rows', () => {
    for (const row of ROWS) {
        for (const nRes of [0, 3]) {
            it(`C1-2 [${row.name}] resolverCount=${nRes}: every wallet value clears`, async () => {
                const c = await world(row, nRes);
                const alice = await c.bc.treasury('c1w' + nRes);
                const cases: [string, bigint][] = [
                    ['below floor (0.039)', toNano('0.039')],
                    ['the floor itself', TRANSFER_FLOOR],
                    ['Tonkeeper 0.05', WALLETS.tonkeeper],
                    ['MyTonWallet 0.1', WALLETS.myTonWallet],
                    // R29: the real v3r3 buy leg is 0.098933. This row used to
                    // read "1.0", transcribed from the deprecated v3 — so the
                    // census was only ever checking a value 10x above anything a
                    // marketplace actually sends. Both are kept.
                    ['GetGems v3r3 buy 0.0989', WALLETS.getGemsSaleLeg],
                    ['GetGems v3 deprecated 1.0', WALLETS.getGemsSaleLegLegacyV3],
                ];
                console.log(`\n  ${pad('value', 22)}${pad('exit', 6)}${pad('relay', 14)}`
                    + `${pad('excesses', 14)}${pad('moved', 7)}${pad('bound', 7)}registrar`);
                let worstSlack: bigint | null = null;
                for (const [label, value] of cases) {
                    const bought = await buy(c, nextName(), alice);
                    const bob = await c.bc.treasury('c1to' + label + nRes + row.name.slice(9, 12));
                    const before = await balanceOf(c.bc, c.s.registrar);
                    const r = await alice.send({
                        to: bought.item, value,
                        body: transferBody(bob.address, alice.address, 0n),
                    });
                    const after = await balanceOf(c.bc, c.s.registrar);
                    const relay = sentWithOp(r, bought.item, OP_SYNC_OWNER);
                    const excesses = sentWithOp(r, bought.item, OP_EXCESSES);
                    const exit = exitOf(r, bought.item);
                    const owner = (await c.bc.runGetMethod(c.s.registrar, 'ownerOf',
                        [{ type: 'int', value: bought.hash }])).stackReader.readAddressOpt();
                    const moved = !!owner?.equals(bob.address);
                    let bound = 0;
                    for (const ra of c.resolvers) {
                        const o = (await c.bc.runGetMethod(ra, 'name_owner',
                            [{ type: 'int', value: bought.hash }])).stackReader.readAddressOpt();
                        if (o?.equals(bob.address)) bound++;
                    }
                    console.log(`  ${pad(label, 22)}${pad(exit, 6)}${pad(g(relay), 14)}`
                        + `${pad(g(excesses), 14)}${pad(moved ? 'Y' : 'N', 7)}`
                        + `${pad(`${bound}/${nRes}`, 7)}${after - before >= 0n ? '+' : ''}${g(after - before)}`);

                    if (value < TRANSFER_FLOOR) {
                        // R20/W3-4's over-fix control: 412 still guards the floor.
                        expect(exit, 'a transfer under the floor must still be refused').toBe(412);
                        expect(moved).toBe(false);
                        continue;
                    }
                    expect(exit, `${label} did not complete`).toBe(0);
                    expect(moved, `${label}: the registry did not follow the transfer`).toBe(true);
                    expect(bound, `${label}: only ${bound}/${nRes} resolvers rebound`).toBe(nRes);

                    // TEP-62 §1.3, at the LIVE allowance on BOTH rows. Live is the
                    // strict one (it subtracts 6x less), so asserting it here means
                    // the item conforms whichever row the chain is on.
                    const floor = value - maxTxGasPrice(MAINNET_LIVE);
                    const slack = excesses - floor;
                    if (worstSlack === null || slack < worstSlack) worstSlack = slack;
                }
                console.log(`  TEP-62 §1.3 worst slack against the LIVE allowance `
                    + `(${g(maxTxGasPrice(MAINNET_LIVE))}): ${worstSlack! >= 0n ? '+' : ''}${g(worstSlack!)}`);
                expect(worstSlack!, 'TEP-62 §1.3 under-pays response_destination at the live allowance')
                    .toBeGreaterThanOrEqual(0n);
            }, 900000);
        }
    }
});

// ---------------------------------------------------------------------------
// THE RELAY CEILING. NOTIFY_MAX is the constant R23 moved; this is its proof.
// ---------------------------------------------------------------------------
describe('R23/C1 — NOTIFY_MAX is derived from max_tx_gas_price, and both rows agree', () => {
    it('C1-3 the relay ceiling leaves §1.3 allowance on the live row, and is funded on both', () => {
        console.log('');
        // §1.3 binds again when max_tx_gas_price falls below what the relay plus
        // the item's own overhead consume. Stating the margin in the unit that
        // moves it is the point: this is the number to re-derive if TON cuts gas
        // a second time.
        const live = maxTxGasPrice(MAINNET_LIVE);
        console.log(`  NOTIFY_MAX                     ${g(NOTIFY_MAX)}`);
        console.log(`  max_tx_gas_price (live)        ${g(live)}`);
        console.log(`  allowance left for item gas    ${g(live - NOTIFY_MAX)}`);
        expect(NOTIFY_MAX, 'NOTIFY_MAX must stay under the LIVE max_tx_gas_price or a capped '
            + 'relay eats the whole TEP-62 §1.3 allowance again (that was R20-2, and R23 found '
            + 'it had come back when the chain got cheaper)').toBeLessThan(live);
        const furtherCut = Number(live) / Number(NOTIFY_MAX);
        console.log(`  §1.3 binds again after a further ${furtherCut.toFixed(2)}x cut to basechain gas`);
        // A revert to the pessimistic row moves max_tx_gas_price the other way,
        // so it is a non-event — recorded so nobody re-derives it in a panic.
        console.log(`  a revert to the pessimistic row takes the allowance to `
            + `${g(maxTxGasPrice(MAINNET_LEGACY_6X))} (${(Number(maxTxGasPrice(MAINNET_LEGACY_6X))
            / Number(NOTIFY_MAX)).toFixed(1)}x NOTIFY_MAX) — benign`);
    });
});

// ---------------------------------------------------------------------------
// R13-1: THE REGISTRAR MUST NOT END A SALE POORER THAN IT STARTED
// ---------------------------------------------------------------------------
describe('R23/C1 — R13-1 holds at the tier floor with both revenue shares capped', () => {
    for (const row of ROWS) {
        it(`C1-4 [${row.name}] 4 partners at 30% + KOL: registrar stays net positive`, async () => {
            const tmp = await world(row, 0);
            const partners = [];
            for (let i = 0; i < 4; i++) {
                partners.push({ addr: (await tmp.bc.treasury('c1p' + i)).address, bps: 750 });
            }
            const c = await world(row, 0, { partners, referralBps: 500 });
            const alice = await c.bc.treasury('c1r13');
            // Tier 7 at one year — the bottom of the price surface, where the two
            // revenue shares eat the most of the fee. The NAME must really be 7
            // emoji: V7-28 bounds the attested tier against the bytes, and a
            // mismatched attestation is refused with a full refund on exit 0,
            // which reads as a pass if you only check the exit code.
            const b = await buy(c, nameWithEmoji(7), alice, 7, 1);
            const owner = (await c.bc.runGetMethod(c.s.registrar, 'ownerOf',
                [{ type: 'int', value: b.hash }])).stackReader.readAddressOpt();
            console.log(`\n  price ${g(b.price)}  ops ${g(b.ops)}  charged ${g(b.price + b.ops)}`);
            console.log(`  registrar balance delta ${b.registrarDelta >= 0n ? '+' : ''}${g(b.registrarDelta)}`);
            expect(exitOf(b.result, c.s.registrar), 'the registration did not complete').toBe(0);
            expect(owner?.equals(alice.address),
                'the name was not actually issued — a refused Reveal refunds on exit 0, so this '
                + 'check is what separates "registered" from "refunded"').toBe(true);
            // R13-1 AS THE AUDIT STATED IT: with the tier at its floor, four
            // partners at the combined 30% cap and a KOL referrer at the 33% cap,
            // 63% of the fee is promised out before any gas is paid — and the
            // question is whether the registrar still ends the transaction richer
            // than it started. It is a balance-delta property, not a fee-share
            // one, because the shares are paid out of the fee and the gas is paid
            // out of the ops budget.
            expect(b.registrarDelta, 'R13-1 REGRESSION: the registrar ended a completed sale '
                + 'POORER than it started — the ops budget did not cover the registration and '
                + 'the difference came out of its own float')
                .toBeGreaterThan(0n);
            console.log(`  R13-1 holds: the registrar is +${g(b.registrarDelta)} on a sale that `
                + `promised out 63% of a ${g(b.price)} fee`);
        }, 900000);
    }
});

// ---------------------------------------------------------------------------
// THE HEADROOM CENSUS
// ---------------------------------------------------------------------------
describe('R23/C1 — headroom census: every funding constant over its measured cost', () => {
    let c: C23;
    beforeAll(async () => { c = await world(WORST, 0); }, 900000);

    it('C1-5 the per-op gas budgets, priced on the pessimistic row', async () => {
        console.log(`\n  Measured at ${WORST.name} — the row a config revert would restore.`);
        console.log('');
        const alice = await c.bc.treasury('c1cen');

        // Commit
        const before = await balanceOf(c.bc, c.s.registrar);
        const b = await buy(c, nextName(), alice);
        const revealGas = gasAt(b.result, c.s.registrar);
        const revealCost = gasCost(WORST, revealGas);

        console.log(`  Reveal compute: ${revealGas} gas = ${g(revealCost)} at ${nanotonPerGas(WORST)} nanoton/gas`);
        console.log(`  ops budget charged: ${g(b.ops)}, of which ${g(MINT_VALUE_FUNDED)} is `
            + `forwarded to the item as prepaid rent + hop\n`);

        // The gas-bearing part of the budget is what is left after the mint value
        // is forwarded on. THAT is the number to compare compute against.
        const gasBudgetPart = b.ops - MINT_VALUE_FUNDED;
        const m = headroom({
            what: 'ops budget minus mint', constant: gasBudgetPart, measured: revealCost,
            row: WORST.name,
            note: 'flat 0.03 + per-byte + partner fwd, against the Reveal it has to pay for',
        });
        expect(m, 'the registration ops budget no longer covers the Reveal it funds on the '
            + 'pessimistic row — this is R13-1 returning').toBeGreaterThan(1);

        console.log('');
        console.log(`  ${pad('what a constant BUYS', 30)} gas at ${nanotonPerGas(WORST)} nanoton/gas`);
        for (const [what, v] of [
            ['COMMIT_MIN_VALUE', COMMIT_MIN_VALUE],
            ['AUCTION_SETTLE_VALUE', AUCTION_SETTLE_VALUE],
            ['SWEEP_BOUNTY', SWEEP_BOUNTY],
            ['MIN_TRANSFER_GAS', MIN_TRANSFER_GAS],
            ['NOTIFY_VALUE', NOTIFY_VALUE],
        ] as [string, bigint][]) {
            console.log(`  ${pad(what, 30)} ${pad(gasBudget(WORST, v), 10)} gas  (${g(v)})`);
        }
        console.log(`\n  and on the live row every one of those buys `
            + `${(nanotonPerGas(WORST) / nanotonPerGas(MAINNET_LIVE)).toFixed(0)}x more.`);
    }, 900000);

    it('C1-6 REGISTER_COMPUTE_PER_BYTE against the marginal cost of a name byte', async () => {
        // Derived from the chain, not mirrored: registerOpsBudget(n) is
        // flat + n*perByte, so differencing two calls cancels the flat part.
        const at = async (n: number) => (await c.bc.runGetMethod(c.s.registrar,
            'registerOpsBudget', [{ type: 'int', value: BigInt(n) } as any])).stackReader.readBigNumber();
        const [flat, hundred] = [await at(0), await at(100)];
        const perByte = (hundred - flat) / 100n;
        console.log(`\n  registerOpsBudget(0)   = ${g(flat)}   <- opsBudgetRegister, the buyer-visible base`);
        console.log(`  registerOpsBudget(100) = ${g(hundred)}`);
        console.log(`  per byte               = ${g(perByte)}`);
        expect(perByte, 'the chain and contracts/emoji_registrar_v4.tolk disagree about '
            + 'REGISTER_COMPUTE_PER_BYTE').toBe(REGISTER_COMPUTE_PER_BYTE);
        // R23 raised this 0.002 -> 0.003 because the marginal had grown to
        // 0.002377 on the pessimistic row — 0.84x, under water. Recorded here so
        // the next round sees the ratio rather than re-deriving the story.
        console.log(`  R23 measured the marginal at 0.002376586 (pessimistic) / 0.000396098 (live)`);
        console.log(`  -> ${(Number(perByte) / 2376586).toFixed(3)}x pessimistic, `
            + `${(Number(perByte) / 396098).toFixed(3)}x live`);
        expect(Number(perByte) / 2376586).toBeGreaterThan(1);
    }, 600000);
});
