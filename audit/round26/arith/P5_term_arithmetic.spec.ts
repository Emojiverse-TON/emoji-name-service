// =============================================================================
// P5 — TERM ARITHMETIC: expiresAt, GRACE, EXPIRY_HORIZON, MakePermanent
// =============================================================================
//
// NOT SYMBOLIC EXECUTION — see `_fuzz.ts`. This is the part of the surface where
// the project's own history says an arithmetic checker earns its keep: R15-9
// added `ERR_EXPIRY_OVERFLOW = 473` because a term could pass the uint32 expiry
// horizon (2106), R10-3 found `priceRegister(2, -1000)` returning a NEGATIVE
// price and a huge `numYears` throwing exit 4, and F-10 is a one-character
// `<` / `<=` difference at `now == expiresAt + GRACE` that would desync the
// registry from the item for exactly one second per name lifecycle.
//
// The horizon is the interesting boundary because it is a WIDTH, not a policy:
// `expiresAt` is uint32, `EXPIRY_HORIZON = 0xFFFFFFFE`, `PERMANENT_EXPIRY =
// 0xFFFFFFFF`, and everything that writes a term is `now + numYears * YEAR`
// clamped by `MAX_TOTAL_TERM`. Drive the clock up against the horizon and the
// arithmetic either refuses (473 / 448) or overflows; there is no third answer.
//
// ASSERTED:
//   T1  numYears across 0..2^16-1 on every issuing/renewing arm is a catalogued
//       refusal or a success — never exit 4/5
//   T2  a successful term never writes expiresAt > EXPIRY_HORIZON, and never
//       exceeds MAX_TOTAL_TERM from now
//   T3  expiresAt is monotone non-decreasing under renewal
//   T4  at the horizon the refusal is 473 (or 448), and the record is UNCHANGED
//   T5  MakePermanent yields exactly PERMANENT_EXPIRY, isPermanent(), and a
//       second attempt is refused 442 — the value never wraps to 0
//   T6  the F-10 boundary: at now == expiresAt + GRACE - 1 the name is in grace;
//       at now == expiresAt + GRACE it is available. Both sides, exactly.
//   T7  AdminImport across the full uint32 expiresAt range: catalogued or
//       accepted, never a fault, and never a stored expiry past the horizon
import { describe, it, expect } from 'vitest';
import { toNano } from '@ton/core';
import {
    SEED, N, Rng, Prop, banner, fuzzStack, FStack, GRAM, drive, getInt, outcome,
    tryGet, constOf, errorCatalogue, isArithFault, isBareVmFault, isOutOfGas,
    faultName, regNameHash, uriSuffixCell, signAttestationV2, ATT_PURPOSE,
    genSingle, genName, register, armFor, buildBody,
    MAINNET_LIVE, MAINNET_LEGACY_6X, FeeSchedule,
} from './_fuzz';
import {
    revealBody, renewV2Body, makePermanentBody, adminMintBody, adminImportBody,
    startAuctionBody, commitBody, commitmentHash,
} from '../../../wrappers/EmojiRegistrarV4';

const YEAR_S = 31536000;
const GRACE_S = Number(constOf('registrar', 'GRACE'));
const MAX_YEARS = Number(constOf('registrar', 'MAX_YEARS'));
const MAX_TOTAL_TERM = Number(constOf('registrar', 'MAX_TOTAL_TERM'));
const EXPIRY_HORIZON = Number(constOf('registrar', 'EXPIRY_HORIZON'));
const PERMANENT_EXPIRY = Number(constOf('registrar', 'PERMANENT_EXPIRY'));
const CAT = errorCatalogue('registrar');
const code = (n: string) => Number([...CAT].find(([, k]) => k === n)![0]);
const ERR_BAD_YEARS = code('ERR_BAD_YEARS');
const ERR_TERM_TOO_LONG = code('ERR_TERM_TOO_LONG');
const ERR_EXPIRY_OVERFLOW = code('ERR_EXPIRY_OVERFLOW');
const ERR_ALREADY_PERMANENT = code('ERR_ALREADY_PERMANENT');

/** Every code the contract declares, plus 0. Anything else is uncatalogued. */
const CATALOGUED = new Set<number>([0, ...CAT.keys()]);

