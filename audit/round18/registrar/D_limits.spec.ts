// R18-D — LIMITS, RESERVES AND LOCKS: D1 (NAMES_SOFT_CAP), D2 (rent reserves),
// D3 (LockImports / LockPrices preconditions), D4 (policy sentinel), D5 (commit
// window), D6 (genesis adminTimelock), D7 (import syncNonce), D8 (price
// inversion), D9 (the uint32 expiry horizon).
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, contractAddress } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    deployStack, Stack, GRAM, YEAR, GRACE, ERR, exitOf, refusal, getInt, balanceOf,
    totalReceived, regNameHash, uriSuffixCell, signAttestationV2, ATT_PURPOSE, sigUntil,
    genName, genSingle, readRoot, REG_CODE, MIN_STORAGE, RENT_RESERVE_PER_NAME,
    NAMES_SOFT_CAP,
} from './_r18r';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    commitBody, commitmentHash, revealBody, renewV2Body, adminMintBody, adminImportBody,
    lockImportsBody, lockPricesBody, setNormalizationPolicyBody, setCommitTimingBody,
    setAdminTimelockBody, setFirstYearPriceBody, withdrawFeesBody, RegV4Op,
} from '../../../wrappers/EmojiRegistrarV4';
import { keyPairFromSeed } from '@ton/crypto';
import { accountState, rentPerYear } from '../../round17/gas/_g17';
import { MAX_TOTAL_TERM_Y, RENT_PIN_MARGIN } from '../item/_r18';

/**
 * R22-4. The longest legal name, distinct per `i`: three tag-sequence flags
 * (84 raw bytes, 3 units) plus one couple-ZWJ sequence (27 bytes, 1 unit) = 111
 * raw bytes = `MAX_NAME_BYTES`, in 4 of the 7 units `MAX_EMOJI_COUNT` allows.
 * Only three tag flags exist in RGI, so the variety comes from the tail.
 */
function longestName(i: number): string {
    const flag = (t: string) => '\u{1F3F4}'
        + [...t].map(c => String.fromCodePoint(0xE0000 + c.codePointAt(0)!)).join('') + '\u{E007F}';
    const flags = flag('gbeng') + flag('gbsct') + flag('gbwls');
    const tails = [
        '\u{1F469}\u{200D}\u{2764}\u{FE0F}\u{200D}\u{1F48B}\u{200D}\u{1F468}',
        '\u{1F469}\u{200D}\u{2764}\u{FE0F}\u{200D}\u{1F48B}\u{200D}\u{1F469}',
        '\u{1F468}\u{200D}\u{2764}\u{FE0F}\u{200D}\u{1F48B}\u{200D}\u{1F468}',
        '\u{1F9D1}\u{200D}\u{2764}\u{FE0F}\u{200D}\u{1F48B}\u{200D}\u{1F9D1}',
        '\u{1F468}\u{200D}\u{2764}\u{FE0F}\u{200D}\u{1F48B}\u{200D}\u{1F469}',
        '\u{1F9D1}\u{200D}\u{2764}\u{FE0F}\u{200D}\u{1F48B}\u{200D}\u{1F468}',
    ];
    return flags + tails[i % tails.length];
}

/** One real commit + reveal, for the rent measurements below. */
async function regOne(s: Stack, buyer: any, name: string, units: number, salt: bigint) {
    const h = regNameHash(name), content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
                       body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now = (s.bc.now as number) + 120;
    const until = sigUntil(s.bc);
    const r = await buyer.send({ to: s.registrar, value: GRAM('30'), body: revealBody({
        nameHash: h, salt, emojiCount: units, numYears: 1, sigValidUntil: until,
        newOwner: buyer.address, name, content,
        signature: signAttestationV2(h, units, content, s.signer.secretKey, until, s.registrar, buyer.address),
    }) });
    expect(exitOf(r, s.registrar), `reveal of a ${units}-unit name`).toBe(0);
}

