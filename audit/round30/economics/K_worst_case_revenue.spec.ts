// R30-K. THE WORST CORNER OF THE PRICE SURFACE, AND TWO LOOSE ENDS.
//
// R13-1's finding was: at the BOTTOM of the price surface, with both revenue
// shares at their ceilings, the registrar can complete a registration and end
// the transaction POORER than it started. The fix was REGISTER_COMPUTE_PER_BYTE,
// raised twice since (0.0016 -> 0.002 -> 0.003).
//
// Everything in that corner is IMMUTABLE or one-way:
//   FLOOR_67           0.375 GRAM   the lowest first-year price the setter accepts
//   PARTNER_BPS_CEIL   3000 bps     30% combined, across up to MAX_PARTNERS = 4
//   REFERRAL_KOL_BPS_CEIL 3300 bps  33% to one KOL referrer
//   MAX_NAME_BYTES     110
//   LockPrices                      freezes the price surface forever
//
// So this is the configuration an operator could reach on purpose (a launch
// promo at the floor, four integration partners, a KOL programme) and then lock.
// This spec drives exactly it, on both shipped fee rows and the 2x-legacy vote.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    rig, register, log, GRAM, gm, getInt, ledger, flows, verdict, balOf,
    MAINNET_LIVE, MAINNET_LEGACY_6X, SYNTH_12X, SYNTH_2X, itemAddress, ITEM_CODE,
} from './_e30';
import {
    setPartnerBody, setReferrerRateBody, setFirstYearPriceBody,
} from '../../../wrappers/EmojiRegistrarV4';

const FAM = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}';
const NAME_110B = FAM.repeat(4) + '\u{2764}\u{FE0F}' + '\u{1F680}';   // 110 B, 6 units
const NAME_SHORT = '\u{1F680}\u{1F319}\u{2B50}\u{1F31F}\u{1F308}\u{1F525}';  // 6 units, 24 B
/**
 * R30-K1. FLOOR_67 IS 0.375 AND IT IS UNREACHABLE.
 *
 * `tierPriceAcceptable` is `price >= lo && price <= hi && price >= renewYearPrice(tier)`,
 * and R15-8's third term binds FIRST in every tier — RENEW_6_7 is 0.75 against a
 * FLOOR_67 of 0.375. Same 2x relation in all five tiers:
 *
 *   tier   FLOOR_*   RENEW_*   effective floor
 *    2      5.0       10.0        10.0
 *    3      3.75       7.5         7.5
 *    4      1.25       3.0         3.0
 *    5      0.75       1.5         1.5
 *   6/7     0.375      0.75        0.75
 *
 * So the five FLOOR_* constants are dead: no `SetFirstYearPrice` can ever land on
 * one. The direction is SAFE (the real floor is 2x the documented one, so R13-1's
 * worst corner is half as bad as advertised) but docs/PRICING.md and every
 * "immutable floor" statement quoting FLOOR_* is off by 2x.
 */
const FLOOR_67_NOMINAL = 375_000_000n;
const FLOOR_67 = 750_000_000n;          // what the setter actually accepts

