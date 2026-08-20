import { announceMinterBody } from '../wrappers/EmojiNft';
// R13 — final pre-localnet blackhat sweep of emoji_registrar_v4.tolk.
//
// Everything here asserts on ACTUAL BALANCE DELTAS and EMITTED MESSAGE VALUES,
// never on exit codes alone. The world changed twice recently (R10-1 turned ~20
// guards into value-carrying refunds; R12 ships with ZERO resolvers), so every
// value calculation is re-derived from measurement rather than from the comments.
//
// Ledger convention used throughout:
//   IN   = message value the attacker sent
//   OUT  = every nanoton the registrar emitted in that transaction
//   NET  = registrar balance delta
// Solvency invariant: NET + OUT == IN - (fees the registrar burned).
// Theft invariant:    OUT <= IN + (escrow legitimately released).

import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, Dictionary, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, SendMessageResult, internal } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import {
    deployStack, GRAM, exitOrRefusal, rejectionReason, totalReceived, Stack, sigUntil, ADMIN_PATH_VALUE } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    renewV2Body, makePermanentBody, signAttestationV2, setNftCollectionBody,
    addResolverBody, setPartnerBody, setReferrerRateBody, setFirstYearPriceBody,
    withdrawFeesBody, startAuctionBody, placeBidBody, settleAuctionBody,
    cancelAuctionBody, setReferralBpsBody, setNormalizationPolicyBody,
    updateSignerBody, applySignerBody, signSignerRotation, sweepCommitmentBody,
    adminMintBody, setCommitTimingBody, MIN_AUCTION_START_BID, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';

// R23 — the pessimistic row, by name. A value-extraction attack is cheapest to
// mount when gas is cheap and most profitable when the victim's budgets are
// tight, so this file drives the EXPENSIVE row deliberately: an attack that does
// not pay at 400 nanoton/gas is measured here, and the live 66.667 row only
// widens every margin it reports. See tests/_chainfees.ts.
import { legacyFees, gasCost, gasBudget, MAINNET_LEGACY_6X } from './_chainfees';

// R23b — gas cost and its inverse, PRICED FROM THE SCHEDULE THIS FILE INSTALLS
// rather than from a `* 400n` written into each log line and assert.
//
// `400` was the basechain price until 2026-04-29. Thirteen sites across the
// suite spelled it into a multiplication or a divisor; two of them were live
// assertions, so a config vote moved a test's PASS boundary silently. These are
// exact against the old literals on the legacy row (its flat tranche is exactly
// 100 gas x 400 nanoton, so `gasCost(LEGACY, g) === 400n * g` for g >= 100) —
// the numbers in this file did not move, only where they come from.
const LEGACY_GAS = (gas: bigint) => gasCost(MAINNET_LEGACY_6X, gas);
const LEGACY_BUDGET = (value: bigint) => gasBudget(MAINNET_LEGACY_6X, value);


// ---------------------------------------------------------------------------
const g = (n: bigint) => (Number(n) / 1e9).toFixed(9);

/**
 * R15-8 / R18. THE PRICE FLOOR THAT ACTUALLY BINDS.
 *
 * `SetFirstYearPrice` enforces TWO lower bounds, not one: the tier's [floor,
 * ceiling] band (410) and — since R15-8 — the tier's IMMUTABLE renewal price
 * (475 ERR_PRICE_BELOW_RENEWAL), because a first year cheaper than the renewal
 * it precedes inverts the product: the rational holder lapses and re-registers
 * instead of renewing.
 *
 * Measured consequence, and the reason several tests in this file moved: EVERY
 * band floor is below its tier's renewal price, so the band floor is now
 * unreachable for every tier and the effective floor is exactly RENEW_*.
 *
 *   tier | band floor | RENEW_* | effective floor
 *      2 |  5         | 10      | 10
 *      3 |  3.75      |  7.5    |  7.5
 *      4 |  1.25      |  3      |  3
 *      5 |  0.75      |  1.5    |  1.5
 *    6/7 |  0.375     |  0.75   |  0.75
 */