// ===========================================================================
// D1 — NAMES_SOFT_CAP
// ===========================================================================
describe('D1 — the capacity wall is a refusal, not an action-phase failure (R17-5)', () => {
    /**
     * Reaching 32,000 real names would take ~32,000 transactions. The cap is a
     * comparison against `st.totalNames`, so the honest short-cut is to deploy a
     * registrar whose c4 already SAYS 32,000 — the same field the contract reads,
     * written by the same builder, with the maps left empty. Nothing about the
     * guard depends on the maps being populated.
     */
    async function atCap(totalNames: number) {
        const s = await deployStack();
        const root = await readRoot(s.bc, s.registrar);
        const src = root.c4.beginParse();
        const head = src.loadBits(267 + 2 + 32 * 4);
        const config = src.loadRef();
        const hasAuctions = src.loadBit();
        const aux = src.loadRef();
        src.loadUint(32);                                   // totalNames (replaced)
        const rest = src.loadBits(128 + 32 + 32 + 64 + 32); // revenue..liveLots
        const namesBit = src.loadBit();
        const data = beginCell().storeBits(head).storeRef(config).storeBit(hasAuctions)
            .storeRef(aux).storeUint(totalNames, 32).storeBits(rest).storeBit(namesBit).endCell();
        const addr = contractAddress(0, { code: REG_CODE(), data });
        await s.bc.setShardAccount(addr, (await import('@ton/sandbox')).createShardAccount({
            address: addr, code: REG_CODE(), data, balance: GRAM('50000'), workchain: 0 }));
        return { s, addr };
    }

    it('Commit at the cap is a 434 refund, not exit 0 / actionCode 50 / no message', async () => {
        const { s, addr } = await atCap(NAMES_SOFT_CAP);
        const alice = await s.bc.treasury('d1alice');
        const before = await balanceOf(s.bc, alice.address);
        const r = await s.bc.sendMessage(internal({
            from: alice.address, to: addr, value: GRAM('0.1'), bounce: false,
            body: commitBody(commitmentHash(1n, 2n, alice.address)) }));
        expect(refusal(r, addr)).toBe(ERR.nameUnavailable);
        const after = await balanceOf(s.bc, alice.address);
        expect(before - after, 'committer must not lose the deposit').toBeLessThan(GRAM('0.01'));
    });

    it('isAvailable() is honest at the cap for a name the registry has never seen', async () => {
        const { s, addr } = await atCap(NAMES_SOFT_CAP);
        const h = regNameHash(genName(1));
        expect(await getInt(s.bc, addr, 'isAvailable', [{ type: 'int', value: h } as any])).toBe(0n);
        const { s: s2, addr: a2 } = await atCap(NAMES_SOFT_CAP - 1);
        expect(await getInt(s2.bc, a2, 'isAvailable', [{ type: 'int', value: h } as any])).toBe(-1n);
    });

    it('AdminMint and AdminImport refuse a NEW name at the cap (434)', async () => {
        const { s, addr } = await atCap(NAMES_SOFT_CAP);
        const name = genSingle(2);
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const until = sigUntil(s.bc);
        const m = await s.admin.send({ to: addr, value: GRAM('0.5'), body: adminMintBody({
            nameHash: h, emojiCount: 1, numYears: 1, sigValidUntil: until, owner: s.admin.address,
            name, content,
            signature: signAttestationV2(h, 1, content, s.signer.secretKey, until, addr, s.admin.address, 0n, ATT_PURPOSE.adminMint),
        }) });
        expect(exitOf(m, addr)).toBe(ERR.nameUnavailable);

        const i = await s.admin.send({ to: addr, value: GRAM('0.5'), body: adminImportBody({
            nameHash: h, emojiCount: 1, expiresAt: (s.bc.now as number) + YEAR, isPermanent: false,
            isReserved: false, syncNonce: 1, sigValidUntil: until, owner: s.admin.address,
            name, content,
            signature: signAttestationV2(h, 1, content, s.signer.secretKey, until, addr, s.admin.address, 0n, ATT_PURPOSE.adminImport),
        }) });
        expect(exitOf(i, addr)).toBe(ERR.nameUnavailable);
    });

    it('OVER-FIX CONTROL: one name below the cap, everything works normally', async () => {
        const { s, addr } = await atCap(NAMES_SOFT_CAP - 1);
        const alice = await s.bc.treasury('d1ok');
        const name = genName(9);
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const c = await alice.send({ to: addr, value: GRAM('0.1'),
                                     body: commitBody(commitmentHash(h, 4n, alice.address)) });
        expect(exitOf(c, addr)).toBe(0);
        s.bc.now = (s.bc.now as number) + 120;
        const until = sigUntil(s.bc);
        const r = await alice.send({ to: addr, value: GRAM('30'), body: revealBody({
            nameHash: h, salt: 4n, emojiCount: 2, numYears: 1, sigValidUntil: until,
            newOwner: alice.address, name, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, until, addr, alice.address),
        }) });
        expect(exitOf(r, addr)).toBe(0);
    });
});

