import { announceMinterBody } from '../../../wrappers/EmojiNft';
// R18-F — THE OVER-FIX CONTROLS THAT MATTER MOST.
//
// Two of this round's fixes add WORK to the paid registration path: E3 walks the
// name a second time to bind the metadata, and C1 measures the body. R13-1 buys
// the registration's compute with a PER-BYTE term the contract quotes itself
// (`registerOpsBudget`), and R14B1-15 measured the marginal cost of one name byte
// at 0.001594 GRAM against a 0.002 budget — a 0.4% margin. If E3 ate that margin,
// a long name registered at the contract's OWN quote would fail, which is a worse
// regression than the finding it fixes.
//
// So: the longest names in the namespace, funded at exactly the quoted price, at
// mainnet gas. Plus one full commercial lifecycle end to end.
import { describe, it, expect } from 'vitest';
import { beginCell } from '@ton/core';
import {
    deployStack, Stack, GRAM, YEAR, ERR, exitOf, refusal, getInt, balanceOf, totalReceived,
    regNameHash, uriSuffixCell, signAttestationV2, ATT_PURPOSE, sigUntil, genName, genSingle,
    genLotName, LOT_UNITS, readRoot, MIN_AUCTION_START_BID, AUCTION_SETTLE_VALUE,
} from './_r18r';
import {
    commitBody, commitmentHash, revealBody, renewV2Body, makePermanentBody, startAuctionBody,
    placeBidBody, settleAuctionBody, withdrawFeesBody, setNftCollectionBody, encodeUriSuffix,
} from '../../../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName } from '../../../wrappers/normalization';

/** The contract's OWN quote for a name of this many bytes. */
async function opsBudget(s: Stack, name: string): Promise<bigint> {
    return getInt(s.bc, s.registrar, 'registerOpsBudget',
        [{ type: 'int', value: BigInt(Buffer.byteLength(name, 'utf8')) } as any]);
}

async function register(s: Stack, who: any, name: string, units: number, years: number,
                        extra: bigint = 0n) {
    const h = regNameHash(name);
    const salt = BigInt(name.length) * 7919n + BigInt(units);
    const content = uriSuffixCell(name);
    await who.send({ to: s.registrar, value: GRAM('0.1'),
                     body: commitBody(commitmentHash(h, salt, who.address)) });
    s.bc.now = (s.bc.now as number) + 120;
    const until = sigUntil(s.bc);
    const cost = await getInt(s.bc, s.registrar, 'priceRegister',
        [{ type: 'int', value: BigInt(units) } as any, { type: 'int', value: BigInt(years) } as any]);
    const ops = await opsBudget(s, name);
    const r = await who.send({ to: s.registrar, value: cost + ops + extra, body: revealBody({
        nameHash: h, salt, emojiCount: units, numYears: years, sigValidUntil: until,
        newOwner: who.address, name, content,
        signature: signAttestationV2(h, units, content, s.signer.secretKey, until, s.registrar, who.address),
    }) });
    return { r, h, paid: cost + ops + extra, cost, ops };
}

describe('F — the R13-1 per-byte budget still covers a registration after E3 and C1', () => {
    it('the LONGEST names in the namespace register at EXACTLY the quoted budget', async () => {
        const s = await deployStack();
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const alice = await s.bc.treasury('falice');

        // Build the longest legal names at each tier out of the widest units the
        // namespace admits: a subdivision flag is 28 bytes on its own.
        const FLAG = String.fromCodePoint(0x1F3F4, 0xE0067, 0xE0062, 0xE0073,
                                          0xE0063, 0xE0074, 0xE007F);   // 🏴 gb-sct
        const FAMILY = '👨‍👩‍👧‍👦';   // 25 bytes
        const KEYCAP = '#️⃣';         // 7 raw bytes, 9 encoded (%23)

        // 1-unit names are auction-only (427), so the public path starts at 2.
        const candidates: { name: string; units: number }[] = [
            { name: FLAG + FLAG, units: 2 },
            { name: FLAG + FAMILY, units: 2 },
            { name: FLAG + FAMILY + FAMILY, units: 3 },
            { name: FAMILY.repeat(4), units: 4 },
            { name: KEYCAP.repeat(7), units: 7 },
            { name: FLAG + FAMILY.repeat(3), units: 4 },
        ];
        const results: string[] = [];
        for (const c of candidates) {
            const norm = normalizeEmojiName(c.name);
            if (!norm.ok) { results.push(`${c.units}u: off-chain rejected`); continue; }
            const raw = Buffer.byteLength(norm.canonical, 'utf8');
            if (raw > 111) { results.push(`${c.units}u: ${raw}B over MAX_NAME_BYTES`); continue; }
            if ([33, 37, 42, 46].includes(raw)) { results.push(`${c.units}u: ${raw}B is an E1 landmine`); continue; }
            const enc = encodeUriSuffix(norm.canonical).length;
            if (enc * 8 > 1023) { results.push(`${c.units}u: ${enc}B suffix over one cell`); continue; }
            const { r, paid, ops } = await register(s, alice, norm.canonical, norm.emojiCount, 1);
            const code = refusal(r, s.registrar);
            results.push(`${norm.emojiCount}u raw=${raw}B enc=${enc}B ops=${ops} paid=${paid} -> ${code}`);
            expect(code, `${raw}-byte name refused at the contract's own quote`).toBe(0);
        }
        console.log('  budget probe:\n    ' + results.join('\n    '));
    }, 300_000);

    it('an UNDER-funded registration is still a clean 406 refund, not an out-of-gas', async () => {
        const s = await deployStack();
        const bob = await s.bc.treasury('fbob');
        const name = genName(21);
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        await bob.send({ to: s.registrar, value: GRAM('0.1'),
                         body: commitBody(commitmentHash(h, 31n, bob.address)) });
        s.bc.now = (s.bc.now as number) + 120;
        const until = sigUntil(s.bc);
        const cost = await getInt(s.bc, s.registrar, 'priceRegister',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any]);
        const r = await bob.send({ to: s.registrar, value: cost, body: revealBody({   // no ops budget
            nameHash: h, salt: 31n, emojiCount: 2, numYears: 1, sigValidUntil: until,
            newOwner: bob.address, name, content,
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, until, s.registrar, bob.address),
        }) });
        expect(refusal(r, s.registrar)).toBe(ERR.insufficient);
    });
});

