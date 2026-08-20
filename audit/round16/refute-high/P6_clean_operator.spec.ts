import { announceMinterBody } from '../../../wrappers/EmojiNft';
// P6 — the strongest form: an operator who does everything in the RIGHT order.
// List the lot FIRST, let the first bid land, and only then withdraw exactly
// freeBalance() — so the 0.5 GRAM AUCTION_OPS_RESERVE is captured and withheld
// exactly as R13-3 designed. Is the deficit still reachable?
// Also: the fine threshold, and the last unexercised !freeS door.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, toNano, beginCell } from '@ton/core';
import {
    deployStack, sigUntil, regNameHash, uriSuffixCell, ATT_PURPOSE, exitOrRefusal,
    registerOps, attest, YEAR, GRACE,
} from '../../../tests/_fixture';
import {
    signAttestationV2, startAuctionBody, placeBidBody, settleAuctionBody, withdrawFeesBody,
    setNormalizationPolicyBody, commitBody, commitmentHash, revealBody, setNftCollectionBody,
    adminImportBody, DEFAULT_PRICES,
} from '../../../wrappers/EmojiRegistrarV4';
import { legacyFees, phases, received, bal, getInt, g } from './_rig';

const H24 = 86400;
const LOT = '\u{1F984}';
const LOTH = regNameHash(LOT);

const slackOf = async (s: any) =>
    (await bal(s.bc, s.registrar)) - (await getInt(s.bc, s.registrar, 'totalEscrowedBids'));