// ===========================================================================
// D2 — the reserve constants
// ===========================================================================
describe('D2 — rent reserves re-sized against the pessimistic param-18 row (R17-10)', () => {
    it('freeBalance() reserves MIN_STORAGE 0.15 and RENT_RESERVE_PER_NAME per name, exactly', async () => {
        const s = await deployStack();
        const bal = await balanceOf(s.bc, s.registrar);
        const free = await getInt(s.bc, s.registrar, 'freeBalance');
        expect(bal - free).toBe(MIN_STORAGE);          // 0 names, 0 lots, 0 resolvers

        // register one name and watch the per-name term appear
        const alice = await s.bc.treasury('d2alice');
        const name = genName(11);
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
                           body: commitBody(commitmentHash(h, 6n, alice.address)) });
        s.bc.now = (s.bc.now as number) + 120;
        const until = sigUntil(s.bc);
        await alice.send({ to: s.registrar, value: GRAM('30'), body: revealBody({
            nameHash: h, salt: 6n, emojiCount: 2, numYears: 1, sigValidUntil: until,
            newOwner: alice.address, name, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, until, s.registrar, alice.address),
        }) });
        const bal2 = await balanceOf(s.bc, s.registrar);
        const free2 = await getInt(s.bc, s.registrar, 'freeBalance');
        expect(bal2 - free2).toBe(MIN_STORAGE + RENT_RESERVE_PER_NAME);
    });

    it('a 10-year term is funded on the WORSE param-18 row — MEASURED, not quoted', async () => {
        // R22-3. THIS ASSERTED A CONSTANT AGAINST A LITERAL, WHICH IS NOT A PIN.
        //
        // It used to read `expect(RENT_RESERVE_PER_NAME).toBeGreaterThanOrEqual(
        // 10n * 770_000n)` — 0.00077 being R17-10's measured per-name rent on the
        // pessimistic row. Both sides were constants, so the assertion could not
        // fail for the reason it exists: if a registrar change made a `names`
        // entry cost MORE, 0.00077 would still be 0.00077 and this would still be
        // green. That is precisely how ITEM_FULL_RENT went stale twice (R22-1).
        //
        // The per-name cost is now DIFFERENCED off real registrations, so the
        // yardstick moves when the registry's per-name footprint moves. And it is
        // differenced off the LONGEST LEGAL NAMES, because the registry is
        // permissionless and the reserve has to hold for a registry of nothing
        // but those: a 111-byte name costs 611 bits of `names` entry against a
        // 2-emoji name's 295, i.e. 0.000765 GRAM/yr against 0.000613. R17-10's
        // 0.00077 was that number; 0.008 was exactly 10 x it, a ten-year term
        // with a 3.1% margin, which R22-4 took to 0.010.
        const s = await deployStack();
        const alice = await s.bc.treasury('d2rent');
        const N = 6;
        // settle the hashmap first so the differenced marginal is asymptotic
        // rather than a measurement of one tree restructuring
        for (let i = 0; i < 8; i++) await regOne(s, alice, genName(40 + i), 2, 800n + BigInt(i));
        const before = await accountState(s.bc, s.registrar);
        for (let i = 0; i < N; i++) await regOne(s, alice, longestName(i), 4, 700n + BigInt(i));
        const after = await accountState(s.bc, s.registrar);
        // pessimistic param-18 row, the one R17-10 sized against
        const perName = rentPerYear(after.cells - before.cells, after.bits - before.bits,
                                    { bit: 1n, cell: 500n }) / BigInt(N);
        const years = Number(RENT_RESERVE_PER_NAME) / Number(perName);
        const need = MAX_TOTAL_TERM_Y * RENT_PIN_MARGIN;
        console.log(`\n  registrar ${before.cells}c/${before.bits}b -> ${after.cells}c/${after.bits}b `
            + `over ${N} registrations of the LONGEST legal name (111 raw bytes, 4 units)`);
        console.log(`  per name: ${((after.cells - before.cells) / N).toFixed(3)} cells / `
            + `${((after.bits - before.bits) / N).toFixed(1)} bits = `
            + `${(Number(perName) / 1e9).toFixed(9)} GRAM/yr on the pessimistic row`);
        console.log(`  (R17-10 measured 0.00077 and set the reserve to exactly 10x it)`);
        console.log(`  RENT_RESERVE_PER_NAME ${Number(RENT_RESERVE_PER_NAME) / 1e9} funds ${years.toFixed(2)} years `
            + `against a 10-year term — ${((years / 10 - 1) * 100).toFixed(1)}% margin, pin needs ${need.toFixed(2)} y`);
        expect(years,
            `RENT_RESERVE_PER_NAME (${Number(RENT_RESERVE_PER_NAME) / 1e9}) no longer funds `
            + `${need} years of a name's rent: the LONGEST legal name now costs `
            + `${Number(perName) / 1e9} GRAM/yr on the pessimistic param-18 row (the registrar's `
            + `per-name footprint grew), so the pin minimum is `
            + `${(Number(perName) * need / 1e9).toFixed(9)}. Re-measure and raise the reserve — a `
            + `registrar that runs out FREEZES, and a frozen registrar cannot be topped up.`)
            .toBeGreaterThanOrEqual(need);
        // and the old value did NOT fund it, on the number R17-10 actually measured
        expect(1_600_000n * 100n / 770_000n).toBe(207n);
    });

    it('R22-3 — MIN_STORAGE still buys the n=0 runway its comment claims', async () => {
        // The other half of R17-10's reserve, and the half nothing measured. The
        // constant's comment says "0.15 GRAM buys 1.13 years of the n=0 row on its
        // own" — a claim about the EMPTY registrar's account state, which every
        // round since has grown. Asserted loosely (a year of runway at n=0, where
        // the operator can top up trivially and `freeBalance` is the real guard),
        // but asserted, and printed so the drift is visible round to round.
        const s = await deployStack();
        const st = await accountState(s.bc, s.registrar);
        const perYear = rentPerYear(st.cells, st.bits, { bit: 1n, cell: 500n });
        const years = Number(MIN_STORAGE) / Number(perYear);
        console.log(`\n  empty wired registrar: ${st.cells} cells / ${st.bits} bits `
            + `= ${(Number(perYear) / 1e9).toFixed(9)} GRAM/yr (pessimistic row)`);
        console.log(`  MIN_STORAGE ${Number(MIN_STORAGE) / 1e9} buys ${years.toFixed(3)} y at n=0 `
            + `(R17-10's comment claims 1.13 y)`);
        expect(years, `MIN_STORAGE no longer buys a year of n=0 runway — the registrar's own `
            + `code/state grew. Re-measure and raise it, and re-check the n=32,000 case that `
            + `RENT_RESERVE_PER_NAME carries.`).toBeGreaterThanOrEqual(1.0);
    });

    it('OVER-FIX CONTROL: a withdrawal of exactly freeBalance() still succeeds', async () => {
        const s = await deployStack();
        const free = await getInt(s.bc, s.registrar, 'freeBalance');
        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
            body: withdrawFeesBody(free, s.admin.address) });
        expect(exitOf(r, s.registrar)).toBe(0);
        expect(await balanceOf(s.bc, s.registrar)).toBeGreaterThanOrEqual(MIN_STORAGE);
    });
});

