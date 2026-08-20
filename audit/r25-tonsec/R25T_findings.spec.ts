// ===========================================================================
// R25-TONSEC · B. THE FINDINGS, EACH MEASURED
// ===========================================================================
// One test per reported finding, plus the two DOWNGRADES -- the cases where a
// reproducible sandbox behaviour is shown NOT to be reachable on a real chain
// (references/validation.md step 2), which is the whole reason that step exists.
//
//   run:  npx vitest run --config audit/r25-tonsec/vitest.config.ts
import { describe, it, expect } from 'vitest';
import { rig, start, startBody, bid, cancel, settle, getNum, valueTo, exitTo, stateOf,
         uniqueCells, maxBits, regNameHash, toNano, uriSuffixCell, nameCell, sigFor,
         ATT_PURPOSE, Address } from '../round25/_a';
import { renewV2Body, makePermanentBody, adminMintBody } from '../../wrappers/EmojiRegistrarV4';

const LOT = '🚀';
const D = 86400;
const YEAR = 31536000;
const GRACE = 7776000;
// The longest name the contract accepts: MAX_NAME_BYTES = 110 (R24-3).
const LONG = '🇬🇧🇺🇸🇯🇵🦄🐉🦊🐢';

const adminMint = (r: any, name: string, count: number, years: number, owner: Address) =>
    r.admin.send({
        to: r.reg, value: toNano('2'),
        body: adminMintBody({
            nameHash: regNameHash(name), emojiCount: count, numYears: years, owner,
            name, content: uriSuffixCell(name),
            sigValidUntil: (r.bc.now as number) + 900,
            signature: sigFor(r, name, count, r.admin.address, ATT_PURPOSE.adminMint),
        }),
    });

