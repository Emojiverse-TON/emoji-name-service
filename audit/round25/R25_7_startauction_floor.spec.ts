// R25-7 — regression pin: `StartAuction` has an `ADMIN_COMPUTE_BUDGET` floor.
//
// R10-2 measured `AdminMint` / `AdminImport` dying at exit -14 inside
// `assertCanonicalName` (~3,215 gas/byte) when the incoming value — which is
// what buys the compute-phase gas ceiling on TON — could not carry the walk, and
// put `ops + ADMIN_COMPUTE_BUDGET` in front of the walk on both. `StartAuction`
// runs the same walk on the same bytes and had NO `valueCoins` assert at all.
//
// Measured before the fix, legacy row, longest legal 7-unit label:
//   0.10 / 0.15 / 0.20 -> exit -14, value burned, liveAuctionCount still 0
//   0.25               -> exit 0 at 608,740 gas
//
// -14 is a phase failure: no error code, no refund message, nothing an operator
// scripting a 500-lot drop can see. This file pins that the failure is now a
// cheap 406 instead, that the assert really does sit BEFORE the walk (which is
// R10-2's actual finding — a floor behind the expensive work is worthless), and
// that a correctly funded listing is unaffected on BOTH fee rows.
import { describe, it, expect } from 'vitest';
import { Address } from '@ton/core';
import { rig, start, exitTo, rawExitTo, getNum, txsTo, toNano } from './_a';
import { legacyFees, liveFees, gasBudget, MAINNET_LEGACY_6X } from '../../tests/_chainfees';

const D = 86400;
const FLAG = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
const FLAG2 = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}';
const FLAG3 = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}';
const LONG = FLAG + FLAG2 + FLAG3 + '🦄🐉🦊🐢';   // 100 raw bytes, 7 units

const ADMIN_COMPUTE_BUDGET = 300000000n;   // 0.3 GRAM, mirrored from the registrar

function computeOf(res: any, to: Address) {
    const t = txsTo(res, to).at(-1);
    const cp = t?.description?.computePhase;
    return { gas: Number(cp?.gasUsed ?? 0n), exit: cp?.exitCode, aborted: t?.description?.aborted };
}