// ===========================================================================
// D3 / D4 — lock preconditions and the policy sentinel
// ===========================================================================
describe('D3 — LockImports and LockPrices have preconditions (R17-26)', () => {
    it('LockImports on an EMPTY registry is refused (407), and works once a name exists', async () => {
        const s = await deployStack();
        const early = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: lockImportsBody() });
        expect(exitOf(early, s.registrar)).toBe(ERR.nameNotFound);
        expect(await getInt(s.bc, s.registrar, 'importsLocked')).toBe(0n);

        // AdminImport is still open, which is the point — it is the escape hatch
        const name = genSingle(3);
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const until = sigUntil(s.bc);
        const imp = await s.admin.send({ to: s.registrar, value: GRAM('0.5'), body: adminImportBody({
            nameHash: h, emojiCount: 1, expiresAt: (s.bc.now as number) + YEAR, isPermanent: false,
            isReserved: false, syncNonce: 3, sigValidUntil: until, owner: s.admin.address, name, content,
            signature: signAttestationV2(h, 1, content, s.signer.secretKey, until, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport),
        }) });
        expect(exitOf(imp, s.registrar)).toBe(0);

        const late = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: lockImportsBody() });
        expect(exitOf(late, s.registrar)).toBe(0);
        expect(await getInt(s.bc, s.registrar, 'importsLocked')).toBe(-1n);
    });

    it('LockPrices refuses to freeze an out-of-band price table (410) and accepts the shipped one', async () => {
        const s = await deployStack();
        // the shipped defaults are lockable
        const ok = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: lockPricesBody() });
        expect(exitOf(ok, s.registrar)).toBe(0);
        expect(await getInt(s.bc, s.registrar, 'pricesLocked')).toBe(-1n);

        // a genesis table below the tier's own renewal price cannot be frozen
        const s2 = await deployStack();
        const bad = registrarV2StorageCell({
            admin: s2.admin.address,
            config: { feeDestination: s2.admin.address, signerPublicKey: s2.signer.publicKey,
                      nftCollection: null,
                      prices: { ...DEFAULT_PRICES, p2: GRAM('5') },      // FLOOR_2, under RENEW_2 = 10
                      commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
                      referralBps: 500, partners: [] },
            resolvers: [],
        });
        const addr = contractAddress(0, { code: REG_CODE(), data: bad });
        await s2.bc.sendMessage(internal({ from: s2.admin.address, to: addr, value: GRAM('50'),
            body: beginCell().endCell(), stateInit: { code: REG_CODE(), data: bad } }));
        const r = await s2.admin.send({ to: addr, value: GRAM('0.2'), body: lockPricesBody() });
        expect(exitOf(r, addr)).toBe(ERR.badPriceBound);
        expect(await getInt(s2.bc, addr, 'pricesLocked')).toBe(0n);
    });
});