const BAND_FLOOR: Record<number, bigint> = {
    2: 5000000000n, 3: 3750000000n, 4: 1250000000n, 5: 750000000n, 6: 375000000n, 7: 375000000n,
};
const RENEW_YEAR: Record<number, bigint> = {
    2: 10000000000n, 3: 7500000000n, 4: 3000000000n, 5: 1500000000n, 6: 750000000n, 7: 750000000n,
};
/** What `SetFirstYearPrice` will actually accept as the cheapest first year. */
const EFFECTIVE_FLOOR: Record<number, bigint> = {
    2: RENEW_YEAR[2], 3: RENEW_YEAR[3], 4: RENEW_YEAR[4], 5: RENEW_YEAR[5],
    6: RENEW_YEAR[6], 7: RENEW_YEAR[7],
};
const ERR_PRICE_BELOW_RENEWAL = 475;
const bal = async (s: Stack, a?: Address) => (await s.bc.getContract(a ?? s.registrar)).balance;
const num = async (s: Stack, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(s.registrar, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();

/**
 * R13-1-FIX. The mechanical cost of one REVEAL, quoted from the contract.
 *
 * This suite's §A found that `opsBudgetRegister`'s flat 20,000,000 nanoton
 * compute allowance was the only gas money in a registration — 50,000 gas at
 * mainnet's 400 nanoton/gas — while `assertCanonicalName` walks the name at
 * ~3,215 gas/byte. Reveal now adds `nameByteLen(rawName) * 1,600,000`, so the
 * budget is name-dependent and a hand-computed mirror is exactly the mistake
 * R13-1 punished. `registerOpsBudget(nameBytes)` is the contract's own quote and
 * moves with the resolver count as well.
 *
 * The ADMIN paths (AdminMint / AdminImport / StartAuction) still assert the flat
 * `opsBudgetRegister` and are funded separately by ADMIN_COMPUTE_BUDGET, so §G
 * below deliberately keeps its own mirrored figure.
 */
const revealOps = async (s: Stack, name: string) =>
    (await s.bc.runGetMethod(s.registrar, 'registerOpsBudget',
        [{ type: 'int', value: BigInt(Buffer.byteLength(name, 'utf8')) } as any]))
        .stackReader.readBigNumber();

/** Every nanoton the registrar EMITTED across a result. */
function emittedByRegistrar(res: any, reg: Address): { dest: string; value: bigint; op: number }[] {
    const out: { dest: string; value: bigint; op: number }[] = [];
    for (const t of res.transactions) {
        if (t.address.toString(16).padStart(64, '0') !== reg.hash.toString('hex')) continue;
        for (const m of t.outMessages.values()) {
            const sl = (m.body as Cell).beginParse();
            const op = sl.remainingBits >= 32 ? sl.preloadUint(32) : -1;
            out.push({
                dest: (m.info as any).dest?.toString() ?? '?',
                value: (m.info as any).value?.coins ?? 0n,
                op,
            });
        }
    }
    return out;
}
const emittedTotal = (res: any, reg: Address) =>
    emittedByRegistrar(res, reg).reduce((a, b) => a + b.value, 0n);

function regTx(res: any, reg: Address) {
    for (const t of res.transactions) {
        if (t.address.toString(16).padStart(64, '0') !== reg.hash.toString('hex')) continue;
        const c: any = (t.description as any).computePhase;
        return {
            exit: c?.exitCode ?? 0,
            gasUsed: Number(c?.gasUsed ?? 0),
            inValue: (t.inMessage?.info as any)?.value?.coins ?? 0n,
            totalFees: t.totalFees.coins as bigint,
            actionFail: (t.description as any).actionPhase?.success === false,
        };
    }
    return undefined;
}

// THE WORST CASE THE CONTRACT WILL ACCEPT AT THE CHEAPEST PRICE.
//
// `assertCanonicalName` walks the name BYTE BY BYTE and the tier picks the fee,
// so the squeeze is max bytes at min price. Tiers 6 and 7 share `p67`, whose
// hard floor is 0.375 GRAM.
//
// One unit = <emoji> ZWJ <emoji> ZWJ <emoji> = 4+3+4+3+4 = 18 bytes and the
// on-chain segmenter counts it as ONE unit (ZWJ joins what follows). Six of
// those is 108 bytes / 6 units.
//
// R24-3 TOOK THE CEILING FROM 111 TO 110, and this shape moved with it. The
// name used to carry a trailing VS-16 — 3 more bytes without opening a unit —
// landing on exactly 111, the old cap. 111 is now refused with 451: the old
// budget was `127 - len("ton\0emojiverse\0") - len("\0")` and forgot TEP-81's
// LEADING self byte, so a 111-byte name was registrable, mintable and
// permanently unresolvable (tonweb throws `BitString overflow` building the
// 128-byte query before anything is sent). Nothing in the namespace adds 1 or 2
// bytes without also opening a unit, so 108 is the longest THIS shape reaches
// under the new ceiling, and it is still the worst byte-count the walk sees at
// tier 6. The 111-byte refusal is pinned explicitly in A1 below.
const MAX_NAME_BYTES = 110;    // contracts/emoji_registrar_v4.tolk, R24-3
function worstCaseCheapName(): string {
    // every base checked against the on-chain confusable table (U+1F600 IS blocked)
    const bases = ['\u{1F680}', '\u{1F311}', '\u{1F419}', '\u{1F30D}', '\u{1F344}', '\u{1F383}'];
    let s = '';
    for (const b of bases) s += b + '‍' + b + '‍' + b;
    return s;
}
/** The pre-R24-3 worst case: the same name plus a trailing VS-16 = 111 bytes. */
function overlongCheapName(): string {
    return worstCaseCheapName() + '️';
}
/** N units of a single 4-byte emoji — the CHEAP-to-walk shape, for contrast. */
function shortName(units: number): string {
    const bases = ['\u{1F680}', '\u{1F311}', '\u{1F419}', '\u{1F30D}', '\u{1F344}', '\u{1F383}', '\u{1F984}'];
    return bases.slice(0, units).join('');
}

/** Exactly what OpenMask was measured doing on 2026-07-31: bounce = false. */
async function sendNonBounceable(s: Stack, from: Address, value: bigint, body: Cell) {
    return s.bc.sendMessage(internal({ from, to: s.registrar, value, body, bounce: false }));
}

async function commit(s: Stack, who: SandboxContract<TreasuryContract>, nameHash: bigint, salt: bigint) {
    return who.send({ to: s.registrar, value: GRAM('0.05'),
        body: commitBody(commitmentHash(nameHash, salt, who.address)) });
}

// =============================================================================
describe('R13-A · the zero-resolver value ledger at mainnet gas', () => {
    it('A1 REGISTER worst-case squeeze: floor price, longest name, 30% partners + 33% KOL', async () => {
        const s = await deployStack({ withResolver: false });
        const buyer = await s.bc.treasury('r13buyer');
        const kol = await s.bc.treasury('r13kol');
        const p = [await s.bc.treasury('p1'), await s.bc.treasury('p2'),
                   await s.bc.treasury('p3'), await s.bc.treasury('p4')];
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        // 4 partners, combined at the 30% ceiling
        for (let i = 0; i < 4; i++) {
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(p[i].address, 750) });
        }
        // KOL referrer at the absolute 33% ceiling
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setReferrerRateBody(kol.address, 3300) });
        // R15-8 / R18. The old 0.375 band floor is no longer reachable: it is
        // below RENEW_6_7 (0.75), so `SetFirstYearPrice` refuses it with 475. The
        // probe is KEPT — driving the tier to its absolute cheapest is the whole
        // point of this test — and the refusal is now pinned on the way past.
        const refused = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setFirstYearPriceBody(7, BAND_FLOOR[7]) });
        expect(exitOrRefusal(refused, s.registrar), 'the band floor is below RENEW_6_7')
            .toBe(ERR_PRICE_BELOW_RENEWAL);
        expect(await num(s, 'priceRegister', [7, 1]), 'a refused price must not land').toBe(1500000000n);
        // …then squeeze to the price the contract WILL accept, which is the real
        // worst case in the price surface.
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setFirstYearPriceBody(7, EFFECTIVE_FLOOR[7]) });
        expect(await num(s, 'resolverCount')).toBe(0n);
        expect(await num(s, 'priceRegister', [7, 1])).toBe(EFFECTIVE_FLOOR[7]);

        const name = worstCaseCheapName();
        const bytes = Buffer.from(name, 'utf-8').length;
        expect(bytes).toBe(108);
        expect(bytes).toBeLessThanOrEqual(MAX_NAME_BYTES);
        // R24-3 PINNED ON THE WAY PAST: the name this test used to squeeze with —
        // the same bytes plus a trailing VS-16, exactly 111 — is now refused with
        // 451 ERR_NAME_TOO_LONG, because the TEP-81 budget forgot the leading
        // self byte and 111 bytes cannot be queried from the config-#4 root at
        // all. Driven through the same public door, so this is the real refusal
        // and not a getter's opinion.
        {
            const over = overlongCheapName();
            expect(Buffer.from(over, 'utf-8').length).toBe(111);
            const oh = regNameHash(over);
            await commit(s, buyer, oh, 0xfeedn);
            s.bc.now! += 120;
            const oRes = await buyer.send({ to: s.registrar, value: GRAM('40'),
                body: revealBody({ nameHash: oh, salt: 0xfeedn, emojiCount: 6, numYears: 1,
                    newOwner: buyer.address, name: over, content: uriSuffixCell(over),
                    signature: signAttestationV2(oh, 6, uriSuffixCell(over), s.signer.secretKey,
                                                 sigUntil(s.bc), s.registrar, buyer.address) }) });
            expect(exitOrRefusal(oRes, s.registrar), '111 bytes is one over the R24-3 cap').toBe(451);
            expect(await num(s, 'isRegistered', [oh])).toBe(0n);
        }
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        const salt = 0xbeefn;
        await commit(s, buyer, nameHash, salt);
        s.bc.now! += 120;

        legacyFees(s.bc);                       // <-- everything below at 400 nanoton/gas

        const cost = EFFECTIVE_FLOOR[7];
        const ops = await revealOps(s, name);                // 0 resolvers + collection + 111 bytes
        const paid = cost + ops;                             // EXACT minimum

        const before = await bal(s);
        const res = await buyer.send({ to: s.registrar, value: paid,
            body: revealBody({ nameHash, salt, emojiCount: 6, numYears: 1,
                newOwner: buyer.address, referrer: kol.address, name, content,
                signature: signAttestationV2(nameHash, 6, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
        const after = await bal(s);
        const t = regTx(res, s.registrar)!;
        const out = emittedByRegistrar(res, s.registrar);
        const outSum = out.reduce((a, b) => a + b.value, 0n);

        console.log(`\n[A1] name=${bytes}B tier6 floor · exit=${t.exit} gas=${t.gasUsed} `
                  + `(computeCost=${g(LEGACY_GAS(BigInt(t.gasUsed)))})`);
        console.log(`     IN  ${g(paid)}   OUT ${g(outSum)}   NET ${g(after - before)}   fees ${g(t.totalFees)}`);
        for (const o of out) console.log(`       -> ${g(o.value)}  op=0x${(o.op >>> 0).toString(16)}`);
        console.log(`     margin as % of payment: ${((Number(after - before) / Number(paid)) * 100).toFixed(2)}%`);

        expect(t.exit).toBe(0);
        expect(await num(s, 'isRegistered', [nameHash])).toBe(-1n);
        // THIS TEST ORIGINALLY REPRODUCED R13-1 and is kept, inverted, as its
        // regression pin. Measured BEFORE the fix, at the exact old minimum
        // (0.375 + 0.144): the registration COMPLETED — buyer owned the name, the
        // NFT minted, partners and the referrer paid in full — and the registrar
        // ended the transaction with NET -0.0757 GRAM, i.e. POORER than it
        // started, on the cheapest legal name at the longest legal length with
        // both revenue shares at their ceilings. `opsBudgetRegister`'s flat
        // 20,000,000 nanoton compute allowance was the only gas money, and a
        // 111-byte name costs ~7x that at the mainnet schedule; the shortfall came
        // silently out of the registrar's own float.
        //
        // The per-byte term prices that walk explicitly (0.0016 GRAM/byte =
        // 4,000 gas/byte, ~1.24x the measured 3,215), so the worst case in the
        // whole price surface is now positive rather than negative.
        //
        // R15-8 raised the cheapest REACHABLE tier-6 price from 0.375 to 0.75, so
        // this row is now doubly covered; the assert is unchanged.
        expect(after - before, `registrar NET ${g(after - before)} on a completed registration`)
            .toBeGreaterThan(0n);
        expect(outSum).toBeLessThanOrEqual(paid);
    }, 120000);

    it('A1b break-even sweep: at which p67 does a 111-byte registration stop losing money?', async () => {
        const name = worstCaseCheapName();
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        const rows: { price: bigint; net: bigint; gas: number; settable: boolean }[] = [];
        for (const price of [375000000n, 500000000n, 750000000n, 1000000000n, 1500000000n]) {
            const s = await deployStack({ withResolver: false });
            const buyer = await s.bc.treasury('sw');
            const kol = await s.bc.treasury('swk');
            const ps = [] as SandboxContract<TreasuryContract>[];
            for (let i = 0; i < 4; i++) ps.push(await s.bc.treasury('swp' + i));
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
            // R24-4: staging is only half the wiring — the collection must acknowledge.
            await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
            for (const x of ps) await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(x.address, 750) });
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setReferrerRateBody(kol.address, 3300) });
            // R15-8 / R18. A price under RENEW_6_7 (0.75) is REFUSED with 475, so
            // the bottom two rows of this sweep are no longer reachable states.
            // Keep the probe — the sweep's job is to find where the sign flips —
            // and record the refusal instead of silently registering at the
            // default price, which is what an unchanged test would have done.
            const set = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
                body: setFirstYearPriceBody(7, price) });
            const settable = exitOrRefusal(set, s.registrar) === 0;
            expect(settable, `p67=${g(price)} vs RENEW_6_7=0.75`).toBe(price >= RENEW_YEAR[7]);
            if (!settable) {
                expect(exitOrRefusal(set, s.registrar)).toBe(ERR_PRICE_BELOW_RENEWAL);
                expect(await num(s, 'priceRegister', [7, 1])).toBe(1500000000n);
                rows.push({ price, net: 0n, gas: 0, settable: false });
                continue;
            }
            expect(await num(s, 'priceRegister', [7, 1])).toBe(price);
            await commit(s, buyer, nameHash, 77n);
            s.bc.now! += 120;
            legacyFees(s.bc);
            const ops = await revealOps(s, name);
            const before = await bal(s);
            const res = await buyer.send({ to: s.registrar, value: price + ops,
                body: revealBody({ nameHash, salt: 77n, emojiCount: 6, numYears: 1,
                    newOwner: buyer.address, referrer: kol.address, name, content,
                    signature: signAttestationV2(nameHash, 6, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
            const after = await bal(s);
            const t = regTx(res, s.registrar)!;
            expect(t.exit).toBe(0);
            expect(await num(s, 'isRegistered', [nameHash]), 'the sweep must MEASURE a completed sale').toBe(-1n);
            rows.push({ price, net: after - before, gas: t.gasUsed, settable: true });
        }
        console.log('\n[A1b] p67 -> registrar NET on a completed 111-byte tier-6 registration (mainnet gas)');
        for (const r of rows)
            console.log(`      p67=${g(r.price)}  ` + (r.settable
                ? `gas=${r.gas} (${g(LEGACY_GAS(BigInt(r.gas)))})  NET=${g(r.net)}` + (r.net < 0n ? '   <-- LOSS' : '')
                : `REFUSED 475 (below RENEW_6_7) — unreachable`));
        // BEFORE R13-1 this swept the break-even point: p67=0.375 measured
        // NET -0.0757 and the sign did not flip until roughly 0.75 GRAM — i.e. the
        // contract's own hardcoded price FLOOR was below its own cost. The per-byte
        // term is charged on top of the fee, so the fee no longer has to cover the
        // walk and EVERY REACHABLE price in the sweep is profitable — and R15-8 has
        // since made the two loss-making rows unreachable outright, which is the
        // stronger statement: the break-even (~0.75) and the enforced floor (0.75)
        // now coincide.
        const reachable = rows.filter(r => r.settable);
        expect(reachable.length, 'the sweep must still reach the floor').toBeGreaterThanOrEqual(3);
        expect(reachable[0].price, 'the cheapest REACHABLE p67 is RENEW_6_7').toBe(RENEW_YEAR[7]);
        expect(reachable[0].net, 'the cheapest reachable p67 must be profitable').toBeGreaterThan(0n);
        for (const r of reachable) expect(r.net, `p67=${g(r.price)} must not lose money`).toBeGreaterThan(0n);
    }, 300000);

    it('A1c the SAME call at the DEFAULT p67 (1.5 GRAM) and the DEFAULT referral (5%) is safe', async () => {
        const s = await deployStack({ withResolver: false });
        const buyer = await s.bc.treasury('a1cb');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const name = worstCaseCheapName();
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        await commit(s, buyer, nameHash, 78n);
        s.bc.now! += 120;
        legacyFees(s.bc);
        const ops = await revealOps(s, name);
        const before = await bal(s);
        const res = await buyer.send({ to: s.registrar, value: 1500000000n + ops,
            body: revealBody({ nameHash, salt: 78n, emojiCount: 6, numYears: 1,
                newOwner: buyer.address, name, content,
                signature: signAttestationV2(nameHash, 6, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
        const after = await bal(s);
        console.log(`\n[A1c] shipping config (p67=1.5, no partners, no referrer): NET=${g(after - before)}`);
        expect(after - before).toBeGreaterThan(0n);
    }, 120000);

    it('A1d decompose: which of the two ceilings actually flips the sign?', async () => {
        const name = worstCaseCheapName();
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        const cases: { label: string; partners: boolean; kol: boolean }[] = [
            { label: 'neither',                  partners: false, kol: false },
            { label: '33% KOL only',             partners: false, kol: true  },
            { label: '30% partners only',        partners: true,  kol: false },
            { label: '30% partners + 33% KOL',   partners: true,  kol: true  },
        ];
        const out: string[] = [];
        for (const c of cases) {
            const s = await deployStack({ withResolver: false });
            const buyer = await s.bc.treasury('dcb');
            const kol = await s.bc.treasury('dck');
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
            // R24-4: staging is only half the wiring — the collection must acknowledge.
            await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
            if (c.partners) for (let i = 0; i < 4; i++) {
                const x = await s.bc.treasury('dcp' + i);
                await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(x.address, 750) });
            }
            if (c.kol) await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setReferrerRateBody(kol.address, 3300) });
            // R15-8 / R18: 0.375 is refused (475, below RENEW_6_7). Without this
            // change every row below would have measured a REFUNDED reveal at the
            // default 1.5 price and reported NET ~= 0 for all four — a decomposition
            // of nothing. Drive to the cheapest price the contract accepts instead.
            const setP = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
                body: setFirstYearPriceBody(7, EFFECTIVE_FLOOR[7]) });
            expect(exitOrRefusal(setP, s.registrar)).toBe(0);
            expect(await num(s, 'priceRegister', [7, 1])).toBe(EFFECTIVE_FLOOR[7]);
            await commit(s, buyer, nameHash, 88n);
            s.bc.now! += 120;
            legacyFees(s.bc);
            const ops = await revealOps(s, name);
            const before = await bal(s);
            const res = await buyer.send({ to: s.registrar, value: EFFECTIVE_FLOOR[7] + ops,
                body: revealBody({ nameHash, salt: 88n, emojiCount: 6, numYears: 1,
                    newOwner: buyer.address, referrer: c.kol ? kol.address : undefined, name, content,
                    signature: signAttestationV2(nameHash, 6, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
            const net = (await bal(s)) - before;
            expect(regTx(res, s.registrar)!.exit).toBe(0);
            expect(await num(s, 'isRegistered', [nameHash]), 'must decompose a COMPLETED sale').toBe(-1n);
            expect(net, `${c.label} at the effective floor must not lose money`).toBeGreaterThan(0n);
            out.push(`      ${c.label.padEnd(26)} NET=${g(net)}` + (net < 0n ? '   <-- LOSS' : ''));
        }
        console.log('\n[A1d] p67 at its EFFECTIVE floor (0.75 = RENEW_6_7; the 0.375 band floor is ' +
                    'refused 475 since R15-8), 111-byte name, mainnet gas:');
        for (const l of out) console.log(l);
    }, 300000);

    it('A4 the drain is CUMULATIVE: N floor-price registrations eat the withdrawal reserve', async () => {
        const s = await deployStack({ withResolver: false });
        const kol = await s.bc.treasury('a4k');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        for (let i = 0; i < 4; i++) {
            const x = await s.bc.treasury('a4p' + i);
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(x.address, 750) });
        }
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setReferrerRateBody(kol.address, 3300) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setFirstYearPriceBody(7, 375000000n) });

        // admin sweeps every free nanoton first — the state a live project reaches
        const free0 = await num(s, 'freeBalance');
        await s.admin.send({ to: s.registrar, value: GRAM('0.05'), body: withdrawFeesBody(free0, s.admin.address) });
        legacyFees(s.bc);
        const start = await bal(s);
        console.log(`\n[A4] after WithdrawFees-to-the-bone: balance=${g(start)} (opsReserve at 0 resolvers = 0.05)`);

        const bases = ['\u{1F680}', '\u{1F311}', '\u{1F419}', '\u{1F30D}', '\u{1F344}', '\u{1F383}'];
        let lastExit = 0, n = 0;
        for (let k = 0; k < 6; k++) {
            // a distinct 108-byte / 6-unit name each round. R24-3: the trailing
            // VS-16 that used to take this to 111 is gone — 111 is over the cap
            // and would be refused 451 instead of measuring the drain.
            let name = '';
            for (let i = 0; i < 6; i++) {
                const b = bases[(i + k) % bases.length];
                name += b + '\u200D' + b + '\u200D' + bases[(i + k + 1) % bases.length];
            }
            if (Buffer.from(name, 'utf-8').length !== 108) continue;
            const nh = regNameHash(name);
            const ct = uriSuffixCell(name);
            const buyer = await s.bc.treasury('a4b' + k);
            const cycleStart = await bal(s);
            // COMMIT_MIN_VALUE exactly — nothing above the enforced floor to subsidise
            // (R14-2 raised it 0.02 -> 0.05; the point of this line is that it is the
            // FLOOR, so it moves with the constant)
            await buyer.send({ to: s.registrar, value: 50000000n,
                body: commitBody(commitmentHash(nh, BigInt(k) + 500n, buyer.address)) });
            s.bc.now! += 120;
            const before = await bal(s);
            const ops = await revealOps(s, name);
            const res = await buyer.send({ to: s.registrar, value: 375000000n + ops,
                body: revealBody({ nameHash: nh, salt: BigInt(k) + 500n, emojiCount: 6, numYears: 1,
                    newOwner: buyer.address, referrer: kol.address, name, content: ct,
                    signature: signAttestationV2(nh, 6, ct, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
            const t = regTx(res, s.registrar)!;
            lastExit = t.exit; n++;
            const bnow = await bal(s);
            console.log(`     reg#${k + 1} exit=${t.exit} actionFail=${t.actionFail} reveal-delta ${g(bnow - before)}`
                      + `  FULL CYCLE (commit 0.02 + reveal) delta ${g(bnow - cycleStart)}`);
        }
        const end = await bal(s);
        console.log(`     ${n} floor-price registrations: balance ${g(start)} -> ${g(end)} `
                  + `(net ${end >= start ? '+' : ''}${g(end - start)}); registrar is now `
                  + `${end < GRAM('0.05') ? 'BELOW' : 'above'} its own MIN_STORAGE reserve`);
        expect(n).toBeGreaterThan(0);
        // THIS TEST ORIGINALLY REPRODUCED THE CUMULATIVE FORM OF R13-1. Measured
        // before the fix, from a balance stripped to the bone by WithdrawFees: six
        // floor-price 111-byte registrations each took the registrar further
        // NEGATIVE — the full commit+reveal cycle lost money even counting the
        // 0.02 GRAM commit floor as income — and the balance walked below
        // MIN_STORAGE, which is the state where the rent floor stops being a floor.
        // Kept, inverted: the same six registrations must now ADD to the balance.
        expect(end - start, 'floor-price registrations must accumulate, not drain')
            .toBeGreaterThan(0n);
    }, 300000);

    it('A2 the same squeeze with the maximum resolver set (3)', async () => {
        const s = await deployStack();
        const buyer = await s.bc.treasury('r13buyer2');
        const kol = await s.bc.treasury('r13kol2');
        const p = [await s.bc.treasury('q1'), await s.bc.treasury('q2'),
                   await s.bc.treasury('q3'), await s.bc.treasury('q4')];
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        // two more resolver addresses (dead addresses are fine — IGNORE_ERRORS)
        const r2 = (await s.bc.treasury('res2')).address;
        const r3 = (await s.bc.treasury('res3')).address;
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(r2) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(r3) });
        for (let i = 0; i < 4; i++)
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(p[i].address, 750) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setReferrerRateBody(kol.address, 3300) });
        // R15-8 / R18: the 0.375 band floor is refused (475, below RENEW_6_7).
        // Pin the refusal, then squeeze to the price the contract does accept.
        const refusedA2 = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setFirstYearPriceBody(7, BAND_FLOOR[7]) });
        expect(exitOrRefusal(refusedA2, s.registrar)).toBe(ERR_PRICE_BELOW_RENEWAL);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setFirstYearPriceBody(7, EFFECTIVE_FLOOR[7]) });
        expect(await num(s, 'priceRegister', [7, 1])).toBe(EFFECTIVE_FLOOR[7]);
        expect(await num(s, 'resolverCount')).toBe(3n);

        const name = worstCaseCheapName();
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        const salt = 0xf00dn;
        await commit(s, buyer, nameHash, salt);
        s.bc.now! += 120;
        legacyFees(s.bc);

        const cost = EFFECTIVE_FLOOR[7];
        const ops = await revealOps(s, name);   // 3 resolvers + collection + 111 bytes
        const paid = cost + ops;
        const before = await bal(s);
        const res = await buyer.send({ to: s.registrar, value: paid,
            body: revealBody({ nameHash, salt, emojiCount: 6, numYears: 1,
                newOwner: buyer.address, referrer: kol.address, name, content,
                signature: signAttestationV2(nameHash, 6, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
        const after = await bal(s);
        const t = regTx(res, s.registrar)!;
        const outSum = emittedTotal(res, s.registrar);
        console.log(`\n[A2] 3 resolvers · exit=${t.exit} gas=${t.gasUsed} IN ${g(paid)} OUT ${g(outSum)} `
                  + `NET ${g(after - before)}  margin ${((Number(after - before) / Number(paid)) * 100).toFixed(2)}%`);
        expect(t.exit).toBe(0);
        // Same story as A1 one level deeper: before R13-1 the three resolver
        // fan-outs added gas that nothing budgeted and this measured NET
        // -0.000000070 — barely negative, but negative on a COMPLETED sale at the
        // worst legal configuration. Kept, inverted.
        expect(after - before, `registrar NET on 3-resolver registration`).toBeGreaterThan(0n);
    }, 120000);

    it('A3 RENEW and MAKEPERMANENT ledgers at 0 resolvers, 30% partners', async () => {
        const s = await deployStack({ withResolver: false });
        const buyer = await s.bc.treasury('r13b3');
        const p = [await s.bc.treasury('s1'), await s.bc.treasury('s2'),
                   await s.bc.treasury('s3'), await s.bc.treasury('s4')];
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        for (let i = 0; i < 4; i++)
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(p[i].address, 750) });

        // register a cheap 7 first (default price so we can afford it), then renew
        const name = shortName(7);
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        await commit(s, buyer, nameHash, 1n);
        s.bc.now! += 120;
        await buyer.send({ to: s.registrar, value: GRAM('5'),
            body: revealBody({ nameHash, salt: 1n, emojiCount: 7, numYears: 1,
                newOwner: buyer.address, name, content,
                signature: signAttestationV2(nameHash, 7, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
        expect(await num(s, 'isRegistered', [nameHash])).toBe(-1n);

        legacyFees(s.bc);
        const rcost = 750000000n;                              // RENEW_6_7
        const opsR = 20000000n + 4n * 2000000n + 50000000n;    // 0 resolvers + EXPIRY_VALUE
        let before = await bal(s);
        let res = await buyer.send({ to: s.registrar, value: rcost + opsR,
            body: renewV2Body({ nameHash, numYears: 1 }) });
        let after = await bal(s);
        let t = regTx(res, s.registrar)!;
        console.log(`\n[A3a] RENEW exit=${t.exit} gas=${t.gasUsed} IN ${g(rcost + opsR)} `
                  + `OUT ${g(emittedTotal(res, s.registrar))} NET ${g(after - before)}`);
        expect(t.exit).toBe(0);
        expect(after - before).toBeGreaterThan(0n);

        // MakePermanent needs a SINGLE. Admin-mint one to the buyer.
        const single = '\u{1F680}';
        const sh = regNameHash(single);
        const sc = uriSuffixCell(single);
        await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminMintBody({ nameHash: sh, emojiCount: 1, numYears: 1, owner: buyer.address,
                name: single, content: sc,
                signature: signAttestationV2(sh, 1, sc, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
        expect(await num(s, 'emojiCountOf', [sh])).toBe(1n);

        const price = 1000000000000n;                          // 1,000 GRAM default
        const opsP = 20000000n + 4n * 2000000n + 50000000n;
        before = await bal(s);
        res = await buyer.send({ to: s.registrar, value: price + opsP, body: makePermanentBody(sh) });
        after = await bal(s);
        t = regTx(res, s.registrar)!;
        const outs = emittedByRegistrar(res, s.registrar);
        console.log(`[A3b] PERMANENT exit=${t.exit} gas=${t.gasUsed} IN ${g(price + opsP)} `
                  + `OUT ${g(outs.reduce((a, b) => a + b.value, 0n))} NET ${g(after - before)}`);
        for (const o of outs) console.log(`        -> ${g(o.value)} op=0x${(o.op >>> 0).toString(16)}`);
        expect(t.exit).toBe(0);
        expect(await num(s, 'isPermanent', [sh])).toBe(-1n);
        expect(after - before).toBeGreaterThan(0n);
        // 30% of 1,000 GRAM must have actually LEFT, split four ways
        const toPartners = outs.filter(o => p.some(x => x.address.toString() === o.dest))
                               .reduce((a, b) => a + b.value, 0n);
        expect(toPartners).toBe(300000000000n);
    }, 180000);
});

// =============================================================================
describe('R13-B · refundAndStop: no double-spend, no refund-and-complete', () => {
    it('B1 every reachable refund site returns <= what it received and mutates nothing', async () => {
        const s = await deployStack({ withResolver: false });
        const a = await s.bc.treasury('r13a');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });

        const name = '\u{1F680}\u{1F311}';
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);

        type Row = { site: string; paid: bigint; refunded: bigint; net: bigint; msgs: number; reason: number | null };
        const rows: Row[] = [];

        const probe = async (site: string, paid: bigint, body: Cell) => {
            const before = await bal(s);
            const totalNamesBefore = await num(s, 'totalNames');
            const revBefore = await num(s, 'traction').catch(() => 0n);
            const res = await a.send({ to: s.registrar, value: paid, body });
            const after = await bal(s);
            const out = emittedByRegistrar(res, s.registrar);
            rows.push({
                site, paid,
                refunded: totalReceived(res, a.address),
                net: after - before,
                msgs: out.length,
                reason: rejectionReason(res, a.address),
            });
            expect(await num(s, 'totalNames'), `${site} mutated totalNames`).toBe(totalNamesBefore);
            return res;
        };

        // --- Reveal, no commitment
        await probe('Reveal/NO_COMMITMENT', GRAM('30'),
            revealBody({ nameHash, salt: 7n, emojiCount: 2, numYears: 1, newOwner: a.address,
                name, content,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar,
                                             a.address) }));   // R24-1: bound to the payer

        // --- Reveal, commitment too new
        await commit(s, a, nameHash, 7n);
        await probe('Reveal/COMMIT_TOO_NEW', GRAM('30'),
            revealBody({ nameHash, salt: 7n, emojiCount: 2, numYears: 1, newOwner: a.address,
                name, content,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar,
                                             a.address) }));   // R24-1: bound to the payer

        // --- Reveal, sig expired
        s.bc.now! += 120;
        await probe('Reveal/SIG_EXPIRED', GRAM('30'),
            revealBody({ nameHash, salt: 7n, emojiCount: 2, numYears: 1, newOwner: a.address,
                name, content, sigValidUntil: s.bc.now! - 1,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, s.bc.now! - 1, s.registrar,
                                             a.address) }));   // R24-1: bound to the payer

        // --- Reveal, underpayment
        await probe('Reveal/INSUFFICIENT', GRAM('1'),
            revealBody({ nameHash, salt: 7n, emojiCount: 2, numYears: 1, newOwner: a.address,
                name, content,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar,
                                             a.address) }));   // R24-1: bound to the payer

        // now actually register it, so NAME_TAKEN and the renew paths are reachable
        const okRes = await a.send({ to: s.registrar, value: GRAM('30'),
            body: revealBody({ nameHash, salt: 7n, emojiCount: 2, numYears: 1, newOwner: a.address,
                name, content,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, a.address) }) });
        expect(exitOrRefusal(okRes, s.registrar)).toBe(0);

        // --- Reveal, NAME_TAKEN (the launch-day race loser)
        const b = await s.bc.treasury('r13raceloser');
        await b.send({ to: s.registrar, value: GRAM('0.05'),
            body: commitBody(commitmentHash(nameHash, 9n, b.address)) });
        s.bc.now! += 120;
        {
            const before = await bal(s);
            const paid = GRAM('30');
            const res = await b.send({ to: s.registrar, value: paid,
                body: revealBody({ nameHash, salt: 9n, emojiCount: 2, numYears: 1, newOwner: b.address,
                    name, content,
                    signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, b.address) }) });
            const after = await bal(s);
            rows.push({ site: 'Reveal/NAME_TAKEN(race)', paid, refunded: totalReceived(res, b.address),
                        net: after - before, msgs: emittedByRegistrar(res, s.registrar).length,
                        reason: rejectionReason(res, b.address) });
            // the winner still owns it; the loser's reveal changed nothing
            expect(await num(s, 'totalNames')).toBe(1n);
        }

        // --- Renew paths
        await probe('Renew/BAD_YEARS', GRAM('30'), renewV2Body({ nameHash, numYears: 0 }));
        await probe('Renew/NAME_NOT_FOUND', GRAM('30'), renewV2Body({ nameHash: 0x1234n, numYears: 1 }));
        await probe('Renew/INSUFFICIENT', GRAM('1'), renewV2Body({ nameHash, numYears: 1 }));
        // (Renew/TERM_TOO_LONG and Renew/NAME_EXPIRED are exercised in E3/E4 where
        //  the term state can be set up properly.)

        // --- MakePermanent paths
        await probe('Perm/NAME_NOT_FOUND', GRAM('1100'), makePermanentBody(0x4321n));
        await probe('Perm/SINGLES_ONLY', GRAM('1100'), makePermanentBody(nameHash));
        await probe('Perm/INSUFFICIENT', GRAM('10'), makePermanentBody(nameHash));

        // --- Settle paths
        await probe('Settle/NO_AUCTION', GRAM('5'), settleAuctionBody(0x999n));

        console.log('\n[B1] refundAndStop ledger  (paid / refunded / registrar NET / #msgs / reason)');
        for (const r of rows) {
            console.log(`   ${r.site.padEnd(26)} paid=${g(r.paid)} refunded=${g(r.refunded)} `
                      + `net=${g(r.net)} msgs=${r.msgs} reason=${r.reason}`);
            // 1. never refund MORE than was paid
            expect(r.refunded, `${r.site} refunded MORE than paid`).toBeLessThanOrEqual(r.paid);
            // 2. never leave the registrar out of pocket (allow storage rent accrued
            //    between txs when the manual clock advanced — measured at tens of nanoton)
            expect(r.net, `${r.site} left registrar NEGATIVE`).toBeGreaterThan(-100000n);
            // 3. exactly ONE message: the refund. No refund-and-complete.
            expect(r.msgs, `${r.site} emitted ${r.msgs} messages, not 1`).toBe(1);
            // 4. the refund must be substantially all of the payment
            expect(r.refunded, `${r.site} kept too much`).toBeGreaterThan(r.paid - GRAM('0.05'));
        }
    }, 240000);

    it('B2 a rejected 1,000-GRAM MakePermanent returns the money, to the nanoton', async () => {
        const s = await deployStack({ withResolver: false });
        const a = await s.bc.treasury('r13perm');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        legacyFees(s.bc);
        const paid = GRAM('1000.078');
        const before = await bal(s);
        const aBefore = await bal(s, a.address);
        const res = await a.send({ to: s.registrar, value: paid, body: makePermanentBody(0xdeadn) });
        const after = await bal(s);
        const back = totalReceived(res, a.address);
        const t = regTx(res, s.registrar)!;
        console.log(`\n[B2] paid=${g(paid)} refunded=${g(back)} registrar NET=${g(after - before)} `
                  + `gasFee=${g(t.totalFees)} loss-to-user=${g(paid - back)}`);
        expect(back).toBeGreaterThan(paid - GRAM('0.02'));
        expect(after - before).toBeGreaterThanOrEqual(0n);
    }, 60000);
});

