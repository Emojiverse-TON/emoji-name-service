import { announceMinterBody } from '../../../wrappers/EmojiNft';
// P5 — the three gates the finding depends on, attacked one at a time.
//   A. is the `!freeS` door open? (a live-or-permanent names record under a live lot)
//   B. can WithdrawFees itself take the float below escrow, or does 449 hold?
//   C. what does StartAuction actually accept as a listing value, and how much
//      does a properly-funded listing cost the attacker?
import { describe, it, expect } from 'vitest';
import { Address, toNano } from '@ton/core';
import {
    deployStack, sigUntil, regNameHash, uriSuffixCell, ATT_PURPOSE, exitOrRefusal,
    registerOps, attest, GRACE, YEAR,
} from '../../../tests/_fixture';
import {
    signAttestationV2, startAuctionBody, placeBidBody, settleAuctionBody, withdrawFeesBody,
    setNormalizationPolicyBody, commitBody, commitmentHash, revealBody, setNftCollectionBody,
    adminMintBody, adminImportBody, renewV2Body, makePermanentBody, cancelAuctionBody,
    DEFAULT_PRICES,
} from '../../../wrappers/EmojiRegistrarV4';
import { legacyFees, phases, received, bal, getInt, g } from './_rig';

const H24 = 86400;
const slackOf = async (s: any) =>
    (await bal(s.bc, s.registrar)) - (await getInt(s.bc, s.registrar, 'totalEscrowedBids'));