describe('D4 — the normalization policy sentinel cannot be written back (R17-27)', () => {
    it('SetNormalizationPolicy(0) is 466; a real hash still writes', async () => {
        const s = await deployStack();
        const ok = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNormalizationPolicyBody(0xfeedn) });
        expect(exitOf(ok, s.registrar)).toBe(0);
        const zero = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNormalizationPolicyBody(0n) });
        expect(exitOf(zero, s.registrar)).toBe(ERR.badPolicyHash);
        const pol = await s.bc.runGetMethod(s.registrar, 'normalizationPolicy');
        expect(pol.stackReader.readBigNumber()).toBe(0xfeedn);
    });
});

// ===========================================================================
// D5 — the derived commit window
// ===========================================================================
describe('D5 — SetCommitTiming bounds the DERIVED window (R17-25)', () => {
    it('(3599, 3600) — a two-second reveal window — is refused 416', async () => {
        const s = await deployStack();
        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setCommitTimingBody(3599, 3600) });
        expect(exitOf(r, s.registrar)).toBe(ERR.badCommitTiming);
        const t = await s.bc.runGetMethod(s.registrar, 'commitTiming');
        expect(t.stackReader.readNumber()).toBe(DEFAULT_COMMIT_MIN_DELAY);
    });

    it('OVER-FIX CONTROL: every sensible setting is still accepted', async () => {
        const s = await deployStack();
        // maxAge has its own 3,600 s floor, so every pair here is >= that.
        for (const [lo, hi] of [[60, 3600], [60, 604800], [3600, 604800], [600, 7200], [2400, 3600]]) {
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
                body: setCommitTimingBody(lo, hi) });
            expect(exitOf(r, s.registrar), `(${lo}, ${hi})`).toBe(0);
        }
        // exactly at the 900 s floor
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setCommitTimingBody(2700, 3600) }), s.registrar)).toBe(0);
        // one second under it
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setCommitTimingBody(2701, 3600) }), s.registrar)).toBe(ERR.badCommitTiming);
    });
});