// =============================================================================
describe('R13-C · auction escrow under every interleaving', () => {
    async function lot(s: Stack, name: string, count: number, startBid = MIN_AUCTION_START_BID, duration = 86400) {
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        const res = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({ nameHash, emojiCount: count, numYears: 1, startBid, duration,
                name, content,
                signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        expect(exitOrRefusal(res, s.registrar)).toBe(0);
        return nameHash;
    }

    it('C1 admin cannot withdraw one nanoton of escrow, at 0 resolvers', async () => {
        const s = await deployStack({ withResolver: false });
        const x = await s.bc.treasury('c1x');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const A = await lot(s, '\u{1F680}', 1);
        await x.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(A) });
        expect(await num(s, 'totalEscrowedBids')).toBe(GRAM('150'));

        const free = await num(s, 'freeBalance');
        const b = await bal(s);
        console.log(`\n[C1] balance=${g(b)} escrow=${g(GRAM('150'))} freeBalance=${g(free)} `
                  + `opsReserve(0 resolvers, 1 live lot)=${g(b - GRAM('150') - free)}`);
        // R13-3: the reserve at 0 resolvers is MIN_STORAGE PLUS
        // AUCTION_OPS_RESERVE (0.5) for the one LIVE lot. Every bid costs the
        // contract gas and a PAY_FEES_SEPARATELY forward fee out of its own float
        // while escrow records the full incoming value as owed, so with the float
        // stripped by WithdrawFees, balance-minus-escrow crossed zero at bid #22.
        // That obligation is the one thing freeBalance() could see and did not
        // reserve; 0.5 GRAM buys ~100 outbid cycles per lot at mainnet gas.
        //
        // R17-10 / R18: MIN_STORAGE moved 0.05 -> 0.15, so this figure moved
        // 0.55 -> 0.65. The old 0.05 bought 2.08 years of rent on the worse
        // param-18 row against a 10-year MAX_TOTAL_TERM; a registrar at 32,000
        // names pays 4.18 GRAM/yr. (RENT_RESERVE_PER_NAME, the other half of
        // R17-10, is 0 here at totalNames = 0.)
        expect(b - GRAM('150') - free).toBe(GRAM('0.65'));

        // one nanoton over must fail
        const over = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
            body: withdrawFeesBody(free + GRAM('0.05') + 1n, s.admin.address) });
        expect(exitOrRefusal(over, s.registrar)).not.toBe(0);

        // exactly free (plus this message's own value, which freeBal nets out) succeeds
        const before = await bal(s);
        const ok = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
            body: withdrawFeesBody(free, s.admin.address) });
        expect(exitOrRefusal(ok, s.registrar)).toBe(0);
        const after = await bal(s);
        console.log(`     withdrew ${g(free)}; balance ${g(before)} -> ${g(after)}; `
                  + `still solvent vs escrow: ${after >= GRAM('150')}`);
        expect(after).toBeGreaterThanOrEqual(GRAM('150'));
    }, 120000);

    it('C2 DRAIN-THEN-OUTBID: does repeated bidding push balance below escrow? (mainnet fees)', async () => {
        const s = await deployStack({ withResolver: false });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const A = await lot(s, '\u{1F680}', 1, MIN_AUCTION_START_BID, 2592000);
        const bidders = [] as SandboxContract<TreasuryContract>[];
        for (let i = 0; i < 40; i++) bidders.push(await s.bc.treasury('c2b' + i, { balance: toNano('10000000') }));

        // first bid, then strip every free nanoton the contract has
        await bidders[0].send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(A) });
        const free = await num(s, 'freeBalance');
        await s.admin.send({ to: s.registrar, value: GRAM('0.05'), body: withdrawFeesBody(free, s.admin.address) });
        console.log(`\n[C2] after WithdrawFees-to-the-bone: balance=${g(await bal(s))} `
                  + `escrow=${g(await num(s, 'totalEscrowedBids'))} free=${g(await num(s, 'freeBalance'))}`);

        legacyFees(s.bc);

        let bid = GRAM('150');
        let worstShort = 0n;
        const drift: bigint[] = [];
        for (let i = 1; i < 40; i++) {
            const prev = bid;
            bid = bid + bid * 5n / 100n + 1n;      // +5% and a nanoton
            const prevHolder = bidders[(i - 1) % bidders.length];
            const bidder = bidders[i % bidders.length];
            const bBefore = await bal(s);
            const res = await bidder.send({ to: s.registrar, value: bid, body: placeBidBody(A) });
            const bAfter = await bal(s);
            const refunded = totalReceived(res, prevHolder.address);
            const escrow = await num(s, 'totalEscrowedBids');
            const solvency = bAfter - escrow;                 // must stay >= 0
            drift.push(solvency);
            if (prev - refunded > worstShort) worstShort = prev - refunded;
            if (i <= 3 || i % 4 === 0 || solvency < 0n) {
                console.log(`     bid#${i} ${g(bid)}  outbid-refund ${g(refunded)} (owed ${g(prev)}, `
                          + `short ${g(prev - refunded)})  balance-escrow = ${g(solvency)}`);
            }
            // THE MONEY TEST: the outbid leader must be made exactly whole.
            expect(refunded, `bid#${i}: outbid leader under-refunded`).toBe(prev);
        }
        const finalSolvency = drift[drift.length - 1];
        console.log(`     final balance-escrow = ${g(finalSolvency)}  `
                  + `(started at +${g(GRAM('0.05'))}; drift over 39 bids = ${g(GRAM('0.05') - finalSolvency)})`);
        console.log(`     worst under-refund of an outbid leader: ${g(worstShort)}`);
        expect(worstShort).toBe(0n);
        // Report, do not fail, on solvency: this is the measurement the finding rests on.
        if (finalSolvency < 0n) {
            console.log(`     *** INSOLVENT: registrar owes bidders ${g(-finalSolvency)} more than it holds`);
        }
    }, 300000);

    it('C3 concurrent lots: settle one while others are live, nobody is short', async () => {
        const s = await deployStack({ withResolver: false });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const A = await lot(s, '\u{1F680}', 1);
        const B = await lot(s, '\u{1F311}', 1, MIN_AUCTION_START_BID, 2592000);
        const C = await lot(s, '\u{1F419}', 1);
        const [u, v, w, z] = [await s.bc.treasury('c3u'), await s.bc.treasury('c3v'),
                              await s.bc.treasury('c3w'), await s.bc.treasury('c3z')];
        await u.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(A) });
        await v.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(B) });
        await w.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(C) });
        expect(await num(s, 'totalEscrowedBids')).toBe(GRAM('450'));

        const free = await num(s, 'freeBalance');
        await s.admin.send({ to: s.registrar, value: GRAM('0.05'), body: withdrawFeesBody(free, s.admin.address) });
        legacyFees(s.bc);

        s.bc.now! += 86401;
        // settle A
        const beforeA = await bal(s);
        const rA = await z.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(A) });
        const afterA = await bal(s);
        console.log(`\n[C3] settle A: exit=${exitOrRefusal(rA, s.registrar)} `
                  + `balance ${g(beforeA)} -> ${g(afterA)}  escrow now ${g(await num(s, 'totalEscrowedBids'))} `
                  + `owner=${(await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: A } as any])).stackReader.readAddress().toString() === u.address.toString()}`);
        expect(await num(s, 'totalEscrowedBids')).toBe(GRAM('300'));
        expect(await bal(s)).toBeGreaterThanOrEqual(GRAM('300'));

        // outbid on the still-live B — v must be made exactly whole out of the
        // balance that just absorbed A's hammer
        const rB = await z.send({ to: s.registrar, value: GRAM('157.5'), body: placeBidBody(B) });
        expect(totalReceived(rB, v.address), 'B outbid refund short').toBe(GRAM('150'));
        expect(await bal(s)).toBeGreaterThanOrEqual(await num(s, 'totalEscrowedBids'));

        // settle C — its bidder w must get the name, not a refund
        const rC = await z.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(C) });
        expect(exitOrRefusal(rC, s.registrar)).toBe(0);
        expect(totalReceived(rC, w.address), 'C winner was refunded instead of issued').toBe(0n);
        console.log(`     after all: balance=${g(await bal(s))} escrow=${g(await num(s, 'totalEscrowedBids'))}`);
        expect(await bal(s)).toBeGreaterThanOrEqual(await num(s, 'totalEscrowedBids'));
    }, 240000);

    it('C4 racing settlers: the loser gets their settle value back, the winner is not double-issued', async () => {
        const s = await deployStack({ withResolver: false });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const A = await lot(s, '\u{1F680}', 1);
        const u = await s.bc.treasury('c4u');
        const z1 = await s.bc.treasury('c4z1');
        const z2 = await s.bc.treasury('c4z2');
        await u.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(A) });
        s.bc.now! += 86401;
        const r1 = await z1.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(A) });
        expect(exitOrRefusal(r1, s.registrar)).toBe(0);
        const before = await bal(s);
        const r2 = await z2.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(A) });
        const after = await bal(s);
        const back = totalReceived(r2, z2.address);
        console.log(`\n[C4] loser settle: paid=${g(GRAM('0.05'))} back=${g(back)} registrar NET=${g(after - before)} `
                  + `reason=${rejectionReason(r2, z2.address)}`);
        expect(back).toBeGreaterThan(0n);
        expect(after - before).toBeGreaterThanOrEqual(0n);
        expect(await num(s, 'totalNames')).toBe(1n);
    }, 120000);
});

