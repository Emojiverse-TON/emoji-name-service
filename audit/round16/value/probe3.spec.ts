// R16/value probe 3 — randomised auction/escrow lifecycle with hard invariants,
// plus the policy-abort refund path and settle with the collection wired.
import { describe, it, expect } from 'vitest';
import { toNano, Address, Cell, contractAddress, beginCell } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    rig, exitTo, sentFromTo, bal, getInt, g, regNameHash, uriSuffixCell, ATT_PURPOSE,
    NOW0, legacyFees, txsTo, COL_CODE, ITEM_CODE, REG_CODE,
} from './_lib';
import {
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody,
    withdrawFeesBody, setPartnerBody, commitBody, commitmentHash, sweepCommitmentBody,
    setNormalizationPolicyBody, setNftCollectionBody, registrarV2StorageCell,
    DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE, DEFAULT_ADMIN_TIMELOCK,
    signAttestationV2, SIG_WINDOW_DEFAULT,
} from '../../../wrappers/EmojiRegistrarV4';
import { collectionStorageCell, offchainContentCell, uriPrefixCell, itemAddress , announceMinterBody } from '../../../wrappers/EmojiNft';
import { keyPairFromSeed } from '@ton/crypto';

const H24 = 86400;
// R23: 150_000_000, not 50_000_000. R17-10 raised the registrar's rent reserve
// 0.05 -> 0.15 and this mirror never followed — six rounds stale, and invisible
// because R10-9's census did not list MIN_STORAGE. It does now.
const MIN_STORAGE = 150_000_000n;
const SYNC_VALUE = 12_000_000n;
const SYNC_RESERVE_TRANSFERS = 16n;
const AUCTION_OPS_RESERVE = 500_000_000n;
const RENT_RESERVE_PER_NAME = 1_600_000n;

const LOTS = ['🦄', '🐉', '🦋', '🐢', '🦊', '🐧', '🦁', '🐸', '🐬', '🦉', '🐝', '🦅'];

function phase(res: any, addr: Address) {
    const txs = txsTo(res, addr);
    const t = txs[txs.length - 1];
    if (!t) return undefined;
    const d: any = t.description;
    return { exit: d?.computePhase?.exitCode, actionSuccess: d?.actionPhase?.success,
             skipped: d?.actionPhase?.skippedActions };
}