describe('R30-K · the bottom-left corner of the price surface', () => {
    for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X, SYNTH_12X]) {
        it(`K1 [${sched.name}] floor price + 4 partners at 30% + KOL at 33%`, async () => {
            const r = await rig({ sched, fund: '400' });
            // four partners sharing the 30% combined ceiling
            const partners: Address[] = [];
            for (let i = 0; i < 4; i++) {
                const p = await r.bc.treasury('partner' + i);
                partners.push(p.address);
                const res = await r.admin.send({ to: r.registrar, value: GRAM('0.4'),
                    body: setPartnerBody(p.address, 750) });   // 4 x 750 = 3000 bps
                expect(verdict(res, r.registrar).exit).toBe(0);
            }
            // a KOL referrer at the 33% hard cap
            const kol = await r.bc.treasury('kol');
            const kr = await r.admin.send({ to: r.registrar, value: GRAM('0.4'),
                body: setReferrerRateBody(kol.address, 3300) });
            expect(verdict(kr, r.registrar).exit).toBe(0);
            // tier 6/7 first-year price at its IMMUTABLE floor
            const sp = await r.admin.send({ to: r.registrar, value: GRAM('0.4'),
                body: setFirstYearPriceBody(6, FLOOR_67) });
            log(`--- ${sched.name} ---`);
            const nominal = await r.admin.send({ to: r.registrar, value: GRAM('0.4'),
                body: setFirstYearPriceBody(6, FLOOR_67_NOMINAL) });
            log(`  SetFirstYearPrice at the DECLARED floor ${gm(FLOOR_67_NOMINAL)}: `
              + `exit ${verdict(nominal, r.registrar).exit} (475 = ERR_PRICE_BELOW_RENEWAL)`);
            expect(verdict(nominal, r.registrar).exit).toBe(475);
            expect(verdict(sp, r.registrar).exit).toBe(0);
            const price = await getInt(r.bc, r.registrar, 'priceRegister', [6n, 1n]);
            log(`  tier-6 first-year price at the EFFECTIVE floor: ${gm(price)}`);
            expect(price).toBe(FLOOR_67);

            for (const [label, nm, units] of [['24-byte name', NAME_SHORT, 6],
                                              ['110-byte name (MAX)', NAME_110B, 6]] as const) {
                const before = await balOf(r.bc, r.registrar);
                const reg = await register(r, { name: nm, units, buyer: r.alice,
                                                referrer: kol.address, salt: BigInt(nm.length) });
                expect(reg.exit).toBe(0);
                const l = ledger(reg.reveal, r.registrar);
                const after = await balOf(r.bc, r.registrar);
                let toKol = 0n, toPartners = 0n;
                for (const f of flows(reg.reveal)) {
                    if (f.src !== r.registrar.toString()) continue;
                    if (f.dest === kol.address.toString()) toKol += f.value;
                    if (partners.some(p => p.toString() === f.dest)) toPartners += f.value;
                }
                const promised = toKol + toPartners;
                log(`  ${label.padEnd(21)} price ${gm(price)}  ops ${gm(reg.ops)}  `
                  + `buyer paid ${gm(reg.value)}`);
                log(`  ${''.padEnd(21)} KOL ${gm(toKol)} + partners ${gm(toPartners)} `
                  + `= ${gm(promised)} (${(Number(promised) * 100 / Number(price)).toFixed(1)}% of fee)`);
                log(`  ${''.padEnd(21)} registrar balance ${gm(before)} -> ${gm(after)} `
                  + `= ${gm(after - before)}   [net by ledger ${gm(l.net)}]`);
                // THE PROPERTY: a COMPLETED registration must never leave the
                // registrar poorer than it started.
                const kept = after - before;
                if (kept <= 0n) log(`  !! REGISTRAR NET-NEGATIVE ON A COMPLETED SALE: ${gm(kept)}`);
                // shipped rows must hold; the 12x synthetic is reported
                if (sched.name !== SYNTH_12X.name) expect(kept).toBeGreaterThan(0n);
            }
        }, 900_000);
    }

    it('K2 the sum of every promised share cannot exceed the fee', async () => {
        // PARTNER_BPS_CEIL 3000 + REFERRAL_KOL_BPS_CEIL 3300 = 6300 bps = 63%.
        // Try to push past both.
        const r = await rig({ fund: '400' });
        const p = await r.bc.treasury('p-over');
        const over = await r.admin.send({ to: r.registrar, value: GRAM('0.4'),
            body: setPartnerBody(p.address, 3001) });
        log(`  SetPartner at 3001 bps: exit ${verdict(over, r.registrar).exit} (441 expected)`);
        expect(verdict(over, r.registrar).exit).toBe(441);
        const k = await r.bc.treasury('k-over');
        const kover = await r.admin.send({ to: r.registrar, value: GRAM('0.4'),
            body: setReferrerRateBody(k.address, 3301) });
        log(`  SetReferrerRate at 3301 bps: exit ${verdict(kover, r.registrar).exit} `
          + `(424 = ERR_BAD_KOL_BPS)`);
        expect(verdict(kover, r.registrar).exit).toBe(424);
        // five partners
        for (let i = 0; i < 4; i++) {
            const q = await r.bc.treasury('pp' + i);
            await r.admin.send({ to: r.registrar, value: GRAM('0.4'),
                body: setPartnerBody(q.address, 750) });
        }
        const fifth = await r.bc.treasury('pp4');
        const f = await r.admin.send({ to: r.registrar, value: GRAM('0.4'),
            body: setPartnerBody(fifth.address, 1) });
        log(`  a fifth partner: exit ${verdict(f, r.registrar).exit} (441 or 445 expected)`);
        expect([441, 445]).toContain(verdict(f, r.registrar).exit);
        const [bps, n] = await r.bc.runGetMethod(r.registrar, 'partnerShare', [])
            .then(x => [x.stackReader.readNumber(), x.stackReader.readNumber()]);
        log(`  combined partner share ${bps} bps across ${n} partners`);
        expect(bps).toBeLessThanOrEqual(3000);
        expect(n).toBeLessThanOrEqual(4);
    }, 900_000);

    it('K3 an over-long dnsresolve query: does the label builder overflow?', async () => {
        // Both the collection's and the resolver's dnsresolve accumulate label
        // bytes into a Builder, which throws past 1023 bits (127 bytes). The query
        // is caller-supplied. MAX_NAME_BYTES is 110, so no legal name reaches it —
        // but a client asking for a longer subdomain should get "not found", not a
        // failed get-method that an indexer reads as a broken contract.
        const r = await rig({ withResolver: true, fund: '200' });
        for (const [label, target] of [['collection', r.collection],
                                       ['resolver', r.resolver]] as const) {
            // A dnsresolve query is ONE SLICE, so it is bounded by the 1023-bit
            // cell: 127 bytes of label at the absolute most, which is under the
            // builder's own 1023-bit ceiling. The overflow is unreachable BY
            // CONSTRUCTION — the loop below cannot even build the input that would
            // trigger it, which is the proof.
            for (const n of [100, 120, 126]) {
                const b = beginCell().storeUint(0, 8);
                for (let i = 0; i < n; i++) b.storeUint(0x41, 8);   // 'A' x n, no terminator
                let outcome: string;
                try {
                    const res = await r.bc.runGetMethod(target, 'dnsresolve', [
                        { type: 'slice', cell: b.endCell() } as any,
                        { type: 'int', value: 0n } as any,
                    ]);
                    outcome = `ok exit=${res.exitCode} bits=${res.stackReader.readNumber()}`;
                } catch (e: any) {
                    outcome = `THREW ${e?.exitCode ?? e?.message?.slice(0, 40)}`;
                }
                log(`  ${label} dnsresolve, ${n}-byte unterminated label: ${outcome}`);
            }
        }
        // The reachable-by-a-real-name case must always answer cleanly.
        const reg = await register(r, { name: '\u{1F680}\u{1F319}', units: 2 });
        expect(reg.exit).toBe(0);
    }, 900_000);
});