// =============================================================================
describe('R13-D · commit-reveal and the signer boundary', () => {
    it('D1 a consumed commitment cannot be replayed', async () => {
        const s = await deployStack({ withResolver: false });
        const a = await s.bc.treasury('d1a');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const name = '\u{1F680}\u{1F311}';
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        const sig = signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, a.address);
        await commit(s, a, nameHash, 5n);
        s.bc.now! += 120;
        const r1 = await a.send({ to: s.registrar, value: GRAM('30'),
            body: revealBody({ nameHash, salt: 5n, emojiCount: 2, numYears: 1, newOwner: a.address, name, content, signature: sig }) });
        expect(exitOrRefusal(r1, s.registrar)).toBe(0);
        expect(await num(s, 'commitmentAt', [commitmentHash(nameHash, 5n, a.address)])).toBe(0n);
        // replay the identical reveal
        const before = await bal(s);
        const r2 = await a.send({ to: s.registrar, value: GRAM('30'),
            body: revealBody({ nameHash, salt: 5n, emojiCount: 2, numYears: 1, newOwner: a.address, name, content, signature: sig }) });
        const after = await bal(s);
        console.log(`\n[D1] replay reason=${rejectionReason(r2, a.address)} refunded=${g(totalReceived(r2, a.address))} `
                  + `registrar NET=${g(after - before)} totalNames=${await num(s, 'totalNames')}`);
        expect(rejectionReason(r2, a.address)).toBe(413);    // NO_COMMITMENT
        expect(await num(s, 'totalNames')).toBe(1n);
        expect(after - before).toBeGreaterThanOrEqual(0n);
    }, 120000);

    it('D2 SweepCommitment cannot delete a LIVE commitment (registration grief)', async () => {
        const s = await deployStack({ withResolver: false });
        const victim = await s.bc.treasury('d2v');
        const griefer = await s.bc.treasury('d2g');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const name = '\u{1F680}\u{1F311}';
        const nameHash = regNameHash(name);
        const cmt = commitmentHash(nameHash, 11n, victim.address);
        await commit(s, victim, nameHash, 11n);
        expect(await num(s, 'commitmentAt', [cmt])).not.toBe(0n);
        // the commitment is PUBLIC on chain; the griefer knows the hash
        const r = await griefer.send({ to: s.registrar, value: GRAM('0.05'), body: sweepCommitmentBody(cmt) });
        console.log(`\n[D2] sweep of live commitment: exit=${exitOrRefusal(r, s.registrar)} `
                  + `still present=${(await num(s, 'commitmentAt', [cmt])) !== 0n}`);
        expect(await num(s, 'commitmentAt', [cmt])).not.toBe(0n);
        // and it still reveals
        s.bc.now! += 120;
        const content = uriSuffixCell(name);
        const ok = await victim.send({ to: s.registrar, value: GRAM('30'),
            body: revealBody({ nameHash, salt: 11n, emojiCount: 2, numYears: 1, newOwner: victim.address, name, content,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, victim.address) }) });
        expect(exitOrRefusal(ok, s.registrar)).toBe(0);
    }, 120000);

    it('D3 R13-2-FIX: the ApplySigner race REFUNDS the victim (it used to keep 29.99 of 30)', async () => {
        const s = await deployStack({ withResolver: false });
        const victim = await s.bc.treasury('d3v');
        const attacker = await s.bc.treasury('d3a');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        // 7-day commit window so the 48h rotation timelock fits inside one commitment
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setCommitTimingBody(60, 604800) });

        const name = '\u{1F680}\u{1F311}';
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        await commit(s, victim, nameHash, 21n);

        // admin stages a routine key rotation (48h default timelock)
        const newKey = keyPairFromSeed(Buffer.alloc(32, 9));
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: updateSignerBody(newKey.publicKey,
                signSignerRotation(newKey.secretKey, newKey.publicKey, s.registrar)) });
        s.bc.now! += 172800 + 1;

        // R14B1-16 NARROWS THIS WINDOW, and the test moved with it. The victim's
        // attestation used to be fetched at the very top, 48 hours before the
        // reveal — which MAX_SIG_WINDOW (3600s) now makes impossible: it would
        // have expired on its own and the reveal would report 425, not the 402
        // this test is about. The finding is unchanged in substance and much
        // narrower in reach: the victim holds a perfectly valid attestation under
        // the key that is STILL LIVE, and a stranger promotes its replacement
        // between their commit and their reveal.
        const sig = signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(s.bc), s.registrar,
                                      victim.address);   // R24-1: bound to the payer

        // ANYONE may promote it. The attacker does, timed ahead of the victim's reveal.
        expect(exitOrRefusal(await attacker.send({ to: s.registrar, value: GRAM('0.05'), body: applySignerBody() }),
                             s.registrar)).toBe(0);

        legacyFees(s.bc);
        const paid = GRAM('30');
        const body = revealBody({ nameHash, salt: 21n, emojiCount: 2, numYears: 1,
            newOwner: victim.address, name, content, signature: sig });

        // (a) bounceable wallet — a throw would have refunded here anyway
        let before = await bal(s);
        let res: SendMessageResult = await victim.send({ to: s.registrar, value: paid, body });
        const bounceableKept = (await bal(s)) - before;
        const tB = regTx(res, s.registrar)!;

        // (b) NON-bounceable wallet — the case a throw cannot serve
        before = await bal(s);
        res = await sendNonBounceable(s, victim.address, paid, body);
        const nonBounceableKept = (await bal(s)) - before;
        const nonBounceableBack = totalReceived(res, victim.address);
        const tN = regTx(res, s.registrar)!;

        console.log(`\n[D3] reveal after a permissionless ApplySigner: exit=${tB.exit} (${tN.exit})`);
        console.log(`     bounceable sender : registrar keeps ${g(bounceableKept)}`);
        console.log(`     NON-bounceable    : registrar keeps ${g(nonBounceableKept)}`);
        console.log(`     refund emitted to victim: ${g(nonBounceableBack)} of ${g(paid)} `
                  + `(reason ${rejectionReason(res, victim.address)})`);
        // THIS TEST ORIGINALLY REPRODUCED R13-2 and is kept, inverted, as its
        // regression pin. Measured before the fix, on the NON-bounceable send that
        // OpenMask was verified making live on 2026-07-31: exit 402, refund 0, and
        // the registrar KEPT 29.99 of 30 GRAM. Nothing in the sequence is the
        // victim's fault and the rotation is not even the admin's act — ApplySigner
        // is permissionless, so a stranger chose the moment. ERR_BAD_SIGNATURE was
        // the last throwing guard on the most expensive paid path; it is now
        // refundAndStop, so the code travels in the RejectedRefund body and the
        // money goes home whatever the sender's bounce flag says.
        expect(tN.exit, 'the guard must no longer throw').toBe(0);
        expect(rejectionReason(res, victim.address), 'still ERR_BAD_SIGNATURE').toBe(402);
        expect(nonBounceableBack, 'the victim must be made whole').toBeGreaterThan(GRAM('29.9'));
        expect(nonBounceableKept, 'the registrar keeps only its gas').toBeLessThan(GRAM('0.1'));
        expect(await num(s, 'totalNames')).toBe(0n);
    }, 120000);

    it('D4 R13-2-FIX: SetNormalizationPolicy revokes outstanding attestations and REFUNDS them (it used to keep 29.99 of 30)', async () => {
        const s = await deployStack({ withResolver: false });
        const victim = await s.bc.treasury('d4v');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const name = '\u{1F680}\u{1F311}';
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        const sig = signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar,
                                      victim.address, 0n);   // R24-1: bound to the payer
        await commit(s, victim, nameHash, 31n);
        s.bc.now! += 120;
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNormalizationPolicyBody(0x1234n) });
        const paid = GRAM('30');
        const before = await bal(s);
        const res = await sendNonBounceable(s, victim.address, paid,
            revealBody({ nameHash, salt: 31n, emojiCount: 2, numYears: 1,
                newOwner: victim.address, name, content, signature: sig }));
        const after = await bal(s);
        const t = regTx(res, s.registrar)!;
        console.log(`\n[D4] reveal after SetNormalizationPolicy (NON-bounceable sender): exit=${t.exit} `
                  + `reason=${rejectionReason(res, victim.address)} `
                  + `refunded=${g(totalReceived(res, victim.address))} registrar KEEPS=${g(after - before)}`);
        // THIS TEST ORIGINALLY REPRODUCED R13-2 through its second door. Measured
        // before the fix: exit 402, refund 0, registrar KEEPS 29.99 of 30. V7-29b
        // exists so that publishing a new normalization policy REVOKES every
        // outstanding signature — which meant the revocation mass-confiscated from
        // every buyer whose wallet strips the bounce flag. Kept, inverted.
        expect(t.exit, 'the guard must no longer throw').toBe(0);
        expect(rejectionReason(res, victim.address), 'still ERR_BAD_SIGNATURE').toBe(402);
        expect(totalReceived(res, victim.address), 'a revoked attestation is refunded, not confiscated')
            .toBeGreaterThan(GRAM('29.9'));
        expect(after - before, 'the registrar keeps only its gas').toBeLessThan(GRAM('0.1'));
    }, 120000);

    it('D5 rotation cannot be applied twice, and UpdateSigner proof is registrar-bound', async () => {
        const s = await deployStack({ withResolver: false });
        const attacker = await s.bc.treasury('d5a');
        const k = keyPairFromSeed(Buffer.alloc(32, 11));
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: updateSignerBody(k.publicKey, signSignerRotation(k.secretKey, k.publicKey, s.registrar)) });
        s.bc.now! += 172801;
        expect(exitOrRefusal(await attacker.send({ to: s.registrar, value: GRAM('0.05'), body: applySignerBody() }), s.registrar)).toBe(0);
        const second = await attacker.send({ to: s.registrar, value: GRAM('0.05'), body: applySignerBody() });
        console.log(`\n[D5] second ApplySigner exit=${exitOrRefusal(second, s.registrar)} `
                  + `pendingSigner=${await num(s, 'pendingSigner')}`);
        expect(exitOrRefusal(second, s.registrar)).not.toBe(0);
        // proof signed for a DIFFERENT registrar must not work here
        const k2 = keyPairFromSeed(Buffer.alloc(32, 12));
        const wrong = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: updateSignerBody(k2.publicKey, signSignerRotation(k2.secretKey, k2.publicKey, s.collection)) });
        expect(exitOrRefusal(wrong, s.registrar)).toBe(402);
    }, 120000);
});