describe('P6 · a clean operator, and the exact threshold', () => {
    let S: any, SNAP: any, WINNER: Address, HAMMER = 0n, CYCLES = 0, PEAK = 0n;

    beforeAll(async () => {
        const s = await deployStack({ fund: '50', withResolver: false });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: toNano('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: toNano('0.2'), body: announceMinterBody() });
        const buyer = await s.bc.treasury('buyer6', { balance: toNano('100000') });
        const names = ['\u{1F680}\u{1F319}', '\u{1F419}\u{1F344}', '\u{1F383}\u{1F311}'];
        for (let i = 0; i < names.length; i++) {
            const nm = names[i]; const h = regNameHash(nm); const ct = uriSuffixCell(nm);
            await buyer.send({ to: s.registrar, value: toNano('0.05'),
                body: commitBody(commitmentHash(h, BigInt(i), buyer.address)) });
            s.bc.now! += 120;
            const ops = await registerOps(s.bc, s.registrar, nm);
            const r = await buyer.send({ to: s.registrar, value: DEFAULT_PRICES.p2 + ops + toNano('1'),
                body: revealBody({ nameHash: h, salt: BigInt(i), emojiCount: 2, numYears: 1,
                    newOwner: buyer.address, name: nm, content: ct,
                    signature: attest(h, 2, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
        }

        // 1. LIST FIRST, and fund the listing generously (0.5 = the full reserve)
        const r0 = await s.admin.send({ to: s.registrar, value: toNano('0.5'), body: startAuctionBody({
            nameHash: LOTH, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
            name: LOT, content: uriSuffixCell(LOT),
            signature: signAttestationV2(LOTH, 1, uriSuffixCell(LOT), s.signer.secretKey,
                                         sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        expect(phases(r0, s.registrar).exit).toBe(0);

        // 2. first bid lands
        const a = await s.bc.treasury('mcA6', { workchain: -1, balance: toNano('50000000') });
        const b = await s.bc.treasury('mcB6', { workchain: -1, balance: toNano('50000000') });
        await a.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(LOTH) });

        // 3. NOW the operator withdraws — freeBalance() withholds MIN_STORAGE +
        //    0.5/lot + rent, exactly as designed
        const free = await getInt(s.bc, s.registrar, 'freeBalance');
        const w = await s.admin.send({ to: s.registrar, value: toNano('0.05'),
            body: withdrawFeesBody(free, s.admin.address) });
        expect(exitOrRefusal(w, s.registrar), 'withdrawal').toBe(0);
        const protectedSlack = await slackOf(s);
        console.log(`\n[P6 setup] correct order: after WithdrawFees(freeBalance) with a LIVE BIDDED lot,`
                  + ` protection = ${g(protectedSlack)} GRAM (MIN_STORAGE + AUCTION_OPS_RESERVE + rent)`);

        // 4. the war
        CYCLES = 1;
        while (CYCLES < 200) {
            const need = await getInt(s.bc, s.registrar, 'minNextBid', [LOTH]);
            const r = await (CYCLES % 2 === 1 ? b : a).send({ to: s.registrar, value: need, body: placeBidBody(LOTH) });
            expect(phases(r, s.registrar).exit).toBe(0);
            CYCLES++; PEAK = need;
            if ((await slackOf(s)) < -toNano('0.30')) break;
        }
        const winner = await s.bc.treasury('honest6', { balance: toNano('50000000') });
        HAMMER = await getInt(s.bc, s.registrar, 'minNextBid', [LOTH]);
        await winner.send({ to: s.registrar, value: HAMMER, body: placeBidBody(LOTH) });
        WINNER = winner.address;
        s.bc.now! += H24 + 10;
        S = s; SNAP = s.bc.snapshot();
        console.log(`[P6 setup] ${CYCLES} attacker bids (peak exposure ${g(PEAK)} GRAM), honest hammer ${g(HAMMER)} GRAM,`
                  + ` slack ${g(await slackOf(s))}`);
    }, 900000);

    it('P6.1 the correctly-ordered operator loses the winner\'s bid too', async () => {
        await S.bc.loadFrom(SNAP);
        await S.admin.send({ to: S.registrar, value: toNano('0.05'), body: setNormalizationPolicyBody(0xBEEFn) });
        const settler = await S.bc.treasury('set6', { balance: toNano('1000') });
        const before = await slackOf(S);
        const res = await settler.send({ to: S.registrar, value: toNano('0.05'), body: settleAuctionBody(LOTH) });
        const ph = phases(res, S.registrar);
        console.log(`\n[P6.1] slack at settle ${g(before)}: exit=${ph.exit} actionSuccess=${ph.actionSuccess}`
                  + ` skipped=${ph.skipped} winner got ${g(received(res, WINNER))} of ${g(HAMMER)}`);
        expect(ph.exit).toBe(0);
        expect(ph.skipped).toBe(1);
        expect(received(res, WINNER)).toBe(0n);
    }, 900000);

    it('P6.2 fine threshold on the slack at settle time', async () => {
        const rows: string[] = [];
        for (const up of ['0.18', '0.19', '0.20', '0.21', '0.22', '0.225', '0.23', '0.235', '0.24']) {
            await S.bc.loadFrom(SNAP);
            const anyone = await S.bc.treasury('anyone6', { balance: toNano('100000') });
            await anyone.send({ to: S.registrar, value: toNano(up), body: beginCell().endCell() });
            await S.admin.send({ to: S.registrar, value: toNano('0.05'), body: setNormalizationPolicyBody(0xBEEFn) });
            const before = await slackOf(S);
            const settler = await S.bc.treasury('set6b', { balance: toNano('1000') });
            const res = await settler.send({ to: S.registrar, value: toNano('0.05'), body: settleAuctionBody(LOTH) });
            const ph = phases(res, S.registrar);
            rows.push(`  slack at settle ${g(before).padStart(13)}  skipped=${ph.skipped}  winner got ${g(received(res, WINNER))}`);
        }
        console.log('\n[P6.2] threshold sweep (settle carries the 0.05 documented floor):\n' + rows.join('\n'));
    }, 900000);

    it('P6.3 the last !freeS door: AdminImport onto a lot with NO prior record', async () => {
        const s = await deployStack({ fund: '50', withResolver: false });
        legacyFees(s.bc);
        const NM = '\u{1F30D}'; const h = regNameHash(NM); const ct = uriSuffixCell(NM);
        await s.admin.send({ to: s.registrar, value: toNano('0.5'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
            name: NM, content: ct,
            signature: signAttestationV2(h, 1, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        const bidder = await s.bc.treasury('bid63', { balance: toNano('100000') });
        await bidder.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(h) });
        const r = await s.admin.send({ to: s.registrar, value: toNano('1'), body: adminImportBody({
            nameHash: h, emojiCount: 1, expiresAt: 0, isPermanent: true, owner: s.admin.address,
            name: NM, content: ct,
            signature: signAttestationV2(h, 1, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport) }) });
        console.log(`\n[P6.3] AdminImport(permanent) over a bidded lot with no prior record ->`
                  + ` ${exitOrRefusal(r, s.registrar)} (428 = ERR_AUCTION_EXISTS)`
                  + `  isRegistered=${await getInt(s.bc, s.registrar, 'isRegistered', [h])}`);
        expect(await getInt(s.bc, s.registrar, 'isRegistered', [h])).toBe(0n);
    }, 900000);
});
