// R25-E. The four concrete findings, each measured.
import { describe, it, expect } from 'vitest';
import { Blockchain } from '@ton/sandbox';
import { toNano, beginCell, Cell, Address } from '@ton/core';
import { rig, start, bid, settle, cancel, exitTo, rawExitTo, getNum, balanceOf,
         withdrawFeesBody, regNameHash, valueTo, txsTo, stateOf, uniqueCells,
         NOW0, placeBidBody, startAuctionBody, uriSuffixCell, signAttestationV2,
         ATT_PURPOSE } from './_a';
import { legacyFees, liveFees } from '../../tests/_chainfees';

const D = 86400;
const FLAG = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
const FLAG2 = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}';
const FLAG3 = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}';
const LONG = FLAG + FLAG2 + FLAG3 + '🦄🐉🦊🐢';   // 100 raw bytes, 7 units

function computeOf(res: any, to: Address) {
    const txs = txsTo(res, to);
    const t = txs[txs.length - 1];
    const cp = t?.description?.computePhase;
    return { gas: Number(cp?.gasUsed ?? 0n), exit: cp?.exitCode, success: cp?.success,
             aborted: t?.description?.aborted };
}

describe('R25-E — measured findings', () => {

    // ---------------------------------------------------------------- E1
    //
    // INVERTED, not quarantined (R25-7 fixed it; audit/quarantine.json is at its
    // 76-entry cap, and E3/E4 in this same file are still LIVE demonstrations of
    // R25-2, which was not fixed — so the file has to stay in the gate).
    //
    // The finding as measured before: at the legacy row a 0.10 / 0.15 / 0.20 /
    // 0.25 GRAM listing of the 100-byte label died at exit -14 inside
    // `assertCanonicalName`, with the value burned and `liveAuctionCount` still 0.
    it('E1. StartAuction HAS a compute-budget floor now: the -14 burn is a 406 refusal', async () => {
        const r = await rig({ deployValue: '50' });
        legacyFees(r.bc);                              // the pessimistic mainnet row (400 ng/gas)
        for (const v of ['0.1', '0.15', '0.2', '0.25', '0.29']) {
            const res = await start(r, LONG, toNano('150'), D, 1, 7, v);
            const c = computeOf(res, r.reg);
            const lots = await getNum(r.bc, r.reg, 'liveAuctionCount');
            console.log(`E1 legacy row, StartAuction funded at ${v} GRAM -> exit ${c.exit} gas ${c.gas} aborted=${c.aborted} lots=${lots}`);
            expect(c.exit).toBe(406);                  // was -14, value burned
            expect(c.gas).toBeLessThan(20000);         // and the refusal is IN FRONT of the walk
            expect(lots).toBe(0n);
        }
        const at = await start(r, LONG, toNano('150'), D, 1, 7, '0.3');
        expect(computeOf(at, r.reg).exit).toBe(0);
        // The floor is VALUE-based, so it binds identically on the live row even
        // though gas there is 6x cheaper — which is the point of sizing it against
        // the pessimistic schedule on an immutable contract.
        const r2 = await rig({ deployValue: '50' });
        liveFees(r2.bc);
        const cheap = await start(r2, LONG, toNano('150'), D, 1, 7, '0.1');
        console.log('E1 live row, StartAuction funded at 0.1 GRAM ->', computeOf(cheap, r2.reg));
        expect(computeOf(cheap, r2.reg).exit).toBe(406);
        expect(computeOf(await start(r2, LONG, toNano('150'), D, 1, 7, '0.3'), r2.reg).exit).toBe(0);
    });

    // ---------------------------------------------------------------- E2
    //
    // INVERTED (R25-1 fixed it). The finding as measured before: `stateBudget`
    // charged 2 cells for a lot that really costs 4 (1-emoji) to 6 (longest
    // name), so R24-5's guard erred LOW on the only one of its three counted
    // populations that carries refs.
    it('E2. CELLS_PER_LOT = 6, and the guard now over-estimates a real lot', async () => {
        const r = await rig({ deployValue: '50' });
        const count = async () => uniqueCells(await stateOf(r.bc, r.reg)).size;
        const budget = async () => (await r.bc.runGetMethod(r.reg, 'stateBudget', [])).stackReader.readBigNumber();

        const c0 = await count(); const b0 = await budget();
        await start(r, '🦄', toNano('150'));
        await start(r, '🐉', toNano('150'));
        const c1 = await count(); const b1 = await budget();
        console.log(`E2 two 1-emoji lots: real cells +${c1 - c0}, stateBudget +${b1 - b0}`);
        expect(b1 - b0).toBe(12n);                     // 2 x CELLS_PER_LOT

        await start(r, LONG, toNano('150'), D, 1, 7, '2');
        const c2 = await count(); const b2 = await budget();
        console.log(`E2 one LONGEST-name lot: real cells +${c2 - c1}, stateBudget +${b2 - b1}`);
        expect(b2 - b1).toBe(6n);                      // what the guard charges
        // ...and it is now >= what the lot actually costs, which is the doctrine
        // `estimatedStateCells` states and R25-1 restored.
        expect(c2 - c1).toBeLessThanOrEqual(6);
        console.log(`E2 over-estimate margin on the longest-name lot = ${6 - (c2 - c1)} cells`);
    });

    // ---------------------------------------------------------------- E3
    it('E3. a runbook-compliant withdrawal + a drop turns the R14-2 sweep bounty OFF', async () => {
        const r = await rig({ deployValue: '3' });
        const user = await r.bc.treasury('user', { balance: toNano('1000') });
        const commitment = 0xfeedfacecafebeefn;
        await user.send({ to: r.reg, value: toNano('0.05'),
            body: beginCell().storeUint(0x10, 32).storeUint(0, 64).storeUint(commitment, 256).endCell() });

        // MIGRATION_RUNBOOK step 4, verbatim: "withdraw only freeBalance()"
        const free0 = await getNum(r.bc, r.reg, 'freeBalance');
        await r.admin.send({ to: r.reg, value: toNano('0.05'), body: withdrawFeesBody(free0, r.admin.address) });
        console.log('E3 freeBalance after the runbook withdrawal =', (await getNum(r.bc, r.reg, 'freeBalance')).toString());

        // ... then the singles drop, which is the launch event itself
        for (const n of ['🐉','🦊','🐢','🦋','🐝']) {
            expect(exitTo(await start(r, n, toNano('150'), D, 1, 1, '0.35'), r.reg)).toBe(0);
        }
        const free1 = await getNum(r.bc, r.reg, 'freeBalance');
        console.log('E3 freeBalance after 5 lots =', free1.toString(), '(SWEEP_BOUNTY = 20000000)');
        expect(free1 < 20000000n).toBe(true);

        // the anti-bloat market is now loss-making
        r.bc.now = NOW0 + 10 * D;
        const res = await user.send({ to: r.reg, value: toNano('0.03'),
            body: beginCell().storeUint(0x27, 32).storeUint(0, 64).storeUint(commitment, 256).endCell() });
        expect(exitTo(res, r.reg)).toBe(0);
        const back = valueTo(res, user.address);
        console.log('E3 sweeper staked 0.03 GRAM, received', back.toString(), '- bounty paid =', back > toNano('0.03') ? 'yes' : 'NO');
        expect(back).toBeLessThan(toNano('0.03'));

        // control: cancel the lots and the bounty comes back
        for (const n of ['🐉','🦊','🐢','🦋','🐝']) await cancel(r, r.admin, n, '0.1');
        console.log('E3 freeBalance after cancelling the lots =', (await getNum(r.bc, r.reg, 'freeBalance')).toString());
        expect(await getNum(r.bc, r.reg, 'freeBalance') >= 20000000n).toBe(true);
    });

    // ---------------------------------------------------------------- E4
    it('E4. escrowedTotal is uint64, so a bid above 2^64-1 throws AFTER the value is accepted', async () => {
        const r = await rig({ deployValue: '5' });
        const huge = (1n << 64n) + toNano('1');            // > uint64 max nanoton
        const whale = await r.bc.treasury('whale', { balance: huge * 4n });
        // list at a floor the whale can clear
        expect(exitTo(await start(r, '🦄', huge), r.reg)).toBe(0);
        const before = await balanceOf(r.bc, r.reg);
        // NON-bounceable, exactly the R24-6 blocker's wallet model
        const res = await whale.send({ to: r.reg, value: huge, body: placeBidBody(regNameHash('🦄')), bounce: false });
        const c = computeOf(res, r.reg);
        const back = valueTo(res, whale.address);
        const after = await balanceOf(r.bc, r.reg);
        console.log(`E4 bid ${huge} -> exit ${c.exit} aborted=${c.aborted} returned=${back} registrar kept ${after - before}`);
        expect(c.exit).not.toBe(0);
        expect(back).toBe(0n);          // the whole bid is confiscated
    });
});