// =============================================================================
describe('R13-E · arithmetic corners', () => {
    it('E1 partner ceiling is COMBINED and cannot be exceeded by stacking', async () => {
        const s = await deployStack({ withResolver: false });
        const p = [] as Address[];
        for (let i = 0; i < 5; i++) p.push((await s.bc.treasury('e1p' + i)).address);
        for (let i = 0; i < 4; i++) {
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(p[i], 750) });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
        }
        // a 5th partner, even at 1 bps, breaks either the count or the ceiling
        const fifth = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(p[4], 1) });
        console.log(`\n[E1] 5th partner exit=${exitOrRefusal(fifth, s.registrar)} share=${await num(s, 'partnerShare')}`);
        expect(exitOrRefusal(fifth, s.registrar)).not.toBe(0);
        // raising one of the four past the combined ceiling must fail
        const raise = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(p[0], 751) });
        expect(exitOrRefusal(raise, s.registrar)).not.toBe(0);
    }, 120000);

    it('E2 referral+partner cuts can never exceed the fee (measured at both ceilings)', async () => {
        const s = await deployStack({ withResolver: false });
        const buyer = await s.bc.treasury('e2b');
        const kol = await s.bc.treasury('e2k');
        const p = [] as SandboxContract<TreasuryContract>[];
        for (let i = 0; i < 4; i++) p.push(await s.bc.treasury('e2p' + i));
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        for (const x of p) await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(x.address, 750) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setReferralBpsBody(2000) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setReferrerRateBody(kol.address, 3300) });

        const name = '\u{1F680}\u{1F311}';
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        await commit(s, buyer, nameHash, 41n);
        s.bc.now! += 120;
        const cost = 20000000000n;                 // p2 default 20 GRAM
        const ops = await revealOps(s, name);      // R13-1: per-byte, quoted
        const paid = cost + ops;
        const before = await bal(s);
        const res = await buyer.send({ to: s.registrar, value: paid,
            body: revealBody({ nameHash, salt: 41n, emojiCount: 2, numYears: 1,
                newOwner: buyer.address, referrer: kol.address, name, content,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
        const after = await bal(s);
        const outs = emittedByRegistrar(res, s.registrar);
        const toKol = totalReceived(res, kol.address);
        const toPartners = outs.filter(o => p.some(x => x.address.toString() === o.dest))
                               .reduce((a, b) => a + b.value, 0n);
        console.log(`\n[E2] cost=${g(cost)} kol=${g(toKol)} partners=${g(toPartners)} `
                  + `sum=${g(toKol + toPartners)} (${((Number(toKol + toPartners) / Number(cost)) * 100).toFixed(1)}% of fee) `
                  + `registrar NET=${g(after - before)}  traction=${await num(s, 'traction')}`);
        expect(toKol).toBe(cost * 3300n / 10000n);
        expect(toPartners).toBe(cost * 3000n / 10000n);
        expect(toKol + toPartners).toBeLessThan(cost);
        expect(after - before).toBeGreaterThan(0n);
    }, 120000);

    it('E3 renewal cannot be pushed past the 10-year horizon, and the guard refunds', async () => {
        const s = await deployStack({ withResolver: false });
        const a = await s.bc.treasury('e3a');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const name = '\u{1F680}\u{1F311}';
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        await commit(s, a, nameHash, 51n);
        s.bc.now! += 120;
        await a.send({ to: s.registrar, value: GRAM('80'),
            body: revealBody({ nameHash, salt: 51n, emojiCount: 2, numYears: 5, newOwner: a.address, name, content,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, a.address) }) });
        let expiry = await num(s, 'expiryOf', [nameHash]);
        console.log(`\n[E3] after 5y register expiry=${expiry} (now=${s.bc.now})`);
        // renew 5 more -> exactly 10y, allowed
        let r = await a.send({ to: s.registrar, value: GRAM('60'), body: renewV2Body({ nameHash, numYears: 5 }) });
        console.log(`     +5y exit/refusal=${exitOrRefusal(r, s.registrar)} expiry=${await num(s, 'expiryOf', [nameHash])}`);
        // one more year must be refused AND refunded
        const paid = GRAM('20');
        const before = await bal(s);
        r = await a.send({ to: s.registrar, value: paid, body: renewV2Body({ nameHash, numYears: 1 }) });
        const after = await bal(s);
        const back = totalReceived(r, a.address);
        console.log(`     +1y more reason=${rejectionReason(r, a.address)} refunded=${g(back)} of ${g(paid)} `
                  + `registrar NET=${g(after - before)}`);
        expect(back).toBeGreaterThan(paid - GRAM('0.02'));
        expect(after - before).toBeGreaterThanOrEqual(0n);
        expiry = await num(s, 'expiryOf', [nameHash]);
        expect(expiry).toBeLessThanOrEqual(BigInt(s.bc.now!) + 315360000n);
    }, 120000);
});