describe('R16/value probe 3', () => {
    it('A. randomised lifecycle: escrow <= balance and freeBalance is exact, always', async () => {
        const r = await rig({ fund: '5' });
        legacyFees(r.bc);
        const parties: any[] = [];
        for (let i = 0; i < 6; i++) parties.push(await r.bc.treasury('p' + i, { balance: toNano('100000') }));
        // 4 partners at the combined cap
        for (let i = 0; i < 4; i++) {
            await r.admin.send({ to: r.reg, value: toNano('0.3'),
                body: setPartnerBody(parties[i].address, 750) });
        }
        let seed = 42;
        const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
        const live = new Set<string>();
        const bidded = new Map<string, bigint>();
        const commits: bigint[] = [];
        let worstSlack = 1n << 100n;
        let violations = 0;

        const check = async (tag: string) => {
            const b = await bal(r.bc, r.reg);
            const escrow = await getInt(r.bc, r.reg, 'totalEscrowedBids');
            const free = await getInt(r.bc, r.reg, 'freeBalance');
            const names = await getInt(r.bc, r.reg, 'totalNames');
            const lots = BigInt(live.size);
            const expectFree = b - escrow
                - (MIN_STORAGE + 0n * SYNC_VALUE * SYNC_RESERVE_TRANSFERS
                   + lots * AUCTION_OPS_RESERVE + names * RENT_RESERVE_PER_NAME);
            if (free !== expectFree) {
                console.log(`  !! ${tag} freeBalance ${g(free)} != model ${g(expectFree)} (lots=${lots})`);
                violations++;
            }
            const sumBids = [...bidded.values()].reduce((a, x) => a + x, 0n);
            if (escrow !== sumBids) {
                console.log(`  !! ${tag} escrow ${g(escrow)} != sum of live bids ${g(sumBids)}`);
                violations++;
            }
            if (b < escrow) { console.log(`  !! ${tag} BALANCE BELOW ESCROW ${g(b)} < ${g(escrow)}`); violations++; }
            const slack = b - escrow;
            if (slack < worstSlack) worstSlack = slack;
        };

        for (let step = 0; step < 120; step++) {
            const op = rnd(9);
            const n = LOTS[rnd(LOTS.length)];
            const h = regNameHash(n);
            const who = parties[rnd(parties.length)];
            r.bc.now = (r.bc.now ?? NOW0) + 1 + rnd(600);
            if (op === 0 && !live.has(n)) {
                const sig = signAttestationV2(h, 1, uriSuffixCell(n), r.signer.secretKey,
                    (r.bc.now ?? NOW0) + SIG_WINDOW_DEFAULT, r.reg, r.admin.address, 0n, ATT_PURPOSE.startAuction);
                const res = await r.admin.send({ to: r.reg, value: toNano('0.5'), body: startAuctionBody({
                    nameHash: h, emojiCount: 1, numYears: 1 + rnd(5), startBid: toNano('150'),
                    duration: 21600 + rnd(100000), name: n, content: uriSuffixCell(n), signature: sig }) });
                if (exitTo(res, r.reg) === 0) live.add(n);
            } else if (op === 1 || op === 2) {
                if (!live.has(n)) continue;
                const need = await getInt(r.bc, r.reg, 'minNextBid', [h]);
                const res = await who.send({ to: r.reg, value: need, body: placeBidBody(h) });
                if (exitTo(res, r.reg) === 0) bidded.set(n, need);
            } else if (op === 3) {
                if (!live.has(n)) continue;
                const res = await who.send({ to: r.reg, value: toNano('0.05'), body: settleAuctionBody(h) });
                if (exitTo(res, r.reg) === 0 && bidded.has(n)) { live.delete(n); bidded.delete(n); }
            } else if (op === 4) {
                if (!live.has(n) || bidded.has(n)) continue;
                const res = await r.admin.send({ to: r.reg, value: toNano('0.1'), body: cancelAuctionBody(h) });
                if (exitTo(res, r.reg) === 0) live.delete(n);
            } else if (op === 5) {
                const c = BigInt('0x' + Buffer.alloc(32, step + 1).toString('hex'));
                const res = await who.send({ to: r.reg, value: toNano('0.05'), body: commitBody(c) });
                if (exitTo(res, r.reg) === 0) commits.push(c);
            } else if (op === 6) {
                if (!commits.length) continue;
                const c = commits[rnd(commits.length)];
                const res = await who.send({ to: r.reg, value: toNano('0.05'), body: sweepCommitmentBody(c) });
                if (exitTo(res, r.reg) === 0) { /* may or may not have removed it */ }
            } else if (op === 7) {
                const free = await getInt(r.bc, r.reg, 'freeBalance');
                if (free <= 0n) continue;
                const res = await r.admin.send({ to: r.reg, value: toNano('0.2'),
                    body: withdrawFeesBody(free, r.admin.address) });
                // 449 here is O-10 (known, Low): the getter runs with no storage
                // phase, the handler runs after one, so free is stale by the
                // storage fee. Not counted as a violation of THIS invariant.
                const wc = exitTo(res, r.reg);
                if (wc !== 0 && wc !== 449) { console.log('  !! withdraw(free) refused', wc); violations++; }
                const over = await r.admin.send({ to: r.reg, value: toNano('0.2'),
                    body: withdrawFeesBody(free + 1n, r.admin.address) });
                // after the previous withdrawal free has dropped, so this must refuse
                if (exitTo(over, r.reg) !== 449) { console.log('  !! withdraw(free+1) accepted', exitTo(over, r.reg)); violations++; }
            } else {
                r.bc.now = (r.bc.now ?? NOW0) + 40000 + rnd(200000);
            }
            await check('step' + step);
        }
        console.log('[A] lots live at end', live.size, 'bidded', bidded.size,
                    'violations', violations, 'worst balance-escrow slack', g(worstSlack));
        expect(violations).toBe(0);

        // every remaining bidded lot must still be settleable and pay out correctly
        r.bc.now = (r.bc.now ?? NOW0) + 5_000_000;
        for (const n of [...bidded.keys()]) {
            const h = regNameHash(n);
            const before = await bal(r.bc, r.reg);
            const res = await parties[0].send({ to: r.reg, value: toNano('0.05'), body: settleAuctionBody(h) });
            console.log(`[A] final settle ${n}`, JSON.stringify(phase(res, r.reg)),
                        'bal', g(before), '->', g(await bal(r.bc, r.reg)));
            expect(exitTo(res, r.reg)).toBe(0);
        }
    }, 600000);

    it('B. policy change mid-auction: is the winner refunded to the nanoton?', async () => {
        const r = await rig({ fund: '5' });
        legacyFees(r.bc);
        const n = '🦄'; const h = regNameHash(n);
        await r.admin.send({ to: r.reg, value: toNano('0.5'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
            name: n, content: uriSuffixCell(n), signature: r.sig(n, 1, ATT_PURPOSE.startAuction) }) });
        const bidder = await r.bc.treasury('bidder', { balance: toNano('1000') });
        await bidder.send({ to: r.reg, value: toNano('321.5'), body: placeBidBody(h) });
        // admin publishes a new normalization policy
        await r.admin.send({ to: r.reg, value: toNano('0.2'), body: setNormalizationPolicyBody(0x1234n) });
        // strip every spare nanoton first
        const free = await getInt(r.bc, r.reg, 'freeBalance');
        if (free > 0n) await r.admin.send({ to: r.reg, value: toNano('0.2'),
            body: withdrawFeesBody(free, r.admin.address) });
        r.bc.now = NOW0 + H24;
        const before = await bal(r.bc, r.reg);
        const res = await bidder.send({ to: r.reg, value: toNano('0.05'), body: settleAuctionBody(h) });
        const back = sentFromTo(res, r.reg, bidder.address);
        console.log('[B] policy-abort refund', g(back), 'of', g(toNano('321.5')),
                    'phase', JSON.stringify(phase(res, r.reg)),
                    'bal', g(before), '->', g(await bal(r.bc, r.reg)),
                    'hasAuction', (await r.bc.runGetMethod(r.reg, 'hasAuction', [{ type: 'int', value: h } as any])).stackReader.readBoolean());
        expect(back).toBe(toNano('321.5'));
    });

    it('C. settle with the collection wired, minimum value, mainnet fees', async () => {
        // build a stack with the collection, the way _fixture does
        const { Blockchain } = await import('@ton/sandbox');
        const bc = await Blockchain.create();
        bc.now = NOW0;
        const admin = await bc.treasury('admin');
        const signer = keyPairFromSeed(Buffer.alloc(32, 11));
        const regStorage = registrarV2StorageCell({
            admin: admin.address,
            config: { feeDestination: admin.address, signerPublicKey: signer.publicKey,
                nftCollection: null, prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
                commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 0, partners: [] },
            resolvers: [], adminTimelock: DEFAULT_ADMIN_TIMELOCK });
        const reg = contractAddress(0, { code: REG_CODE(), data: regStorage });
        const colStorage = collectionStorageCell({
            admin: admin.address, minter: reg, itemCode: ITEM_CODE(),
            collectionContent: offchainContentCell('https://x/c.json'),
            commonContent: uriPrefixCell('https://x/i/'),
            royalty: { numerator: 5, denominator: 100, destination: admin.address } });
        const col = contractAddress(0, { code: COL_CODE(), data: colStorage });
        await admin.send({ to: reg, value: toNano('5'), init: { code: REG_CODE(), data: regStorage }, bounce: false });
        await admin.send({ to: col, value: toNano('5'), init: { code: COL_CODE(), data: colStorage }, bounce: false });
        await admin.send({ to: reg, value: toNano('0.3'), body: setNftCollectionBody(col) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await admin.send({ to: col, value: toNano('0.3'), body: announceMinterBody() });
        for (let i = 0; i < 4; i++) {
            const p = await bc.treasury('pp' + i);
            await admin.send({ to: reg, value: toNano('0.3'), body: setPartnerBody(p.address, 750) });
        }
        legacyFees(bc);
        const n = '🦄'; const h = regNameHash(n);
        const sig = signAttestationV2(h, 1, uriSuffixCell(n), signer.secretKey,
            NOW0 + SIG_WINDOW_DEFAULT, reg, admin.address, 0n, ATT_PURPOSE.startAuction);
        await admin.send({ to: reg, value: toNano('0.5'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: 1, startBid: toNano('150'), duration: H24,
            name: n, content: uriSuffixCell(n), signature: sig }) });
        const bidder = await bc.treasury('bidder', { balance: toNano('1000') });
        await bidder.send({ to: reg, value: toNano('150'), body: placeBidBody(h) });
        bc.now = NOW0 + H24;
        const settler = await bc.treasury('settler');
        const res = await settler.send({ to: reg, value: toNano('0.05'), body: settleAuctionBody(h) });
        const item = itemAddress(ITEM_CODE(), h, col);
        const itemTx = res.transactions.filter((t: any) => t.inMessage?.info?.dest?.toString() === item.toString());
        console.log('[C] settle+mint', JSON.stringify(phase(res, reg)),
            'collection tx exit', res.transactions.filter((t: any) => t.inMessage?.info?.dest?.toString() === col.toString())
                .map((t: any) => t.description?.computePhase?.exitCode).join(','),
            'item deployed', itemTx.length, 'item exit',
            itemTx.map((t: any) => t.description?.computePhase?.exitCode).join(','));
        expect(exitTo(res, reg)).toBe(0);
    });
});