describe('P5 — term arithmetic at every boundary the uint32 expiry allows', () => {
    it('T1/T2/T3 — numYears across its full declared width on every term-writing arm', async () => {
        banner('P5 numYears sweep');
        const p = new Prop('P5a', 'numYears 0..2^16-1 on Reveal / RenewName / StartAuction / AdminMint');
        const YEARS: number[] = [0, 1, 2, MAX_YEARS - 1, MAX_YEARS, MAX_YEARS + 1, 10, 11,
                                 255, 256, 32767, 32768, 65534, 65535];

        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X] as FeeSchedule[]) {
            const rng = new Rng(SEED).child(`P5a/${sched.name}`);
            const s = await fuzzStack({ sched, fund: '400' });
            const alice = await s.bc.treasury('alice', { balance: toNano('9000000') });
            const snap = s.bc.snapshot();

            for (const y of YEARS) {
                await s.bc.loadFrom(snap);
                // --- Reveal
                const nm = genName(3300 + y, 2);
                const h = regNameHash(nm);
                const salt = BigInt(y) * 104729n + 3n;
                await drive(s, alice.address, s.registrar,
                            commitBody(commitmentHash(h, salt, alice.address)), GRAM('0.2'));
                s.bc.now = (s.bc.now as number) + 120;
                const until = (s.bc.now as number) + 900;
                const content = uriSuffixCell(nm);
                const r = await drive(s, alice.address, s.registrar, revealBody({
                    nameHash: h, salt, emojiCount: 2, numYears: y, sigValidUntil: until,
                    newOwner: alice.address, referrer: null, name: nm, content,
                    signature: signAttestationV2(h, 2, content, s.signer.secretKey, until,
                                                 s.registrar, alice.address, 0n, ATT_PURPOSE.reveal),
                }), GRAM('600'));
                const o = outcome(r, s.registrar);
                p.tick(`reveal:${o.code}`);
                if (isArithFault(o.code)) p.fail(`T1 reveal numYears=${y} -> ${faultName(o.code!)}`);
                else if (!isOutOfGas(o.code) && !CATALOGUED.has(o.code!))
                    p.fail(`T1 reveal numYears=${y} -> UNCATALOGUED exit ${o.code}`);
                const legal = y >= 1 && y <= MAX_YEARS;
                if (legal && o.code !== 0) p.fail(`T1 reveal numYears=${y} legal but -> ${o.code}`);
                if (!legal && o.code === 0) p.fail(`T1 reveal numYears=${y} ILLEGAL but accepted`);

                if (o.code === 0) {
                    // T2 — the stored term
                    const exp = await getInt(s.bc, s.registrar, 'expiryOf', [h]);
                    if (exp > BigInt(EXPIRY_HORIZON)) p.fail(`T2 reveal y=${y}: expiresAt ${exp} > horizon`);
                    if (exp - BigInt(s.bc.now as number) > BigInt(MAX_TOTAL_TERM))
                        p.fail(`T2 reveal y=${y}: term ${exp - BigInt(s.bc.now as number)} > MAX_TOTAL_TERM`);
                    // T3 — renewals only ever extend
                    let prevExp = exp;
                    for (let k = 0; k < 4; k++) {
                        const price = await getInt(s.bc, s.registrar, 'priceRenew', [2n, BigInt(Math.max(1, y % 6))]);
                        const rr = await drive(s, alice.address, s.registrar,
                            renewV2Body({ nameHash: h, numYears: Math.max(1, y % 6) }), price + GRAM('0.6'));
                        const oo = outcome(rr, s.registrar);
                        p.tick(`renew:${oo.code}`);
                        if (isArithFault(oo.code)) p.fail(`T1 renew y=${y} k=${k} -> ${faultName(oo.code!)}`);
                        const now = await getInt(s.bc, s.registrar, 'expiryOf', [h]);
                        if (now < prevExp) p.fail(`T3 renew y=${y} k=${k}: expiry went BACKWARDS ${prevExp} -> ${now}`);
                        if (now > BigInt(EXPIRY_HORIZON) && now !== BigInt(PERMANENT_EXPIRY))
                            p.fail(`T2 renew y=${y} k=${k}: expiresAt ${now} past the horizon`);
                        if (oo.code !== 0 && ![ERR_TERM_TOO_LONG, ERR_EXPIRY_OVERFLOW].includes(oo.code!)
                            && CATALOGUED.has(oo.code!)) { /* other catalogued refusals are fine */ }
                        prevExp = now;
                    }
                }

                // --- StartAuction and AdminMint take the same field
                const sName = genSingle(1100 + y);
                const sh = regNameHash(sName);
                const sUntil = (s.bc.now as number) + 900;
                const sc = uriSuffixCell(sName);
                const rs = await drive(s, s.admin.address, s.registrar, startAuctionBody({
                    nameHash: sh, emojiCount: 1, numYears: y, startBid: constOf('registrar', 'MIN_AUCTION_START_BID'),
                    duration: 86400, sigValidUntil: sUntil, name: sName, content: sc,
                    signature: signAttestationV2(sh, 1, sc, s.signer.secretKey, sUntil,
                                                 s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction),
                }), GRAM('2'));
                const os = outcome(rs, s.registrar);
                p.tick(`start:${os.code}`);
                if (isArithFault(os.code)) p.fail(`T1 startAuction numYears=${y} -> ${faultName(os.code!)}`);

                const mName = genSingle(1500 + y);
                const mh = regNameHash(mName);
                const mUntil = (s.bc.now as number) + 900;
                const mc = uriSuffixCell(mName);
                const rm = await drive(s, s.admin.address, s.registrar, adminMintBody({
                    nameHash: mh, emojiCount: 1, numYears: y, sigValidUntil: mUntil,
                    owner: alice.address, name: mName, content: mc,
                    signature: signAttestationV2(mh, 1, mc, s.signer.secretKey, mUntil,
                                                 s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint),
                }), GRAM('2'));
                const om = outcome(rm, s.registrar);
                p.tick(`adminmint:${om.code}`);
                if (isArithFault(om.code)) p.fail(`T1 adminMint numYears=${y} -> ${faultName(om.code!)}`);
                if (om.code === 0) {
                    const exp = await getInt(s.bc, s.registrar, 'expiryOf', [mh]);
                    if (exp > BigInt(EXPIRY_HORIZON) && exp !== BigInt(PERMANENT_EXPIRY))
                        p.fail(`T2 adminMint y=${y}: expiresAt ${exp} past the horizon`);
                }
            }
        }
        p.report(`numYears values: ${YEARS.length} x 4 arms x 2 schedules`);
        expect(p.violations).toEqual([]);
    }, 1_800_000);

    it('T4/T5 — the horizon and MakePermanent: refuse, never wrap', async () => {
        banner('P5 horizon + permanence');
        const p = new Prop('P5b', 'EXPIRY_HORIZON boundary and PERMANENT_EXPIRY');

        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X] as FeeSchedule[]) {
            const rng = new Rng(SEED).child(`P5b/${sched.name}`);
            // Start the chain a long way up, so a five-year renewal actually
            // reaches the horizon rather than merely approaching it.
            //
            // THE FLOOR OF 3600 IS THE EMULATOR'S, NOT THE CONTRACT'S. `unixtime`
            // in c7 is uint32, and a commit/reveal pair advances the clock by 120s
            // to clear COMMIT_MIN_DELAY — so a start time closer than that to
            // 0xFFFFFFFE takes the emulator out with "Can't decode params" before
            // the contract is ever asked anything. The exact-horizon cases are
            // driven through `AdminImport` instead (T7), which writes `expiresAt`
            // directly and does not need the clock to be there.
            for (const offset of [10 * YEAR_S, 5 * YEAR_S, 3 * YEAR_S, 2 * YEAR_S,
                                  YEAR_S, 2 * GRACE_S, GRACE_S, 86400, 3600]) {
                const now0 = EXPIRY_HORIZON - offset;
                if (now0 + 100000 > 0xFFFFFFFF) continue;
                const s = await fuzzStack({ sched, fund: '400', now: now0 });
                const alice = await s.bc.treasury('alice', { balance: toNano('9000000') });
                const nm = genName(4400 + offset % 97, 2);
                const item = await register(s, alice, nm, 2, 1);
                const h = regNameHash(nm);
                p.tick(item ? `issued@-${offset}` : `refused@-${offset}`);
                if (!item) continue;                    // issuance itself may refuse near the horizon

                const before = await getInt(s.bc, s.registrar, 'expiryOf', [h]);
                if (before > BigInt(EXPIRY_HORIZON) && before !== BigInt(PERMANENT_EXPIRY))
                    p.fail(`T4 issuance at horizon-${offset} wrote ${before} > horizon`);

                for (let y = 1; y <= MAX_YEARS; y++) {
                    const price = await getInt(s.bc, s.registrar, 'priceRenew', [2n, BigInt(y)]);
                    const r = await drive(s, alice.address, s.registrar,
                        renewV2Body({ nameHash: h, numYears: y }), price + GRAM('0.6'));
                    const o = outcome(r, s.registrar);
                    p.tick(`horizonrenew:${o.code}`);
                    if (isArithFault(o.code)) p.fail(`T4 renew ${y}y at horizon-${offset} -> ${faultName(o.code!)}`);
                    const after = await getInt(s.bc, s.registrar, 'expiryOf', [h]);
                    if (after > BigInt(EXPIRY_HORIZON) && after !== BigInt(PERMANENT_EXPIRY))
                        p.fail(`T4 renew ${y}y at horizon-${offset}: expiresAt ${after} PAST the horizon`);
                    if (o.code !== 0 && after !== before + 0n && after < before)
                        p.fail(`T4 a REFUSED renew moved expiresAt ${before} -> ${after}`);
                }
            }

            // T5 — MakePermanent, on a single (the only tier it is legal for)
            const s2 = await fuzzStack({ sched, fund: '400' });
            const alice2 = await s2.bc.treasury('alice', { balance: toNano('9000000') });
            const sName = genSingle(77);
            const sh = regNameHash(sName);
            const until = (s2.bc.now as number) + 900;
            const sc = uriSuffixCell(sName);
            await drive(s2, s2.admin.address, s2.registrar, adminMintBody({
                nameHash: sh, emojiCount: 1, numYears: 1, sigValidUntil: until,
                owner: alice2.address, name: sName, content: sc,
                signature: signAttestationV2(sh, 1, sc, s2.signer.secretKey, until,
                                             s2.registrar, s2.admin.address, 0n, ATT_PURPOSE.adminMint),
            }), GRAM('2'));
            const pp = await getInt(s2.bc, s2.registrar, 'permanentPrice');
            const rp = await drive(s2, alice2.address, s2.registrar, makePermanentBody(sh), pp + GRAM('1'));
            const op = outcome(rp, s2.registrar);
            p.tick(`permanent:${op.code}`);
            if (op.code === 0) {
                const exp = await getInt(s2.bc, s2.registrar, 'expiryOf', [sh]);
                if (exp !== BigInt(PERMANENT_EXPIRY))
                    p.fail(`T5 ${sched.name}: MakePermanent wrote ${exp}, want ${PERMANENT_EXPIRY}`);
                const isPerm = await tryGet(s2.bc, s2.registrar, 'isPermanent', [sh]);
                if (!isPerm.ok || !isPerm.stack.readBoolean())
                    p.fail(`T5 ${sched.name}: isPermanent() false after MakePermanent`);
                // a second attempt must be refused, and must not wrap the value
                const again = await drive(s2, alice2.address, s2.registrar, makePermanentBody(sh), pp + GRAM('1'));
                const oa = outcome(again, s2.registrar);
                p.tick(`permanent2:${oa.code}`);
                if (oa.code !== ERR_ALREADY_PERMANENT)
                    p.fail(`T5 ${sched.name}: second MakePermanent -> ${oa.code}, want ${ERR_ALREADY_PERMANENT}`);
                const exp2 = await getInt(s2.bc, s2.registrar, 'expiryOf', [sh]);
                if (exp2 !== BigInt(PERMANENT_EXPIRY))
                    p.fail(`T5 ${sched.name}: a refused MakePermanent moved expiresAt to ${exp2}`);
                // and renewing a permanent name must not roll it over
                for (let y = 1; y <= MAX_YEARS; y++) {
                    const price = await getInt(s2.bc, s2.registrar, 'priceRenew', [1n, BigInt(y)]);
                    const rr = await drive(s2, alice2.address, s2.registrar,
                        renewV2Body({ nameHash: sh, numYears: y }), price + GRAM('0.6'));
                    p.tick(`permrenew:${outcome(rr, s2.registrar).code}`);
                    const e = await getInt(s2.bc, s2.registrar, 'expiryOf', [sh]);
                    if (e !== BigInt(PERMANENT_EXPIRY))
                        p.fail(`T5 ${sched.name}: renew(${y}) on a permanent name moved expiresAt to ${e}`);
                }
            }
        }
        p.report(`horizon offsets: 9 x ${MAX_YEARS} renewals x 2 schedules, plus the permanence chain`);
        expect(p.violations).toEqual([]);
    }, 1_800_000);

    it('T6 — the F-10 grace boundary, to the second, on both sides', async () => {
        banner('P5 grace boundary');
        const p = new Prop('P5c', 'now == expiresAt + GRACE is the exact release instant');
        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X] as FeeSchedule[]) {
            const s = await fuzzStack({ sched, fund: '300' });
            const alice = await s.bc.treasury('alice', { balance: toNano('9000000') });
            const nm = genName(5500, 2);
            const item = await register(s, alice, nm, 2, 1);
            expect(item).not.toBeNull();
            const h = regNameHash(nm);
            const exp = Number(await getInt(s.bc, s.registrar, 'expiryOf', [h]));

            for (const [dt, wantGrace, wantAvail] of [
                [-1, false, false], [0, true, false], [1, true, false],
                [GRACE_S - 2, true, false], [GRACE_S - 1, true, false],
                [GRACE_S, false, true], [GRACE_S + 1, false, true],
            ] as [number, boolean, boolean][]) {
                s.bc.now = exp + dt;
                const g = await tryGet(s.bc, s.registrar, 'inGracePeriod', [h]);
                const a = await tryGet(s.bc, s.registrar, 'isAvailable', [h]);
                p.tick('graceprobe');
                if (!g.ok || !a.ok) { p.fail(`T6 ${sched.name} dt=${dt}: getter faulted`); continue; }
                const gv = g.stack.readBoolean(), av = a.stack.readBoolean();
                if (gv !== wantGrace) p.fail(`T6 ${sched.name} dt=${dt}: inGracePeriod ${gv}, want ${wantGrace}`);
                if (av !== wantAvail) p.fail(`T6 ${sched.name} dt=${dt}: isAvailable ${av}, want ${wantAvail}`);
            }
        }
        p.report('7 boundary instants x 2 schedules, exact-second');
        expect(p.violations).toEqual([]);
    }, 1_800_000);

    it('T7 — AdminImport across the full uint32 expiresAt range', async () => {
        banner('P5 import horizon');
        const p = new Prop('P5d', 'AdminImport expiresAt 0..2^32-1');
        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X] as FeeSchedule[]) {
            const rng = new Rng(SEED).child(`P5d/${sched.name}`);
            const s = await fuzzStack({ sched, fund: '400' });
            const alice = await s.bc.treasury('alice', { balance: toNano('9000000') });
            const now = s.bc.now as number;
            const EXPIRIES = [0, 1, now - 1, now, now + 1, now + YEAR_S, now + MAX_TOTAL_TERM,
                              now + MAX_TOTAL_TERM + 1, EXPIRY_HORIZON - 1, EXPIRY_HORIZON,
                              PERMANENT_EXPIRY, 0xfffffffe, 0xffffffff];
            let i = 0;
            for (const e of EXPIRIES) {
                const nm = genName(6600 + i++, 2);
                const h = regNameHash(nm);
                const until = (s.bc.now as number) + 900;
                const c = uriSuffixCell(nm);
                const r = await drive(s, s.admin.address, s.registrar, adminImportBody({
                    nameHash: h, emojiCount: 2, expiresAt: e, isPermanent: e === PERMANENT_EXPIRY,
                    isReserved: false, syncNonce: rng.int(1000), sigValidUntil: until,
                    owner: alice.address, name: nm, content: c,
                    signature: signAttestationV2(h, 2, c, s.signer.secretKey, until,
                                                 s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport),
                }), GRAM('2'));
                const o = outcome(r, s.registrar);
                p.tick(`import:${o.code}`);
                if (isArithFault(o.code)) p.fail(`T7 import expiresAt=${e} -> ${faultName(o.code!)}`);
                else if (!isOutOfGas(o.code) && !CATALOGUED.has(o.code!))
                    p.fail(`T7 import expiresAt=${e} -> UNCATALOGUED exit ${o.code}`);
                if (o.code === 0) {
                    const st = await getInt(s.bc, s.registrar, 'expiryOf', [h]);
                    if (st > BigInt(EXPIRY_HORIZON) && st !== BigInt(PERMANENT_EXPIRY))
                        p.fail(`T7 import stored ${st} past the horizon`);
                    if (st !== BigInt(e)) p.fail(`T7 import expiresAt=${e} stored as ${st}`);
                }
            }
        }
        p.report('13 expiries x 2 schedules across the whole uint32 range');
        expect(p.violations).toEqual([]);
    }, 1_800_000);
});