// =============================================================================
describe('R13-F · residual surface', () => {
    it('F1 WithdrawFees `to` is now a CROSS-CHECK: a decoy is refused 476, the real one pays', async () => {
        // R17-37 / R18. This pinned the residual: `to` was declared, never
        // loaded (the Fift showed `64 LDU / NIP / LDGRAMS / DROP`), and the money
        // went to `cfg.feeDestination` whatever the operator wrote — on the one
        // op in the contract that moves money.
        //
        // `WithdrawFees` now asserts `msg.to == cfg.feeDestination` and throws
        // ERR_WRONG_FEE_DESTINATION (476) on a mismatch. Same probe, same
        // question — "does naming a decoy get the decoy paid?" — with the answer
        // moved from "no, silently" to "no, loudly, and nothing moves at all".
        const s = await deployStack({ withResolver: false });
        const decoy = await s.bc.treasury('f1decoy');
        const free = await num(s, 'freeBalance');
        const amount = free / 2n;

        const balBefore = await bal(s);
        const bad = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
            body: withdrawFeesBody(amount, decoy.address) });   // admin names `decoy`
        const badOuts = emittedByRegistrar(bad, s.registrar);
        console.log(`\n[F1] naming decoy: exit=${exitOrRefusal(bad, s.registrar)} `
                  + `-> decoy ${g(totalReceived(bad, decoy.address))} `
                  + `-> feeDestination ${g(totalReceived(bad, s.admin.address))} `
                  + `(${badOuts.length} msg: ${badOuts.map(o => '0x' + (o.op >>> 0).toString(16)).join(',')})`);
        expect(exitOrRefusal(bad, s.registrar)).toBe(476);   // ERR_WRONG_FEE_DESTINATION
        expect(totalReceived(bad, decoy.address)).toBe(0n);  // the named address gets nothing
        // NOTHING IS PAID OUT. The only out-message is the throw's bounce (this is
        // an admin-only op, so R8-12's refund-instead-of-throw rule does not apply
        // and a plain `assert` is correct); no payout leaves and the balance does
        // not move by anything like `amount`.
        expect(badOuts.every(o => o.value < GRAM('0.06')), 'no payout was emitted').toBe(true);
        expect(balBefore - (await bal(s)), 'the withdrawal did not happen')
            .toBeLessThan(GRAM('0.06'));

        // the same withdrawal, naming the destination the config actually holds
        const res = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
            body: withdrawFeesBody(amount, s.admin.address) });
        const outs = emittedByRegistrar(res, s.registrar);
        const toDecoy = totalReceived(res, decoy.address);
        const toFeeDest = totalReceived(res, s.admin.address);
        console.log(`     naming feeDestination: withdrew ${g(amount)} -> decoy ${g(toDecoy)}, `
                  + `-> feeDestination ${g(toFeeDest)}  (${outs.length} msg)`);
        expect(exitOrRefusal(res, s.registrar)).toBe(0);
        expect(toDecoy).toBe(0n);
        // it goes to feeDestination (minus the forward fee, which the contract
        // comment says is deliberately the admin's own cost)
        expect(toFeeDest).toBeGreaterThan(amount - GRAM('0.001'));
        expect(toFeeDest).toBeLessThanOrEqual(amount);
    }, 120000);

    it('F2 can a reveal name addr_none as the owner? (hand-built body, control first)', async () => {
        const s = await deployStack({ withResolver: false });
        const buyer = await s.bc.treasury('f2b');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const name = '\u{1F680}\u{1F311}';
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        // R14B1-16: the hand-built body must echo the window the signature
        // committed to — MAX_SIG_WINDOW makes a far-future constant invalid now.
        const until = sigUntil(s.bc);
        const sig = signAttestationV2(nameHash, 2, content, s.signer.secretKey, until, s.registrar,
                                      buyer.address);   // R24-1: bound to the payer
        const build = (owner: Address | null, salt: bigint) => beginCell()
            .storeUint(0x00000011, 32).storeUint(0n, 64)
            .storeUint(nameHash, 256).storeUint(salt, 256)
            .storeUint(2, 16).storeUint(1, 16).storeUint(until, 64)
            .storeRef(beginCell().storeAddress(owner).storeAddress(null).endCell())
            .storeRef(beginCell().storeBuffer(Buffer.from(name, 'utf-8')).endCell())
            .storeRef(content)
            .storeRef(beginCell().storeBuffer(sig, 64).endCell())
            .endCell();

        // (a) CONTROL — the identical hand-built body with a real owner must register
        await commit(s, buyer, nameHash, 1n);
        s.bc.now! += 120;
        const ctrl = await buyer.send({ to: s.registrar, value: GRAM('30'), body: build(buyer.address, 1n) });
        console.log(`\n[F2] control (real owner): exit=${regTx(ctrl, s.registrar)!.exit} `
                  + `registered=${await num(s, 'isRegistered', [nameHash])}`);
        expect(regTx(ctrl, s.registrar)!.exit).toBe(0);
        expect(await num(s, 'isRegistered', [nameHash])).toBe(-1n);

        // (b) the same shape with newOwner = addr_none, on a fresh name
        const n2 = '\u{1F419}\u{1F30D}';
        const h2 = regNameHash(n2); const c2 = uriSuffixCell(n2);
        const until2 = sigUntil(s.bc);
        const sig2 = signAttestationV2(h2, 2, c2, s.signer.secretKey, until2, s.registrar,
                                       buyer.address);   // R24-1: bound to the payer
        const body2 = beginCell()
            .storeUint(0x00000011, 32).storeUint(0n, 64)
            .storeUint(h2, 256).storeUint(2n, 256)
            .storeUint(2, 16).storeUint(1, 16).storeUint(until2, 64)
            .storeRef(beginCell().storeAddress(null).storeAddress(null).endCell())
            .storeRef(beginCell().storeBuffer(Buffer.from(n2, 'utf-8')).endCell())
            .storeRef(c2)
            .storeRef(beginCell().storeBuffer(sig2, 64).endCell())
            .endCell();
        await commit(s, buyer, h2, 2n);
        s.bc.now! += 120;
        const before = await bal(s);
        const res = await buyer.send({ to: s.registrar, value: GRAM('30'), body: body2 });
        const after = await bal(s);
        const t = regTx(res, s.registrar)!;
        console.log(`     addr_none owner: exit=${t.exit} registered=${await num(s, 'isRegistered', [h2])} `
                  + `registrar NET=${g(after - before)} returned=${g(totalReceived(res, buyer.address))}`);
        if (t.exit === 0) console.log('     *** ACCEPTED: an ownerless record was created');
        else console.log(`     rejected at parse (exit ${t.exit}) — addr_none is not a loadable \`address\``);
        expect(await num(s, 'isRegistered', [h2])).toBe(0n);
    }, 120000);

    it('F3 settle at the 0.05 published floor still clears with 3 resolvers + 4 partners at mainnet gas', async () => {
        const s = await deployStack();
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody((await s.bc.treasury('f3r2')).address) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody((await s.bc.treasury('f3r3')).address) });
        for (let i = 0; i < 4; i++)
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
                body: setPartnerBody((await s.bc.treasury('f3p' + i)).address, 750) });
        const nm = '\u{1F680}';
        const nh = regNameHash(nm); const ct = uriSuffixCell(nm);
        await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({ nameHash: nh, emojiCount: 1, numYears: 1,
                startBid: MIN_AUCTION_START_BID, duration: 86400, name: nm, content: ct,
                signature: signAttestationV2(nh, 1, ct, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        const w = await s.bc.treasury('f3w');
        await w.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(nh) });
        s.bc.now! += 86401;
        legacyFees(s.bc);
        const z = await s.bc.treasury('f3z');
        const before = await bal(s);
        const res = await z.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(nh) });
        const after = await bal(s);
        const t = regTx(res, s.registrar)!;
        console.log(`\n[F3] settle exit=${t.exit} gas=${t.gasUsed} (ceiling ${LEGACY_BUDGET(50000000n)}) `
                  + `computeCost=${g(LEGACY_GAS(BigInt(t.gasUsed)))} escrowReleased=150 `
                  + `OUT=${g(emittedTotal(res, s.registrar))} NET=${g(after - before)}`);
        expect(t.exit).toBe(0);
        expect(t.gasUsed).toBeLessThan(125000);
        expect(await num(s, 'isRegistered', [nh])).toBe(-1n);
        expect(await num(s, 'totalEscrowedBids')).toBe(0n);
        // 30% of the hammer must actually have left
        expect(emittedTotal(res, s.registrar)).toBeGreaterThanOrEqual(GRAM('45'));
        expect(after).toBeGreaterThanOrEqual(await num(s, 'totalEscrowedBids'));
    }, 180000);
});

