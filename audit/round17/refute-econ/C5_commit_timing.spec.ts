import { announceMinterBody } from '../../../wrappers/EmojiNft';
// R17 REFUTE — Candidate 5: "`SetCommitTiming` can close the public sales
// channel with one instant write", plus "R16-6 is still unfixed".
//
// Half (a) is a two-line code read plus one transaction. Half (c) — "is this a
// finding at all, or a subset of admin risk" — is the one that decides the
// verdict, so it is MEASURED: enumerate every instant, un-timelocked admin lever
// and see where a one-second commit window ranks among them.
import { describe, it, expect } from 'vitest';
import { Address, toNano } from '@ton/core';
import {
    econStack, EconStack, GRAM, genSingle, regNameHash, uriSuffixCell, exitTo, getInt,
    fmt, received, balanceOf, COMMIT_MIN_VALUE, SWEEP_BOUNTY, genName,
} from '../econ/_e17';
import {
    setCommitTimingBody, commitBody, commitmentHash, revealBody, sweepCommitmentBody,
    signAttestationV2, ATT_PURPOSE, setNftCollectionBody, withdrawFeesBody,
    setFeeDestinationBody, setFirstYearPriceBody, setReferrerRateBody, setPartnerBody,
} from '../../../wrappers/EmojiRegistrarV4';