describe('R25-TONSEC B — findings', () => {

    // ------------------------------------------------------------------ L1
    // contracts/emoji_registrar_v4.tolk:5057-5085 (StartAuction) vs :5600-5610
    // (AdminMint) and :5658-5662 (AdminImport).
    it('L1. R25-7 FIXED: StartAuction now has the same funding floor as its siblings', async () => {
        const r = await rig({ deployValue: '5' });
        const starve = toNano('0.05');

        // AdminMint quotes opsBudgetRegister + ADMIN_COMPUTE_BUDGET and refuses
        // BEFORE the assertCanonicalName walk -- that is R10-2, in the code.
        const mint = await r.admin.send({
            to: r.reg, value: starve,
            body: adminMintBody({
                nameHash: regNameHash('🦄'), emojiCount: 1, numYears: 1, owner: r.admin.address,
                name: '🦄', content: uriSuffixCell('🦄'),
                sigValidUntil: (r.bc.now as number) + 900,
                signature: sigFor(r, '🦄', 1, r.admin.address, ATT_PURPOSE.adminMint),
            }),
        });
        expect(exitTo(mint, r.reg)).toBe(406);                      // ERR_INSUFFICIENT_PAYMENT
        expect(await getNum(r.bc, r.reg, 'totalNames')).toBe(0n);

        // R25-7 FIXED. StartAuction runs the SAME ed25519 verify and the SAME name
        // walk, and now asserts ADMIN_COMPUTE_BUDGET before either — the identical
        // placement R10-2 argued for on AdminMint. The asymmetry that WAS the
        // finding is gone: both doors now refuse the same starvation value with the
        // same code, cheaply, before the walk.
        const listed = await r.admin.send({
            to: r.reg, value: starve, body: startBody(r, LOT, toNano('300'), D) });
        expect(exitTo(listed, r.reg)).toBe(406);                    // was 0
        expect(await getNum(r.bc, r.reg, 'liveAuctionCount')).toBe(0n);
        // and it is a CHEAP refusal, which is R10-2's actual point: the whole value
        // of asserting before the walk is that the refusal does not cost the walk.
        const tx = listed.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === r.reg.toString()
            && t.description?.computePhase?.type === 'vm');
        const gasUsed = Number((tx as any).description.computePhase.gasUsed);
        expect(gasUsed).toBeLessThan(20_000);
        console.log(`L1 both admin issuance doors now refuse 0.05 GRAM with 406; `
            + `StartAuction burns ${gasUsed} gas doing it (the walk is ~661,291)`);
    });

    // ------------------------------------------------------------------ L2
    // contracts/emoji_registrar_v4.tolk:338 CELLS_PER_LOT = 2.
    it('L2. R25-1 FIXED: CELLS_PER_LOT now bounds a lot from above, not below', async () => {
        const r = await rig({ deployValue: '10' });
        const cellsNow = async () => uniqueCells(await stateOf(r.bc, r.reg)).size;
        const chargedNow = async () => (await r.bc.runGetMethod(r.reg, 'stateBudget'))
            .stackReader.readBigNumber();

        const c0 = await cellsNow(), b0 = await chargedNow();
        await start(r, LOT, toNano('300'), D);                     // 4-byte name
        const c1 = await cellsNow(), b1 = await chargedNow();
        await start(r, LONG, toNano('300'), D, 1, 7);              // longest name
        const c2 = await cellsNow(), b2 = await chargedNow();

        // R25-1 FIXED: 2 -> 6. `Auction.content` and `Auction.label` are REF fields
        // and are per-lot unique, so the old 2 charged a lot less than it occupies —
        // the estimate erred LOW, the opposite direction from the "deliberately an
        // OVER-estimate" doctrine `estimatedStateCells` states for itself.
        // 6 = fork + leaf + URI_MAX_CELLS(3) + label, i.e. bounded by CONSTRUCTION,
        // so no reachable input can exceed it.
        expect(b1 - b0).toBe(6n);                                  // what the guard charges
        expect(b2 - b1).toBe(6n);
        expect(c1 - c0).toBeGreaterThan(2);                        // what it actually costs
        expect(c2 - c1).toBeGreaterThan(2);
        // the charge must now be an UPPER bound on the real occupancy, at both ends
        expect(Number(b1 - b0)).toBeGreaterThanOrEqual(c1 - c0);
        expect(Number(b2 - b1)).toBeGreaterThanOrEqual(c2 - c1);
        console.log(`L2 short lot: charged ${b1 - b0}, occupied ${c1 - c0}`);
        console.log(`L2 long  lot: charged ${b2 - b1}, occupied ${c2 - c1}`);
    });

    // ------------------------------------------------------------------ I1
    // R24-7 claims the Auction dict leaf is now "safe for ANY coins value ...
    // with 113 bits spare". Re-derived independently: 267 (worst-case hml_long
    // label over a 256-bit key) + 32 listedAt + 267 addr_std + 124 + 124 coins
    // + 32 + 32 + 16 + 16 = 910. Measured here against the real serialiser.
    it('I1. the Auction dict leaf stays under 1023 bits at the widest bid', async () => {
        const r = await rig({ deployValue: '10' });
        const whale = await r.bc.treasury('whale', { balance: toNano('900000000') });
        await start(r, LONG, toNano('300'), D, 1, 7);
        await bid(r, whale, LONG, toNano('800000000'));            // the R24-7 case
        const widest = maxBits(await stateOf(r.bc, r.reg));
        console.log(`I1 widest cell in registrar c4 = ${widest} bits`);
        expect(widest).toBeLessThanOrEqual(1023);
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(toNano('800000000'));
    });

    // ------------------------------------------------------------------ I2
    // SettleAuction's F-1b / R17-13 abandonment branch needs `freeS == false`,
    // i.e. the name must become registered-and-live WHILE a lot is running.
    // Six ops write `st.names`; this walks the ones a lot's name can still reach.
    it('I2. no op can un-lapse a name that is under auction, so the F-1b branch is unreachable', async () => {
        const r = await rig({ deployValue: '10' });
        const holder = await r.bc.treasury('holder', { balance: toNano('100000') });
        const alice = await r.bc.treasury('alice', { balance: toNano('100000') });

        // A name that EXISTS in `names` and has lapsed past grace -- the only shape
        // for which assertAvailableForIssue will let a lot be listed at all.
        await adminMint(r, LOT, 1, 1, holder.address);
        expect(await getNum(r.bc, r.reg, 'isRegistered', [{ type: 'int', value: regNameHash(LOT) }]))
            .toBe(-1n);
        r.bc.now = (r.bc.now as number) + YEAR + GRACE + 10;

        await start(r, LOT, toNano('300'), D);
        await bid(r, alice, LOT, toNano('500'));
        const before = await getNum(r.bc, r.reg, 'expiryOf', [{ type: 'int', value: regNameHash(LOT) }]);

        // 1. RenewName -- refuses a name past grace (ERR_NAME_EXPIRED)
        const renew = await holder.send({ to: r.reg, value: toNano('80'),
            body: renewV2Body({ nameHash: regNameHash(LOT), numYears: 1 }) });
        expect(exitTo(renew, r.reg)).toBe(408);

        // 2. MakePermanent -- same guard (ERR_NAME_EXPIRED)
        const perm = await holder.send({ to: r.reg, value: toNano('1100'),
            body: makePermanentBody(regNameHash(LOT)) });
        expect(exitTo(perm, r.reg)).toBe(408);

        // 3. AdminMint -- assertAvailableForIssue refuses any name holding a lot
        const remint = await adminMint(r, LOT, 1, 1, holder.address);
        expect(exitTo(remint, r.reg)).toBe(428);                   // ERR_AUCTION_EXISTS

        // the record is untouched, so freeS is still true and settle takes the hammer
        expect(await getNum(r.bc, r.reg, 'expiryOf', [{ type: 'int', value: regNameHash(LOT) }]))
            .toBe(before);
        r.bc.now = (r.bc.now as number) + D + 7200;
        const bot = await r.bc.treasury('bot', { balance: toNano('100') });
        const s = await settle(r, bot, LOT);
        expect(exitTo(s, r.reg)).toBe(0);
        expect(await getNum(r.bc, r.reg, 'totalEscrowedBids')).toBe(0n);   // hammer, not abort
        expect(valueTo(s, alice.address)).toBe(0n);                        // no refund path taken
    });

    // ------------------------------------------------------------------ I3
    // DOWNGRADE. audit/round25/E_findings.spec.ts E4 reproduces an escrowedTotal
    // uint64 overflow that confiscates the bid. It is real in the sandbox and
    // CANNOT happen on TON: the ledger is a sum of custodied bids, so it is
    // bounded by what the account can hold, which is bounded by the total supply.
    it('I3. the escrowedTotal uint64 ceiling is above the entire TON supply', () => {
        const UINT64_MAX_NANO = (1n << 64n) - 1n;                  // 18,446,744,073.7 TON
        const TON_TOTAL_SUPPLY_NANO = 5_100_000_000n * 1_000_000_000n;   // ~5.1e9 TON
        expect(UINT64_MAX_NANO).toBeGreaterThan(TON_TOTAL_SUPPLY_NANO * 3n);
        // so no reachable sum of live high bids can cross it: not reportable as a
        // vulnerability under references/validation.md step 2.
    });
});