// =============================================================================
// R10-2 asserted `value >= opsBudgetRegister(...) + ADMIN_COMPUTE_BUDGET` BEFORE
// the byte-walk. R12 then took resolverCount to 0, which SHRINKS opsBudgetRegister
// by 3 * SYNC_VALUE — i.e. it shrinks the gas ceiling the admin paths buy. This
// re-derives whether the reduced floor still funds the worst-case walk.
// =============================================================================
describe('R13-G · the R10-2 admin compute budget, re-measured at 0 resolvers', () => {
    for (const resolvers of [0, 3]) {
        it(`G${resolvers} AdminMint/AdminImport at EXACTLY the asserted floor, 108-byte name, ${resolvers} resolvers`, async () => {
            const s = await deployStack({ withResolver: resolvers > 0 });
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
            // R24-4: staging is only half the wiring — the collection must acknowledge.
            await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
            for (let i = 0; i < resolvers; i++) {
                const r = i === 0 ? s.resolver : (await s.bc.treasury('grx' + i)).address;
                await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(r) });
            }
            expect(await num(s, 'resolverCount')).toBe(BigInt(resolvers));
            const owner = (await s.bc.treasury('gown')).address;
            const name = worstCaseCheapName();
            expect(Buffer.from(name, 'utf-8').length).toBe(108);   // R24-3: cap is 110
            const nh = regNameHash(name); const ct = uriSuffixCell(name);
            // R14B1-15: the flat compute term in `opsBudgetRegister` rose
            // 20,000,000 -> 30,000,000. The payout fan-out (~12,400 gas for four
            // partner sends plus the referral send) was never budgeted in it.
            // R20-5b: and the mint term is MINT_VALUE_FUNDED (0.5 since R22-1/R22-2), not
            // MINT_VALUE (0.08) — an ISSUANCE prepays the item's whole ten-year
            // record-rent budget so a stock wallet can write the `wallet` record
            // at its own hardcoded 0.015. `MINT_VALUE` is still what the
            // permissionless AdoptItem REPAIR forwards, which is why the two are
            // separate constants rather than one raise.
            const ops = BigInt(resolvers) * 12000000n + 30000000n + 4n * 2000000n + 500000000n;
            const floor = ops + 300000000n;                 // ADMIN_COMPUTE_BUDGET
            legacyFees(s.bc);

            // one nanoton under the floor must be a CHEAP refusal, not an out-of-gas
            const under = await s.admin.send({ to: s.registrar, value: floor - 1n,
                body: adminMintBody({ nameHash: nh, emojiCount: 6, numYears: 1, owner, name, content: ct,
                    signature: signAttestationV2(nh, 6, ct, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
            const tu = regTx(under, s.registrar)!;

            // exactly the floor must CLEAR the whole walk
            const t0 = await bal(s);
            const at = await s.admin.send({ to: s.registrar, value: floor,
                body: adminMintBody({ nameHash: nh, emojiCount: 6, numYears: 1, owner, name, content: ct,
                    signature: signAttestationV2(nh, 6, ct, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
            const ta = regTx(at, s.registrar)!;
            console.log(`\n[G${resolvers}] ops=${g(ops)} floor=${g(floor)} gasCeiling=${LEGACY_BUDGET(floor)}`);
            console.log(`      under floor: exit=${tu.exit} gas=${tu.gasUsed}  (must be 406, not -14)`);
            console.log(`      at floor   : exit=${ta.exit} gas=${ta.gasUsed} `
                      + `(${((ta.gasUsed / Number(LEGACY_BUDGET(floor))) * 100).toFixed(1)}% of ceiling) `
                      + `registrar NET=${g((await bal(s)) - t0)}`);
            expect(tu.exit).toBe(406);
            expect(ta.exit).toBe(0);
            expect(await num(s, 'isRegistered', [nh])).toBe(-1n);
            expect(ta.gasUsed).toBeLessThan(Number(LEGACY_BUDGET(floor)));
        }, 180000);
    }
});

// =============================================================================
describe('R13-H · can a live lot be double-claimed, stranding the winner? ', () => {
    it('H1 every issuance/term op is refused while a bidded lot is live, so F-1b never fires', async () => {
        const s = await deployStack({ withResolver: false });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const lapsedOwner = await s.bc.treasury('h1o');
        const attacker = await s.bc.treasury('h1a');
        const bidder = await s.bc.treasury('h1b');

        // 1. a real, then fully lapsed, single. AdminImport writes the true expiry.
        const nm = '\u{1F680}';
        const nh = regNameHash(nm); const ct = uriSuffixCell(nm);
        await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminMintBody({ nameHash: nh, emojiCount: 1, numYears: 1, owner: lapsedOwner.address,
                name: nm, content: ct,
                signature: signAttestationV2(nh, 1, ct, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
        s.bc.now! += 31536000 + 7776000 + 10;         // past term + grace
        expect(await num(s, 'isAvailable', [nh])).toBe(-1n);

        // 2. admin drops it as an auction lot; a bidder escrows 150 GRAM
        await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({ nameHash: nh, emojiCount: 1, numYears: 1,
                startBid: MIN_AUCTION_START_BID, duration: 86400, name: nm, content: ct,
                signature: signAttestationV2(nh, 1, ct, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        await bidder.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(nh) });
        expect(await num(s, 'totalEscrowedBids')).toBe(GRAM('150'));

        // 3. every route that could make the name UNAVAILABLE before settle
        const tries: { label: string; run: () => Promise<any> }[] = [
            { label: 'Reveal (public register)', run: async () => {
                await attacker.send({ to: s.registrar, value: GRAM('0.05'),
                    body: commitBody(commitmentHash(nh, 99n, attacker.address)) });
                s.bc.now! += 120;
                return attacker.send({ to: s.registrar, value: GRAM('200'),
                    body: revealBody({ nameHash: nh, salt: 99n, emojiCount: 1, numYears: 1,
                        newOwner: attacker.address, name: nm, content: ct,
                        signature: signAttestationV2(nh, 1, ct, s.signer.secretKey, sigUntil(), s.registrar, attacker.address) }) });
            } },
            { label: 'AdminMint', run: () => s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
                body: adminMintBody({ nameHash: nh, emojiCount: 1, numYears: 0, owner: attacker.address,
                    name: nm, content: ct,
                    signature: signAttestationV2(nh, 1, ct, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) }) },
            { label: 'RenewName (by the lapsed owner)', run: () => lapsedOwner.send({ to: s.registrar,
                value: GRAM('60'), body: renewV2Body({ nameHash: nh, numYears: 1 }) }) },
            { label: 'MakePermanent (by the lapsed owner)', run: () => lapsedOwner.send({ to: s.registrar,
                value: GRAM('1100'), body: makePermanentBody(nh) }) },
            { label: 'CancelAuction (admin, has bids)', run: () => s.admin.send({ to: s.registrar,
                value: GRAM('0.2'), body: cancelAuctionBody(nh) }) },
        ];
        console.log('\n[H1] with a 150-GRAM bid escrowed on a live lot:');
        for (const t of tries) {
            const before = await bal(s);
            const res = await t.run();
            const after = await bal(s);
            const code = exitOrRefusal(res, s.registrar);
            console.log(`      ${t.label.padEnd(36)} -> ${code}  registrar NET=${g(after - before)} `
                      + `escrow=${g(await num(s, 'totalEscrowedBids'))}`);
            expect(code, `${t.label} was NOT refused`).not.toBe(0);
            expect(await num(s, 'totalEscrowedBids')).toBe(GRAM('150'));
        }
        expect(await num(s, 'isPermanent', [nh])).toBe(0n);

        // 4. settle: the winner gets the NAME, not an F-1b abandonment refund
        s.bc.now! += 86401;
        legacyFees(s.bc);
        const res = await attacker.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(nh) });
        console.log(`      settle -> exit=${exitOrRefusal(res, s.registrar)} `
                  + `refund-to-winner=${g(totalReceived(res, bidder.address))} `
                  + `escrow=${g(await num(s, 'totalEscrowedBids'))}`);
        expect(exitOrRefusal(res, s.registrar)).toBe(0);
        expect(totalReceived(res, bidder.address), 'F-1b fired: winner refunded instead of issued').toBe(0n);
        expect(await num(s, 'totalEscrowedBids')).toBe(0n);
        expect(await bal(s)).toBeGreaterThanOrEqual(0n);
    }, 240000);
});

// =============================================================================
describe('R13-I · every tier at its own hardcoded FLOOR, longest legal name', () => {
    it('I1 which tier floors are below the registrar break-even at mainnet gas?', async () => {
        const bases = ['\u{1F680}', '\u{1F311}', '\u{1F419}', '\u{1F30D}', '\u{1F344}', '\u{1F383}'];
        // one unit = e ZWJ e ZWJ e = 18 bytes; n units = 18n bytes (+3 for a trailing VS-16)
        // R24-3: no trailing VS-16. At tier 6 this shape is 6 * 18 = 108 bytes and
        // the VS-16 took it to 111, one over the new MAX_NAME_BYTES of 110.
        const mk = (units: number) => {
            let s = '';
            for (let i = 0; i < units; i++) {
                const b = bases[i % bases.length];
                s += (i ? '' : '') + b + '‍' + b + '‍' + b;
            }
            return s;
        };
        // R15-8 / R18. `FLOORS` used to be the hardcoded [floor, ceiling] band
        // floors. EVERY ONE of them is below its tier's immutable renewal price,
        // so `SetFirstYearPrice` now refuses all five with 475 and the band floor
        // is unreachable for every tier in the table. That is a stronger result
        // than the one this test was written for, so it is pinned here first —
        // and the ledger below then runs at the floor that actually binds.
        const rows: string[] = [];
        for (const tier of [2, 3, 4, 5, 6]) {
            const s = await deployStack({ withResolver: false });
            const buyer = await s.bc.treasury('i1b');
            const kol = await s.bc.treasury('i1k');
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
            // R24-4: staging is only half the wiring — the collection must acknowledge.
            await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
            for (let i = 0; i < 4; i++)
                await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
                    body: setPartnerBody((await s.bc.treasury('i1p' + i)).address, 750) });
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setReferrerRateBody(kol.address, 3300) });
            // (a) the hardcoded BAND floor is refused — the probe this test exists for
            const bandTry = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
                body: setFirstYearPriceBody(tier, BAND_FLOOR[tier]) });
            expect(exitOrRefusal(bandTry, s.registrar),
                `tier ${tier} band floor ${g(BAND_FLOOR[tier])} vs renewal ${g(RENEW_YEAR[tier])}`)
                .toBe(ERR_PRICE_BELOW_RENEWAL);
            // (b) …and the EFFECTIVE floor is accepted, and is what the ledger runs at
            const setOk = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
                body: setFirstYearPriceBody(tier, EFFECTIVE_FLOOR[tier]) });
            expect(exitOrRefusal(setOk, s.registrar)).toBe(0);
            expect(await num(s, 'priceRegister', [tier, 1])).toBe(EFFECTIVE_FLOOR[tier]);
            const name = mk(tier);
            const bytes = Buffer.from(name, 'utf-8').length;
            const nh = regNameHash(name); const ct = uriSuffixCell(name);
            await commit(s, buyer, nh, 66n);
            s.bc.now! += 120;
            legacyFees(s.bc);
            const ops = await revealOps(s, name);
            const before = await bal(s);
            const res = await buyer.send({ to: s.registrar, value: EFFECTIVE_FLOOR[tier] + ops,
                body: revealBody({ nameHash: nh, salt: 66n, emojiCount: tier, numYears: 1,
                    newOwner: buyer.address, referrer: kol.address, name, content: ct,
                    signature: signAttestationV2(nh, tier, ct, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
            const net = (await bal(s)) - before;
            const t = regTx(res, s.registrar)!;
            expect(t.exit).toBe(0);
            expect(await num(s, 'isRegistered', [nh]), `tier ${tier} must be a COMPLETED sale`).toBe(-1n);
            rows.push(`      tier ${tier}  band=${g(BAND_FLOOR[tier])} REFUSED 475  `
                    + `effective=${g(EFFECTIVE_FLOOR[tier])}  name=${bytes}B  gas=${t.gasUsed} `
                    + `(${g(LEGACY_GAS(BigInt(t.gasUsed)))})  NET=${g(net)}` + (net < 0n ? '   <-- LOSS' : ''));
            // BEFORE R13-1 exactly one row was negative: tier 6 at its hardcoded
            // 0.375 floor with a 111-byte name (108 since R24-3 moved the cap). That single row is the whole of
            // R13-1 — the price surface had one square where a completed sale cost
            // the registrar money — and it is now positive like the rest.
            // R15-8 removed the square from the surface entirely by making the
            // band floor unreachable; the ledger assert stands at the floor that
            // replaced it.
            expect(net, `tier ${tier} at its EFFECTIVE FLOOR must not lose money`).toBeGreaterThan(0n);
        }
        console.log('\n[I1] 30% partners + 33% KOL, mainnet gas, each tier at the price floor that ' +
                    'BINDS (R15-8: the band floor is below the renewal price in every tier, so all ' +
                    'five are refused 475):');
        for (const r of rows) console.log(r);
    }, 300000);
});