// ===========================================================================
// D6 — genesis adminTimelock
// ===========================================================================
describe('D6 — genesis adminTimelock is bounded (R17-11)', () => {
    it('the deploy wrapper REFUSES to write one above the setter ceiling', async () => {
        const s = await deployStack();
        expect(() => registrarV2StorageCell({
            admin: s.admin.address, adminTimelock: 4_000_000_000,
            config: { feeDestination: s.admin.address, signerPublicKey: s.signer.publicKey,
                      nftCollection: null, prices: DEFAULT_PRICES,
                      commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
                      referralBps: 500, partners: [] },
            resolvers: [],
        })).toThrow(/R17-11/);
        // and the ceiling itself is fine
        expect(() => registrarV2StorageCell({
            admin: s.admin.address, adminTimelock: 2592000,
            config: { feeDestination: s.admin.address, signerPublicKey: s.signer.publicKey,
                      nftCollection: null, prices: DEFAULT_PRICES,
                      commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
                      referralBps: 500, partners: [] },
            resolvers: [],
        })).not.toThrow();
    });

    it('a contract deployed with a raw over-ceiling timelock answers 421, not exit 5', async () => {
        // Built by hand, because the wrapper now refuses — this is the case for a
        // deployment produced by something other than the shipped tooling.
        const s = await deployStack();
        const good = registrarV2StorageCell({
            admin: s.admin.address,
            config: { feeDestination: s.admin.address, signerPublicKey: s.signer.publicKey,
                      nftCollection: null, prices: DEFAULT_PRICES,
                      commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
                      referralBps: 500, partners: [] },
            resolvers: [],
        });
        const src = good.beginParse();
        const head = src.loadBits(267 + 2 + 32);      // admin, pendingAdmin, pendingAdminAt
        src.loadUint(32);                             // adminTimelock (replaced)
        const tail = src.loadBits(src.remainingBits);
        const b = beginCell().storeBits(head).storeUint(4_000_000_000, 32).storeBits(tail);
        for (const r of good.refs) b.storeRef(r);
        const data = b.endCell();
        const addr = contractAddress(0, { code: REG_CODE(), data });
        await s.bc.sendMessage(internal({ from: s.admin.address, to: addr, value: GRAM('50'),
            body: beginCell().endCell(), stateInit: { code: REG_CODE(), data } }));
        expect(await getInt(s.bc, addr, 'adminTimelock')).toBe(4_000_000_000n);
        const r = await s.admin.send({ to: addr, value: GRAM('0.2'), body: setAdminTimelockBody(172800) });
        expect(exitOf(r, addr), 'was an uncatalogued exit 5').toBe(ERR.badAdminTimelock);
    });
});

// ===========================================================================
// D7 — AdminImport.syncNonce
// ===========================================================================
describe('D7 — the import nonce is bounded (R15-1, the only reachable overflow)', () => {
    async function importWith(s: Stack, i: number, nonce: number) {
        const name = genSingle(20 + i);
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const until = sigUntil(s.bc);
        return { h, r: await s.admin.send({ to: s.registrar, value: GRAM('0.5'), body: adminImportBody({
            nameHash: h, emojiCount: 1, expiresAt: (s.bc.now as number) + YEAR, isPermanent: false,
            isReserved: false, syncNonce: nonce, sigValidUntil: until, owner: s.admin.address, name, content,
            signature: signAttestationV2(h, 1, content, s.signer.secretKey, until, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport),
        }) }) };
    }

    it('0xFFFFFFFF is 474; a realistic history (1..1,000,000) still imports', async () => {
        const s = await deployStack();
        const bad = await importWith(s, 1, 0xFFFFFFFF);
        expect(exitOf(bad.r, s.registrar)).toBe(ERR.badSyncNonce);
        const realistic = [0, 1, 7, 1_000_000];
        for (let k = 0; k < realistic.length; k++) {
            const ok = await importWith(s, 10 + k, realistic[k]);
            expect(exitOf(ok.r, s.registrar), `nonce ${realistic[k]}`).toBe(0);
        }
        const over = await importWith(s, 2, 1_000_001);
        expect(exitOf(over.r, s.registrar)).toBe(ERR.badSyncNonce);
    });
});

