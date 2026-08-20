// R18-C3/C4 — R17-28 (the destination was unvalidated) and R15-10 (the ceiling
// truncated).
//
// `royalty_params` is the getter every marketplace reads to split a secondary
// sale, so both defects land on the same field at the same moment: the instant a
// holder sells.
//
//   R17-28 measured: SetRoyalty(dest = 0:0…0) exit 0, and royalty_params then
//           published the zero address. The three sibling setters on this same
//           contract (ChangeAdmin / SetMinter / SetResolver) all throw 410 on a
//           zero hash; the one field that names a PAYOUT did not.
//   R15-10 measured: 17106/57001 = 30.0099998% ACCEPTED, 17107/57001 refused 405.
//           `num * 10000 / den` truncates, so anything under one part in `den`
//           above the ceiling read as exactly 3000.
//
// D8/D9 are the over-fix controls: a legitimate royalty at exactly 30% is still
// accepted at three different denominators, and the shipped 5/100 default and the
// full R14-7 stage/apply path are unchanged.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address } from '@ton/core';
import {
    deployStack, GRAM, E, N, Stack, exitOf, royaltyParams,
    ZERO_ADDR, MASTERCHAIN_ADDR, COL_CODE, ITEM_CODE,
} from './_r18';

describe('R18-C3/C4 — royalty destination and ceiling', () => {
    let s: Stack & { admin: any };
    let bob: any;

    beforeEach(async () => {
        s = await deployStack();
        bob = await s.bc.treasury('bob');
    });

    const setRoyalty = (numerator: number, denominator: number, destination: Address) =>
        s.admin.send({ to: s.collection, value: GRAM('0.1'),
            body: N.setRoyaltyBody({ numerator, denominator, destination }) });

    it('D1 — SetRoyalty(dest = zero hash) is refused 410, and royalty_params is unchanged', async () => {
        const before = await royaltyParams(s.bc, s.collection);
        const r = await setRoyalty(5, 100, ZERO_ADDR);
        const after = await royaltyParams(s.bc, s.collection);
        console.log(`[D1] SetRoyalty(5/100, dest=0:0…0): exit ${exitOf(r, s.collection)} ` +
            `(R17-28 measured 0); royalty_params dest ${after.destination.toString().slice(0, 12)}…`);
        expect(exitOf(r, s.collection)).toBe(E.ZERO_ADDRESS);
        expect(after.destination.toString()).toBe(before.destination.toString());
    });

    it('D2 — SetRoyalty(dest = masterchain) is refused 461', async () => {
        const before = await royaltyParams(s.bc, s.collection);
        const r = await setRoyalty(5, 100, MASTERCHAIN_ADDR);
        const after = await royaltyParams(s.bc, s.collection);
        console.log(`[D2] SetRoyalty(5/100, dest=wc -1): exit ${exitOf(r, s.collection)} ` +
            `(R17-28 measured 0)`);
        expect(exitOf(r, s.collection)).toBe(E.BAD_PAYOUT_WC);
        expect(after.destination.toString()).toBe(before.destination.toString());
    });

    it('D3 — an unroutable workchain (wc 5, wc 127) is refused 461 too', async () => {
        for (const wc of [5, 127]) {
            const r = await setRoyalty(5, 100, new Address(wc, Buffer.alloc(32, 0x22)));
            console.log(`[D3] SetRoyalty(dest=wc ${wc}): exit ${exitOf(r, s.collection)}`);
            expect(exitOf(r, s.collection)).toBe(E.BAD_PAYOUT_WC);
        }
    });

    it('D4 — R15-10: 17106/57001 = 30.0099998% is now REFUSED 405', async () => {
        const before = await royaltyParams(s.bc, s.collection);
        const r = await setRoyalty(17106, 57001, bob.address);
        const after = await royaltyParams(s.bc, s.collection);
        console.log(`[D4] SetRoyalty(17106/57001 = ${(17106 / 57001 * 100).toFixed(7)}%): ` +
            `exit ${exitOf(r, s.collection)} (R15-10 measured 0); ` +
            `royalty still ${after.numerator}/${after.denominator}`);
        expect(exitOf(r, s.collection)).toBe(E.BAD_ROYALTY);
        expect(after.numerator).toBe(before.numerator);
        expect(after.denominator).toBe(before.denominator);
    });

    it('D5 — the exact boundary at den = 57001 is 17100 | 17101, not 17106 | 17107', async () => {
        // 3000/10000 * 57001 = 17100.3, so 17100 is the largest legal numerator.
        // Under the divided form the boundary sat at 17106/17107 — six numerators of
        // slack, i.e. a ceiling that was only approximately the number it stated.
        const cases: [number, number][] = [[17099, 0], [17100, 0], [17101, E.BAD_ROYALTY],
                                           [17106, E.BAD_ROYALTY], [17107, E.BAD_ROYALTY]];
        for (const [num, want] of cases) {
            const r = await setRoyalty(num, 57001, bob.address);
            const pct = (num / 57001 * 100).toFixed(7);
            console.log(`[D5] ${num}/57001 = ${pct}%: exit ${exitOf(r, s.collection)} (want ${want})`);
            expect(exitOf(r, s.collection), `${num}/57001`).toBe(want);
        }
    });

    it('D6 — the truncation family is closed at every denominator, not just 57001', async () => {
        // Any den where 3000*den is not a multiple of 10000 had the same slack.
        // The last pair is the uint16 ceiling on both fields: 3000 * 65535 = 196,605,000,
        // so 19660 is the largest legal numerator and the cross-multiplied product
        // (19661 * 10000 = 196,610,000) is nowhere near an int257 overflow.
        for (const [num, den] of [[4, 13], [301, 1003], [901, 3001],
                                  [19660, 65535], [19661, 65535]] as const) {
            const exact = num * 10000 <= 3000 * den;
            const r = await setRoyalty(num, den, bob.address);
            const got = exitOf(r, s.collection);
            console.log(`[D6] ${num}/${den} = ${(num / den * 100).toFixed(6)}%: exit ${got} ` +
                `(exact rule says ${exact ? 'accept' : 'refuse'})`);
            expect(got).toBe(exact ? 0 : E.BAD_ROYALTY);
        }
    });

    it('D7 [control] — exactly 30% is still accepted, at three denominators', async () => {
        for (const [num, den] of [[3000, 10000], [3, 10], [17100, 57000]] as const) {
            const r = await setRoyalty(num, den, bob.address);
            const p = await royaltyParams(s.bc, s.collection);
            console.log(`[D7] ${num}/${den} = 30.000000%: exit ${exitOf(r, s.collection)}, ` +
                `royalty_params ${p.numerator}/${p.denominator}`);
            expect(exitOf(r, s.collection), `${num}/${den}`).toBe(0);
            expect(p.numerator).toBe(num);
            expect(p.denominator).toBe(den);
        }
    });

    it('D8 [control] — the shipped 5% default and R7-6\'s refusals are unchanged', async () => {
        for (const [label, num, den, want] of [
            ['5% (the shipped default)', 5, 100, 0],
            ['0% (a waiver)', 0, 100, 0],
            ['100% as 1/1', 1, 1, E.BAD_ROYALTY],
            ['100% as 10000/10000', 10000, 10000, E.BAD_ROYALTY],
            ['50%', 50, 100, E.BAD_ROYALTY],
            ['30.01%', 3001, 10000, E.BAD_ROYALTY],
            ['zero denominator', 5, 0, E.BAD_ROYALTY],
            ['numerator > denominator', 101, 100, E.BAD_ROYALTY],
        ] as [string, number, number, number][]) {
            const r = await setRoyalty(num, den, bob.address);
            expect(exitOf(r, s.collection), label).toBe(want);
        }
    });

    it('D9 [control] — the R14-7 stage/apply path still lands the new destination', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: N.lockHandoverBody() });
        const r = await setRoyalty(7, 100, bob.address);
        expect(exitOf(r, s.collection)).toBe(0);
        // staged, not applied
        let p = await royaltyParams(s.bc, s.collection);
        expect(p.numerator).toBe(5);
        s.bc.now! += N.COLLECTION_HANDOVER_TIMELOCK + 1;
        const ap = await bob.send({ to: s.collection, value: GRAM('0.1'), body: N.applyRoyaltyBody() });
        p = await royaltyParams(s.bc, s.collection);
        console.log(`[D9] staged 7/100 -> 48h -> ApplyRoyalty: exit ${exitOf(ap, s.collection)}, ` +
            `royalty_params ${p.numerator}/${p.denominator} -> ${p.destination.toString().slice(0, 12)}…`);
        expect(exitOf(ap, s.collection)).toBe(0);
        expect(p.numerator).toBe(7);
        expect(p.destination.toString()).toBe(bob.address.toString());
        // and the zero destination cannot be staged either — the guard is at SetRoyalty,
        // which is the only writer, so ApplyRoyalty can never apply an invalid one.
        const bad = await setRoyalty(7, 100, ZERO_ADDR);
        expect(exitOf(bad, s.collection)).toBe(E.ZERO_ADDRESS);
    });

    it('D10 — RESIDUE CLOSED: the wrapper now refuses a zero destination at genesis too', async () => {
        // C3 asked for the guard to "cover the constructor path too". There is no
        // constructor to cover: this collection has no genesis handler at all —
        // storage arrives as StateInit built by `wrappers/EmojiNft.ts`
        // `collectionStorageCell`, and `assertRoyaltyValid` is reachable only from
        // `SetRoyalty`. So every ON-CHAIN write is guarded and the genesis path is
        // exactly as guarded as the wrapper makes it.
        //
        // INVERTED. This pinned the residue open: "the wrapper cross-multiplies
        // the RATIO but rules on the DESTINATION not at all", and it deployed a
        // collection publishing `0:0…0` as its royalty payee to prove it.
        // `assertDeployableCollection` now rules on both, so the deployment that
        // demonstrated the residue can no longer be CONSTRUCTED — which is the
        // outcome the pin was asking for, and the reason it had to be inverted
        // rather than relaxed.
        expect(() => N.collectionStorageCell({
            admin: s.admin.address, minter: s.admin.address, itemCode: ITEM_CODE(),
            collectionContent: N.offchainContentCell('https://x.example/c.json'),
            commonContent: N.uriPrefixCell('https://x.example/item/'),
            royalty: { numerator: 3001, denominator: 10000, destination: bob.address },
        }), 'the wrapper refuses 30.01% at genesis').toThrow();

        expect(() => N.collectionStorageCell({
            admin: s.admin.address, minter: s.admin.address, itemCode: ITEM_CODE(),
            collectionContent: N.offchainContentCell('https://x.example/c.json'),
            commonContent: N.uriPrefixCell('https://x.example/item/'),
            royalty: { numerator: 5, denominator: 100, destination: ZERO_ADDR },
        }), 'the wrapper refuses the ZERO destination at genesis').toThrow(/ZERO address/i);

        console.log('[D10] genesis and SetRoyalty now enforce the same predicate: a royalty');
        console.log('      destination of 0:0…0 is unrepresentable on both paths. R17-28 closed.');
        // and the on-chain door is still shut, which is what made the genesis
        // residue repairable in the first place
        const bad = await setRoyalty(5, 100, ZERO_ADDR);
        expect(exitOf(bad, s.collection)).toBe(E.ZERO_ADDRESS);
    });
});