describe('P5 · the gates', () => {
    it('P5.A the !freeS door: every writer of `names` while a bidded lot is live', async () => {
        const s = await deployStack({ fund: '50', withResolver: false });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: toNano('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: toNano('0.2'), body: announceMinterBody() });
        const NM = '\u{1F984}'; const h = regNameHash(NM); const ct = uriSuffixCell(NM);
        const holder = await s.bc.treasury('holder', { balance: toNano('100000') });
        const other = await s.bc.treasury('other', { balance: toNano('100000') });

        // a REAL prior owner whose term then lapses past grace — the only state in
        // which StartAuction will list a name that already has a `names` record.
        await s.admin.send({ to: s.registrar, value: toNano('1'), body: adminMintBody({
            nameHash: h, emojiCount: 1, numYears: 1, owner: holder.address, name: NM, content: ct,
            signature: signAttestationV2(h, 1, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
        s.bc.now! += YEAR + GRACE + 10;
        expect(await getInt(s.bc, s.registrar, 'isAvailable', [h]), 'lapsed').toBe(-1n);

        await s.admin.send({ to: s.registrar, value: toNano('0.3'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
            name: NM, content: ct,
            signature: signAttestationV2(h, 1, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        await other.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(h) });
        expect(await getInt(s.bc, s.registrar, 'totalEscrowedBids')).toBe(toNano('150'));

        const doors: [string, () => Promise<any>][] = [
            ['RenewName (lapsed owner)', () => holder.send({ to: s.registrar, value: toNano('60'),
                body: renewV2Body({ nameHash: h, numYears: 1 }) })],
            ['MakePermanent (lapsed owner)', () => holder.send({ to: s.registrar, value: toNano('1100'),
                body: makePermanentBody(h) })],
            ['AdminMint', () => s.admin.send({ to: s.registrar, value: toNano('1'), body: adminMintBody({
                nameHash: h, emojiCount: 1, numYears: 0, owner: s.admin.address, name: NM, content: ct,
                signature: signAttestationV2(h, 1, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) })],
            ['AdminImport', () => s.admin.send({ to: s.registrar, value: toNano('1'), body: adminImportBody({
                nameHash: h, emojiCount: 1, expiresAt: s.bc.now! + YEAR, owner: s.admin.address,
                name: NM, content: ct,
                signature: signAttestationV2(h, 1, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport) }) })],
            ['AdminImport isPermanent', () => s.admin.send({ to: s.registrar, value: toNano('1'), body: adminImportBody({
                nameHash: h, emojiCount: 1, expiresAt: 0, isPermanent: true, owner: s.admin.address,
                name: NM, content: ct,
                signature: signAttestationV2(h, 1, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport) }) })],
            ['Reveal (public)', async () => {
                await other.send({ to: s.registrar, value: toNano('0.05'),
                    body: commitBody(commitmentHash(h, 7n, other.address)) });
                s.bc.now! += 120;
                return other.send({ to: s.registrar, value: toNano('500'), body: revealBody({
                    nameHash: h, salt: 7n, emojiCount: 1, numYears: 1, newOwner: other.address,
                    name: NM, content: ct,
                    signature: attest(h, 1, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, other.address) }) });
            }],
            ['CancelAuction (admin)', () => s.admin.send({ to: s.registrar, value: toNano('0.2'),
                body: cancelAuctionBody(h) })],
        ];
        console.log('\n[P5.A] with 150 GRAM escrowed on a live lot over a LAPSED record:');
        for (const [label, run] of doors) {
            const res = await run();
            const code = exitOrRefusal(res, s.registrar);
            // `isAvailable` is false for ANY name with a live lot, so read the
            // record itself: freeS == !isPermanent && now >= expiresAt + GRACE
            const perm = await getInt(s.bc, s.registrar, 'isPermanent', [h]);
            const exp = await getInt(s.bc, s.registrar, 'expiryOf', [h]);
            const freeS = perm === 0n && BigInt(s.bc.now!) >= exp + BigInt(GRACE);
            console.log(`       ${label.padEnd(28)} -> ${String(code).padStart(4)}   `
                      + `isPermanent=${perm !== 0n} expiry=${exp} freeS=${freeS}`);
            expect(code, `${label} was NOT refused`).not.toBe(0);
            expect(freeS, `${label} flipped freeS to false`).toBe(true);
        }

        // and therefore the settle takes the MINT branch, not the F-1b abort
        s.bc.now! += H24 + 10;
        const settler = await s.bc.treasury('set5', { balance: toNano('100') });
        const res = await settler.send({ to: s.registrar, value: toNano('0.05'), body: settleAuctionBody(h) });
        console.log(`       settle -> exit=${phases(res, s.registrar).exit}`
                  + ` isRegistered=${await getInt(s.bc, s.registrar, 'isRegistered', [h])}`
                  + ` refund-to-winner=${g(received(res, other.address))}`);
        expect(await getInt(s.bc, s.registrar, 'isRegistered', [h])).toBe(-1n);
    }, 600000);

    it('P5.B can WithdrawFees itself push the float under escrow?', async () => {
        const s = await deployStack({ fund: '50', withResolver: false });
        legacyFees(s.bc);
        const NM = '\u{1F984}'; const h = regNameHash(NM); const ct = uriSuffixCell(NM);
        await s.admin.send({ to: s.registrar, value: toNano('0.3'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
            name: NM, content: ct,
            signature: signAttestationV2(h, 1, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        const bidder = await s.bc.treasury('bid5', { balance: toNano('100000') });
        await bidder.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(h) });

        const free = await getInt(s.bc, s.registrar, 'freeBalance');
        console.log(`\n[P5.B] lot live + 150 escrowed: balance=${g(await bal(s.bc, s.registrar))}`
                  + ` escrow=${g(await getInt(s.bc, s.registrar, 'totalEscrowedBids'))} freeBalance=${g(free)}`);
        for (const amt of [free > 0n ? free : 1n, toNano('1'), toNano('50'), toNano('150')]) {
            const r = await s.admin.send({ to: s.registrar, value: toNano('0.05'),
                body: withdrawFeesBody(amt, s.admin.address) });
            console.log(`       WithdrawFees(${g(amt)}) -> ${exitOrRefusal(r, s.registrar)}`
                      + `  admin got ${g(received(r, s.admin.address))}  slack=${g(await slackOf(s))}`);
        }
        expect(await slackOf(s), 'WithdrawFees alone drove slack negative').toBeGreaterThan(0n);
    }, 600000);

    it('P5.C what value does StartAuction accept, and how does that set the attack cost?', async () => {
        for (const v of ['0.005', '0.01', '0.02', '0.05', '0.3', '0.5']) {
            const s = await deployStack({ fund: '50', withResolver: false });
            legacyFees(s.bc);
            const free0 = await getInt(s.bc, s.registrar, 'freeBalance');
            await s.admin.send({ to: s.registrar, value: toNano('0.05'),
                body: withdrawFeesBody(free0, s.admin.address) });
            const NM = '\u{1F984}'; const h = regNameHash(NM); const ct = uriSuffixCell(NM);
            const r = await s.admin.send({ to: s.registrar, value: toNano(v), body: startAuctionBody({
                nameHash: h, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
                name: NM, content: ct,
                signature: signAttestationV2(h, 1, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
            const ph = phases(r, s.registrar);
            if (ph.exit !== 0) {
                console.log(`[P5.C] StartAuction @ ${v.padStart(5)} -> exit=${ph.exit} (rejected)`);
                continue;
            }
            const bidder = await s.bc.treasury('b5c', { balance: toNano('50000000') });
            const b2 = await s.bc.treasury('b5c2', { workchain: -1, balance: toNano('50000000') });
            await bidder.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(h) });
            let n = 0; let peak = toNano('150');
            while (n < 200) {
                const need = await getInt(s.bc, s.registrar, 'minNextBid', [h]);
                const rr = await (n % 2 === 0 ? b2 : bidder).send({ to: s.registrar, value: need, body: placeBidBody(h) });
                if (phases(rr, s.registrar).exit !== 0) break;
                n++; peak = need;
                if ((await slackOf(s)) < -toNano('0.15')) break;
            }
            console.log(`[P5.C] StartAuction @ ${v.padStart(5)} -> exit=0, listing slack ${g(await slackOf(s))} after`
                      + ` ${n} masterchain outbid cycles; final bid ${g(peak)} GRAM`);
        }
    }, 900000);
});