// ===========================================================================
// D8 — first-year price vs the immutable renewal
// ===========================================================================
describe('D8 — a tier price may not sit below its own renewal (R15-8)', () => {
    it('tier 2 at 5 GRAM (the band floor) is 475; 10 GRAM (RENEW_2) is accepted', async () => {
        const s = await deployStack();
        const low = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setFirstYearPriceBody(2, GRAM('5')) });
        expect(exitOf(low, s.registrar)).toBe(ERR.priceBelowRenewal);
        const at = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setFirstYearPriceBody(2, GRAM('10')) });
        expect(exitOf(at, s.registrar)).toBe(0);
        expect(await getInt(s.bc, s.registrar, 'priceRegister',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).toBe(GRAM('10'));
        // and the 1-year register price can no longer be under the 1-year renewal
        const reg1 = await getInt(s.bc, s.registrar, 'priceRegister',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any]);
        const ren1 = await getInt(s.bc, s.registrar, 'priceRenew',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any]);
        expect(reg1).toBeGreaterThanOrEqual(ren1);
    });

    it('OVER-FIX CONTROL: every tier can still move within [renewal, ceiling]', async () => {
        const s = await deployStack();
        const cases: [number, string][] = [[2, '80'], [3, '7.5'], [4, '3'], [5, '1.5'], [6, '0.75'], [7, '6']];
        for (const [tier, price] of cases) {
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
                body: setFirstYearPriceBody(tier, GRAM(price)) });
            expect(exitOf(r, s.registrar), `tier ${tier} @ ${price}`).toBe(0);
        }
    });
});

// ===========================================================================
// D9 — the uint32 expiry horizon
// ===========================================================================
describe('D9 — the 2106 horizon is a named refusal, not exit 5 (R15-9)', () => {
    it('a paid renewal past 0xFFFFFFFE refunds 473', async () => {
        const s = await deployStack({ now: 1800000000 });
        const alice = await s.bc.treasury('d9alice');
        const name = genName(13);
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
                           body: commitBody(commitmentHash(h, 8n, alice.address)) });
        s.bc.now = (s.bc.now as number) + 120;
        const until = sigUntil(s.bc);
        const reg = await alice.send({ to: s.registrar, value: GRAM('30'), body: revealBody({
            nameHash: h, salt: 8n, emojiCount: 2, numYears: 1, sigValidUntil: until,
            newOwner: alice.address, name, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, until, s.registrar, alice.address),
        }) });
        expect(exitOf(reg, s.registrar)).toBe(0);

        // jump to R15-9's measured clock: 4,137,287,296. rec.expiresAt is far in
        // the past by then, so renew from the ceiling instead — set the clock so
        // that expiresAt + 5*YEAR crosses 0xFFFFFFFE while staying inside
        // MAX_TOTAL_TERM of `now`.
        const expiry = Number(await getInt(s.bc, s.registrar, 'expiryOf', [{ type: 'int', value: h } as any]));
        // renew repeatedly to push expiresAt up to the horizon's neighbourhood
        let now = s.bc.now as number;
        for (let i = 0; i < 40; i++) {
            const e = Number(await getInt(s.bc, s.registrar, 'expiryOf', [{ type: 'int', value: h } as any]));
            if (e + 5 * YEAR > 0xFFFFFFFE) break;
            now = Math.max(now, e - 5 * YEAR + 1);
            s.bc.now = now;
            const rr = await alice.send({ to: s.registrar, value: GRAM('60'),
                body: renewV2Body({ nameHash: h, numYears: 5 }) });
            if (exitOf(rr, s.registrar) !== 0) break;
        }
        const near = Number(await getInt(s.bc, s.registrar, 'expiryOf', [{ type: 'int', value: h } as any]));
        expect(near + 5 * YEAR).toBeGreaterThan(0xFFFFFFFE);

        s.bc.now = Math.max(s.bc.now as number, near - 5 * YEAR + 1);
        const before = await balanceOf(s.bc, alice.address);
        const over = await s.bc.sendMessage(internal({
            from: alice.address, to: s.registrar, value: GRAM('60'), bounce: false,
            body: renewV2Body({ nameHash: h, numYears: 5 }) }));
        expect(refusal(over, s.registrar), 'was a bare exit 5').toBe(ERR.expiryOverflow);
        const after = await balanceOf(s.bc, alice.address);
        expect(before - after, 'the 50 GRAM payment must come back').toBeLessThan(GRAM('0.05'));
    }, 300_000);
});