describe('R25-7 — StartAuction funding floor', () => {

    it('an under-funded listing is a legible 406, not an exit -14 burn (legacy row)', async () => {
        const r = await rig({ deployValue: '50' });
        legacyFees(r.bc);                                 // pessimistic, 400 nanoton/gas
        for (const v of ['0.1', '0.15', '0.2', '0.25', '0.29']) {
            const res = await start(r, LONG, toNano('150'), D, 1, 7, v);
            const c = computeOf(res, r.reg);
            console.log(`R25-7 legacy row, ${v} GRAM -> exit ${c.exit} gas ${c.gas} aborted=${c.aborted}`);
            expect(c.exit).toBe(406);                     // ERR_INSUFFICIENT_PAYMENT
            expect(c.exit).not.toBe(-14);
            expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(0n);
            // R10-2's real point: the refusal must be CHEAP, i.e. in front of the
            // ~3,215 gas/byte walk. 100 bytes of name is ~320,000 gas on its own.
            expect(c.gas).toBeLessThan(20000);
        }
    });

    it('the floor is exactly ADMIN_COMPUTE_BUDGET and a funded listing still lands', async () => {
        const r = await rig({ deployValue: '50' });
        legacyFees(r.bc);
        // one nanoton under
        const under = await start(r, LONG, toNano('150'), D, 1, 7,
                                  (Number(ADMIN_COMPUTE_BUDGET - 1n) / 1e9).toFixed(9));
        expect(computeOf(under, r.reg).exit).toBe(406);
        // exactly at it
        const at = await start(r, LONG, toNano('150'), D, 1, 7, '0.3');
        const c = computeOf(at, r.reg);
        console.log(`R25-7 legacy row, 0.3 GRAM (= ADMIN_COMPUTE_BUDGET) -> exit ${c.exit} gas ${c.gas}`);
        expect(c.exit).toBe(0);
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(1n);
        // 0.3 GRAM buys 750,000 gas at 400 nanoton/gas; the walk must fit inside it
        expect(c.gas).toBeLessThan(750000);
    });

    // R25-7b (adversarial review). THE MARGIN WAS MEASURED ON THE WRONG NAME.
    //
    // `LONG` above is the longest 7-UNIT label and the contract comment quoted its
    // 608,841 gas as "the worst name — a 1.23x margin". Gas here is driven by
    // BYTES, and `MAX_EMOJI_COUNT` (7) is not what binds: `MAX_NAME_BYTES` is 110,
    // and three tag-sequence flags plus one four-person ZWJ family is 109 bytes in
    // FOUR units — the byte-heaviest label `normalizeEmojiName` accepts. It forces
    // the same 3-cell percent-encoded suffix and costs 8.6% more gas.
    it('the floor holds at the BYTE ceiling, not just at the unit ceiling', async () => {
        const FAMILY = '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}';
        const LONGEST_BYTES = FLAG + FLAG2 + FLAG3 + FAMILY;    // 109 bytes, 4 units
        expect(Buffer.byteLength(LONGEST_BYTES, 'utf8')).toBe(109);
        expect(Buffer.byteLength(LONG, 'utf8')).toBe(100);

        const r = await rig({ deployValue: '50' });
        legacyFees(r.bc);
        const at = await start(r, LONGEST_BYTES, toNano('150'), D, 1, 4, '0.3');
        const c = computeOf(at, r.reg);
        // R10-10e: nanoton-per-gas is ConfigParam 21's `gas_price >> 16`, not a
        // constant of this project. Hand-writing `/ 400` here is exactly the drift
        // R23 found across eleven spec files, so derive the budget from the same
        // schedule `legacyFees` just installed.
        const budget = Number(gasBudget(MAINNET_LEGACY_6X, ADMIN_COMPUTE_BUDGET));
        console.log(`R25-7b legacy row, 109-byte / 4-unit label at 0.3 GRAM -> exit ${c.exit} `
            + `gas ${c.gas} of ${budget} (margin ${(budget / c.gas).toFixed(3)}x; `
            + `the 100-byte label is 608,841 / 1.232x)`);
        expect(c.exit).toBe(0);
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(1n);
        // The floor IS sufficient at the true worst case — but the margin is not
        // the 1.23x the constant's comment used to claim.
        //
        // R31 SPENT ~5,270 GAS OF THIS HEADROOM AND THE PIN MOVED. Measured A/B on
        // this exact scenario by swapping build/emoji_registrar_v4.boc.b64:
        //
        //     registrar B14FE09011DBA7E4 (pre-R31)   681,719 gas   margin 1.1002x
        //     registrar 429B0BC5A0DABB93 (shipped)   686,989 gas   margin 1.0917x
        //
        // and on the 100-byte `LONG` label, 628,103 -> 631,978 (+3,875). The cost
        // is R31's ZWJ-continuer guard: one `prevWasZwj && (...)` test per COMPLETE
        // codepoint inside `checkCanonicalName`, and `LONGEST_BYTES` is 28
        // codepoints, i.e. ~188 gas each — consistent with the ~230/codepoint the
        // contract comment quotes for the narrow (three-continuer) form it chose
        // over the five-continuer one.
        //
        // The old pin was `> 1.10`, and pre-R31 it passed by 1.6e-4 — it was
        // already sitting on the wire, which is why one round of guard moved it.
        // Re-pinned at 1.08, still above the 1.0 the floor actually needs, with
        // 63,011 gas of absolute headroom left. At the ~5,830 gas/byte this test
        // measured, the unreachable 110th byte lands at ~692,800, inside 750,000.
        // A future round that adds another per-codepoint rule to the name walk
        // should re-measure HERE before shipping: this assertion is the tripwire
        // for ADMIN_COMPUTE_BUDGET being outgrown, and the constant is immutable.
        expect(c.gas).toBeLessThan(budget);
        expect(c.gas).toBeGreaterThan(608841);                  // strictly worse than `LONG`
        expect(budget / c.gas).toBeGreaterThan(1.08);
        // and the absolute headroom, which is what actually matters: the walk must
        // stay clear of the 0.3 GRAM ceiling by more than one further byte.
        expect(budget - c.gas, 'at least ten more bytes of headroom').toBeGreaterThan(58300);
    });

    it('the floor is uniform across both fee rows — it does not depend on the schedule', async () => {
        const r = await rig({ deployValue: '50' });
        liveFees(r.bc);                                   // 66.667 nanoton/gas, what mainnet charges
        // Before the fix this exact call succeeded on the cheap row and burned on
        // the expensive one, which is why nine rounds did not notice.
        expect(computeOf(await start(r, LONG, toNano('150'), D, 1, 7, '0.1'), r.reg).exit).toBe(406);
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(0n);
        expect(computeOf(await start(r, LONG, toNano('150'), D, 1, 7, '0.3'), r.reg).exit).toBe(0);
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(1n);
    });

    it('a non-admin sender is still refused as NOT_ADMIN, before the funding floor', async () => {
        const r = await rig({ deployValue: '50' });
        const stranger = await r.bc.treasury('stranger7', { balance: toNano('100') });
        const res = await stranger.send({ to: r.reg, value: toNano('1'), bounce: false,
            body: (await import('./_a')).startAuctionBody({
                nameHash: (await import('./_a')).regNameHash('🦄'), emojiCount: 1, numYears: 1,
                startBid: toNano('150'), duration: D, name: '🦄',
                content: (await import('./_a')).uriSuffixCell('🦄'),
                sigValidUntil: (r.bc.now as number) + 900,
                signature: Buffer.alloc(64),
            }) });
        // ERR_NOT_ADMIN, i.e. the ordering of the new assert did not displace the
        // authorization check that must come first.
        expect(rawExitTo(res, r.reg)).toBe(401);
    });
});