describe('F — one full commercial lifecycle at mainnet fees, end to end', () => {
    it('register -> renew -> auction -> settle -> permanent -> withdraw', async () => {
        const s = await deployStack({ fund: '100' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const alice = await s.bc.treasury('flife-a');
        const bidder = await s.bc.treasury('flife-b');

        // 1. a paid registration at the list price
        const name = genName(31);
        const reg = await register(s, alice, name, 2, 2);
        expect(exitOf(reg.r, s.registrar)).toBe(0);
        expect(await getInt(s.bc, s.registrar, 'isRegistered', [{ type: 'int', value: reg.h } as any])).toBe(-1n);
        expect((await s.bc.getContract(s.itemAddr(reg.h))).accountState?.type).toBe('active');

        // 2. a renewal
        const renCost = await getInt(s.bc, s.registrar, 'priceRenew',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 2n } as any]);
        const ren = await alice.send({ to: s.registrar, value: renCost + GRAM('0.3'),
            body: renewV2Body({ nameHash: reg.h, numYears: 2 }) });
        expect(exitOf(ren, s.registrar)).toBe(0);

        // 3. a singles auction, bid and settle
        const lot = genSingle(41);
        const lh = regNameHash(lot);
        const lc = uriSuffixCell(lot);
        let until = sigUntil(s.bc);
        const start = await s.admin.send({ to: s.registrar, value: GRAM('1'), body: startAuctionBody({
            nameHash: lh, emojiCount: 1, numYears: 3, startBid: MIN_AUCTION_START_BID,
            duration: 21600, sigValidUntil: until, name: lot, content: lc,
            signature: signAttestationV2(lh, 1, lc, s.signer.secretKey, until, s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction),
        }) });
        expect(exitOf(start, s.registrar)).toBe(0);
        await bidder.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(lh) });
        const endsAt = Number(await getInt(s.bc, s.registrar, 'auctionEndsAt', [{ type: 'int', value: lh } as any]));
        s.bc.now = endsAt + 1;
        const settle = await bidder.send({ to: s.registrar, value: AUCTION_SETTLE_VALUE,
                                           body: settleAuctionBody(lh) });
        expect(exitOf(settle, s.registrar)).toBe(0);
        expect((await s.bc.getContract(s.itemAddr(lh))).accountState?.type).toBe('active');
        const root = await readRoot(s.bc, s.registrar);
        expect(root.liveLots).toBe(0);
        expect(root.escrowedTotal).toBe(0n);

        // 4. MakePermanent on the single the winner just took
        const pp = await getInt(s.bc, s.registrar, 'permanentPrice');
        const perm = await bidder.send({ to: s.registrar, value: pp + GRAM('0.5'),
                                         body: makePermanentBody(lh) });
        expect(exitOf(perm, s.registrar)).toBe(0);
        expect(await getInt(s.bc, s.registrar, 'isPermanent', [{ type: 'int', value: lh } as any])).toBe(-1n);

        // 5. and the operator can take the revenue out
        const free = await getInt(s.bc, s.registrar, 'freeBalance');
        expect(free).toBeGreaterThan(GRAM('100'));      // 150 hammer + ~1000 permanent
        const before = await balanceOf(s.bc, s.admin.address);
        const w = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
            body: withdrawFeesBody(free, s.admin.address) });
        expect(exitOf(w, s.registrar)).toBe(0);
        expect(await balanceOf(s.bc, s.admin.address) - before).toBeGreaterThan(free - GRAM('0.2'));

        // solvency holds afterwards
        const after = await readRoot(s.bc, s.registrar);
        expect(await balanceOf(s.bc, s.registrar)).toBeGreaterThanOrEqual(after.escrowedTotal);
        expect(await getInt(s.bc, s.registrar, 'totalNames')).toBe(2n);
    }, 300_000);
});