describe('C5 — SetCommitTiming', () => {

    it('C5.1 the pathological pairs are accepted; the DERIVED window is unbounded below', async () => {
        const s = await econStack();
        const rows: string[] = ['| (minDelay, maxAge) | exit | reveal window |', '|---|---|---|'];
        const probe = async (min: number, max: number) => {
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                           body: setCommitTimingBody(min, max) });
            const e = exitTo(r, s.registrar);
            const t = await s.bc.runGetMethod(s.registrar, 'commitTiming');
            const a = Number(t.stackReader.readBigNumber()), b = Number(t.stackReader.readBigNumber());
            rows.push(`| (${min}, ${max}) | ${e} | ${e === 0 ? `${b - a}s (live: ${a},${b})` : 'refused'} |`);
        };
        await probe(3599, 3600);
        await probe(3600, 3601);
        await probe(3600, 3600);          // maxAge > minDelay is the only cross-check
        await probe(59, 3600);            // floor
        await probe(3601, 604800);        // ceil
        await probe(60, 3599);            // maxAge floor
        await probe(60, 604801);          // maxAge ceil
        console.log('\n' + rows.join('\n'));
        console.log('\nCOMMIT_MIN_DELAY_FLOOR=60 CEIL=3600 · COMMIT_MAX_AGE_FLOOR=3600 CEIL=604800');
        console.log('the only cross-constraint in the code is `maxAge > minDelay`.');
    });

    it('C5.2 a 1-second window really does close the channel — and how instantly', async () => {
        const s = await econStack();
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const buyer = await s.bc.treasury('buyer5', { balance: toNano('100000') });
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setCommitTimingBody(3599, 3600) });

        // ONE FRESH NAME PER OFFSET, so a successful reveal cannot contaminate the
        // next probe with 413 (name unavailable).
        const tries: string[] = ['| reveal at commit+Ns | exit |', '|---|---|'];
        for (const [i, dt] of [3597, 3598, 3599, 3600, 3601, 7200].entries()) {
            const name = genName(91 + i * 7, 2);      // 2 emoji: singles are auction-only (427)
            const h = regNameHash(name);
            const salt = 5n + BigInt(i);
            const t0 = s.bc.now as number;
            await buyer.send({ to: s.registrar, value: GRAM('0.1'),
                               body: commitBody(commitmentHash(h, salt, buyer.address)) });
            s.bc.now = t0 + dt;
            const until = (s.bc.now as number) + 1800;
            const sig = signAttestationV2(h, 2, uriSuffixCell(name), s.signer.secretKey, until,
                                          s.registrar, buyer.address, 0n, ATT_PURPOSE.reveal);
            const r = await buyer.send({ to: s.registrar, value: GRAM('60'),
                body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, sigValidUntil: until,
                                   newOwner: buyer.address, name, content: uriSuffixCell(name), signature: sig }) });
            tries.push(`| ${dt} | ${exitTo(r, s.registrar)} |`);
            s.bc.now = (s.bc.now as number) + 10;
        }
        console.log('\n' + tries.join('\n'));
        console.log('(414 = COMMIT_TOO_NEW, 415 = COMMIT_EXPIRED, 0 = registered)');
        console.log('the window is INCLUSIVE at both ends, so (3599,3600) gives TWO valid seconds,');
        console.log('not one as claimed — maxAge - minDelay + 1. The point stands; the number does not.');
    });

    it('C5.3 R16-6: is the retroactive-expiry + stranger-bounty still live?', async () => {
        const s = await econStack();
        const victim = await s.bc.treasury('victim5', { balance: toNano('100000') });
        const bot = await s.bc.treasury('bot5', { balance: toNano('100') });
        const name = genName(101, 2);
        const h = regNameHash(name);
        const salt = 11n;
        const c = commitmentHash(h, salt, victim.address);

        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setCommitTimingBody(60, 604800) });
        await victim.send({ to: s.registrar, value: COMMIT_MIN_VALUE, body: commitBody(c) });
        const at = await getInt(s.bc, s.registrar, 'commitmentAt', [c]);
        console.log('\ncommitted at', Number(at), 'under maxAge 604800 (7 days)');
        s.bc.now = (s.bc.now as number) + 4 * 86400;                    // 4 days later: still valid

        const before = await getInt(s.bc, s.registrar, 'freeBalance');
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setCommitTimingBody(60, 3600) });
        console.log('admin lowers maxAge 604800 -> 3600 (both inside the code bounds)');

        const until = (s.bc.now as number) + 1800;
        const sig = signAttestationV2(h, 2, uriSuffixCell(name), s.signer.secretKey, until,
                                      s.registrar, victim.address, 0n, ATT_PURPOSE.reveal);
        const rv = await victim.send({ to: s.registrar, value: GRAM('60'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, sigValidUntil: until,
                               newOwner: victim.address, name, content: uriSuffixCell(name), signature: sig }) });
        console.log('victim reveal ->', exitTo(rv, s.registrar), '(415 = COMMIT_TOO_OLD)');

        const botBefore = await bot.getBalance();
        const sw = await bot.send({ to: s.registrar, value: GRAM('0.02'), body: sweepCommitmentBody(c) });
        const botAfter = await bot.getBalance();
        console.log('stranger sweep ->', exitTo(sw, s.registrar),
                    ' bounty received', fmt(received(sw, bot.address)),
                    ' bot net', fmt(botAfter - botBefore));
        const gone = await getInt(s.bc, s.registrar, 'commitmentAt', [c]);
        console.log('commitmentAt after sweep:', Number(gone), '(0 = deleted)');
        console.log('SWEEP_BOUNTY =', fmt(SWEEP_BOUNTY), ' COMMIT_MIN_VALUE =', fmt(COMMIT_MIN_VALUE));
        expect(exitTo(rv, s.registrar)).toBe(415);
        console.log('\n=> R16-6 UNFIXED. Loss to the victim is their commit deposit,',
                    fmt(COMMIT_MIN_VALUE), 'GRAM, plus a re-commit.');
    });

    it('C5.4 CONTEXT: rank a 1-second commit window against the other instant admin levers', async () => {
        const s = await econStack();
        const rows: string[] = ['| instant, un-timelocked admin lever | exit | effect |', '|---|---|---|'];
        const evil = await s.bc.treasury('evil', { balance: toNano('1') });

        const bal0 = await balanceOf(s.bc, s.registrar);
        const free0 = await getInt(s.bc, s.registrar, 'freeBalance');
        const r1 = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                        body: withdrawFeesBody(free0 - GRAM('0.01'), evil.address) });
        rows.push(`| WithdrawFees(to = evil) | ${exitTo(r1, s.registrar)} | `
                + `${fmt(received(r1, evil.address))} to evil / ${fmt(received(r1, s.admin.address))} to `
                + `feeDestination, out of ${fmt(bal0)} — F2: \`to\` is never loaded |`);

        const r2 = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                        body: setFeeDestinationBody(evil.address) });
        const fd = await s.bc.runGetMethod(s.registrar, 'feeDestination');
        rows.push(`| SetFeeDestination | ${exitTo(r2, s.registrar)} | all future revenue -> `
                + `${fd.stackReader.readAddress().toString().slice(0, 10)}… |`);

        const p0 = await getInt(s.bc, s.registrar, 'priceRegister', [2n, 1n]);
        const r3a = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                         body: setFirstYearPriceBody(2, GRAM('1000000')) });
        rows.push(`| SetFirstYearPrice(tier2, 1e6) | ${exitTo(r3a, s.registrar)} | 410 = BOUNDED, refused |`);
        let hi = p0;
        for (const mult of [2n, 4n, 8n, 16n, 32n]) {
            const rr = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                            body: setFirstYearPriceBody(2, p0 * mult) });
            if (exitTo(rr, s.registrar) === 0) hi = p0 * mult; else break;
        }
        const p = await getInt(s.bc, s.registrar, 'priceRegister', [2n, 1n]);
        rows.push(`| SetFirstYearPrice(tier2) at its ceiling | 0 | ${fmt(p0)} -> ${fmt(p)} GRAM |`);

        const r4 = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                        body: setPartnerBody(evil.address, 3000) });
        rows.push(`| SetPartner(30%) | ${exitTo(r4, s.registrar)} | 30% of every sale diverted |`);

        const r5 = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                        body: setCommitTimingBody(3599, 3600) });
        rows.push(`| SetCommitTiming(3599,3600) | ${exitTo(r5, s.registrar)} | 1-second reveal window |`);
        console.log('\n' + rows.join('\n'));
        console.log('\nAll five land in ONE message with no timelock and no lock op.');
        console.log('SetCommitTiming is the only one of the five that costs the ADMIN money');
        console.log('(no sales) and takes nothing from anyone — and it is trivially reversible');
        console.log('by the same one message, unlike WithdrawFees.');
        const back = await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
                                          body: setCommitTimingBody(60, 604800) });
        const t = await s.bc.runGetMethod(s.registrar, 'commitTiming');
        console.log('reverse SetCommitTiming exit', exitTo(back, s.registrar),
                    '-> window restored to', Number(t.stackReader.readBigNumber()), '..',
                    Number(t.stackReader.readBigNumber()));
    });
});
