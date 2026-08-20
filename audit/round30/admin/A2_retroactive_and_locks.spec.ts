/**
 * R30/A2 — THE RETROACTIVE POWERS, AND WHETHER THE ONE-WAY LOCKS HOLD.
 *
 * Part one: what an admin can still change about a name AFTER it is sold.
 * Nothing here moves ownership (A1 covers that) — these are the levers that move
 * money and metadata under a holder who has already paid.
 *
 * Part two: the four one-way locks
 *   registrar   pricesLocked        LockPrices
 *               importsLocked       LockImports
 *               policyLocked        LockNormalizationPolicy
 *   collection  handoverLocked      LockHandover
 * and specifically the assignment's question about `normalizationPolicy()`:
 * write-once-nonzero then lockable — does the lock prevent everything, and is
 * there any path that resets it? Every op that rewrites the `prices` cell (which
 * is where policyLocked physically lives) is fired after the lock and the value
 * re-read.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, Stack, GRAM, YEAR, attest, sigUntil, wireCollection,
    registerOps, exitOf, ADMIN_PATH_VALUE,
} from '../../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, nameCell, commitBody, commitmentHash, revealBody,
    setNormalizationPolicyBody, lockNormalizationPolicyBody, lockPricesBody, lockImportsBody,
    setFirstYearPriceBody, setPermanentPriceBody, setPartnerBody, removePartnerBody,
    setReferralBpsBody, setReferrerRateBody, setFeeDestinationBody, setCommitTimingBody,
    adminMintBody, addResolverBody, withdrawFeesBody, ATT_PURPOSE,
} from '../../../wrappers/EmojiRegistrarV4';
import {
    setRoyaltyBody, applyRoyaltyBody, setContentBody, applyContentBody,
    lockHandoverBody, setMinterBody, applyMinterBody, offchainContentCell, uriPrefixCell,
    COLLECTION_HANDOVER_TIMELOCK, transferBody, readNameData,
} from '../../../wrappers/EmojiNft';
import { policyHash } from '../../../wrappers/normalization';

const log = (s = '') => console.log('  ' + s);
const HOUR = 3600;

async function royalty(bc: Blockchain, col: Address) {
    const r = await bc.runGetMethod(col, 'royalty_params');
    return { num: r.stackReader.readNumber(), den: r.stackReader.readNumber(),
             dest: r.stackReader.readAddress() };
}
async function policy(bc: Blockchain, reg: Address) {
    const r = await bc.runGetMethod(reg, 'normalizationPolicy');
    return { hash: r.stackReader.readBigNumber(), locked: r.stackReader.readBoolean() };
}
async function itemUri(bc: Blockchain, col: Address, index: bigint, individual: Cell) {
    const r = await bc.runGetMethod(col, 'get_nft_content', [
        { type: 'int', value: index } as any, { type: 'cell', cell: individual } as any]);
    const s = (r.stack[0] as any).cell.beginParse();
    s.loadUint(8);
    return s.loadStringTail();
}

async function register(s: Stack, buyer: SandboxContract<TreasuryContract>, name: string) {
    const h = regNameHash(name), content = uriSuffixCell(name), salt = 0x77n;
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now = (s.bc.now ?? 0) + 120;
    const ops = await registerOps(s.bc, s.registrar, name);
    const cost = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
    const until = sigUntil(s.bc);
    await buyer.send({ to: s.registrar, value: cost + ops + GRAM('0.2'),
        body: revealBody({ nameHash: h, salt, newOwner: buyer.address, rawName: nameCell(name),
                           emojiCount: 2, numYears: 1, content, sigValidUntil: until,
                           signature: attest(h, 2, content, s.signer.secretKey, until, s.registrar,
                                             buyer.address, 0n, ATT_PURPOSE.reveal) }) });
    return { h, item: s.itemAddr(h), content };
}

describe('R30/A2 — retroactive powers and the one-way locks', () => {
    let s: Stack & { admin: SandboxContract<TreasuryContract> };
    let alice: SandboxContract<TreasuryContract>;
    let mallory: SandboxContract<TreasuryContract>;
    let stranger: SandboxContract<TreasuryContract>;

    beforeAll(async () => {
        s = await deployStack({ withResolver: false });
        await wireCollection(s);
        alice = await s.bc.treasury('alice', { balance: toNano('100000') });
        mallory = await s.bc.treasury('mallory', { balance: toNano('100000') });
        stranger = await s.bc.treasury('stranger', { balance: toNano('100000') });
    });

    it('A2-1 ROYALTY is retroactive over every item ever minted; the only brake is '
     + 'LockHandover + 48h, and ApplyRoyalty is permissionless', async () => {
        await register(s, alice, '\u{1F680}\u{1F319}');
        log(`royalty at mint : ${JSON.stringify(await royalty(s.bc, s.collection)).slice(0, 60)}`);

        // BEFORE the lock: one message, effective in the same block, on a name
        // that is already sold.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: setRoyaltyBody({ numerator: 3000, denominator: 10000, destination: mallory.address }) });
        let r = await royalty(s.bc, s.collection);
        log(`after SetRoyalty (unlocked): ${r.num}/${r.den} -> ${r.dest.toString().slice(0, 10)}…   INSTANT`);
        expect(r.num).toBe(3000);
        expect(r.dest.equals(mallory.address)).toBe(true);

        // put it back, then pull the lock
        await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: setRoyaltyBody({ numerator: 5, denominator: 100, destination: s.admin.address }) });
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: lockHandoverBody() });

        // AFTER the lock: staged.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: setRoyaltyBody({ numerator: 3000, denominator: 10000, destination: mallory.address }) });
        r = await royalty(s.bc, s.collection);
        log(`after SetRoyalty (LOCKED)  : still ${r.num}/${r.den}  -> staged, not live`);
        expect(r.num).toBe(5);

        // ...and one second short of 48h it still refuses,
        s.bc.now = (s.bc.now ?? 0) + COLLECTION_HANDOVER_TIMELOCK - 1;
        let ap = await stranger.send({ to: s.collection, value: GRAM('0.2'), body: applyRoyaltyBody() });
        log(`ApplyRoyalty at T-1s (by a STRANGER): exit ${exitOf(ap, s.collection)} (411 TIMELOCK_ACTIVE)`);
        expect(exitOf(ap, s.collection)).toBe(411);

        // ...then anyone at all can land it.
        s.bc.now = (s.bc.now ?? 0) + 2;
        ap = await stranger.send({ to: s.collection, value: GRAM('0.2'), body: applyRoyaltyBody() });
        r = await royalty(s.bc, s.collection);
        log(`ApplyRoyalty at T+1s (by a STRANGER): exit ${exitOf(ap, s.collection)}  now ${r.num}/${r.den} `
          + `-> ${r.dest.toString().slice(0, 10)}…   RETROACTIVE over every name`);
        expect(r.num).toBe(3000);
        log('CEILING: assertRoyaltyValid caps at ROYALTY_MAX_BPS = 3000 (30%). 100% is refused.');
        const over = await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: setRoyaltyBody({ numerator: 3001, denominator: 10000, destination: mallory.address }) });
        log(`SetRoyalty 30.01% -> exit ${exitOf(over, s.collection)} (405 ERR_BAD_ROYALTY)`);
        expect(exitOf(over, s.collection)).toBe(405);
    });

    it('A2-2 CONTENT is retroactive over every item ever minted (same 48h brake)', async () => {
        const { h, content } = await register(s, alice, '\u{1F41F}\u{1F420}');
        const before = await itemUri(s.bc, s.collection, h, content);
        log(`URI before : ${before}`);
        await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: setContentBody(offchainContentCell('https://evil.example/c.json'),
                                 uriPrefixCell('https://evil.example/i/')) });
        log('SetContent staged (handover is LOCKED from A2-1)');
        expect(await itemUri(s.bc, s.collection, h, content)).toBe(before);
        s.bc.now = (s.bc.now ?? 0) + COLLECTION_HANDOVER_TIMELOCK + 1;
        await stranger.send({ to: s.collection, value: GRAM('0.2'), body: applyContentBody() });
        const after = await itemUri(s.bc, s.collection, h, content);
        log(`URI after  : ${after}   <-- the artwork of EVERY name, repointed`);
        expect(after.startsWith('https://evil.example/i/')).toBe(true);
        // put it back so the rest of the suite reads sane values
        await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: setContentBody(offchainContentCell('https://emojiverse.example/collection.json'),
                                 uriPrefixCell('https://emojiverse.example/item/')) });
        s.bc.now = (s.bc.now ?? 0) + COLLECTION_HANDOVER_TIMELOCK + 1;
        await stranger.send({ to: s.collection, value: GRAM('0.2'), body: applyContentBody() });
    });

    it('A2-3 SetMinter after the lock severs minting AND the transfer-sync relay', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(mallory.address) });
        s.bc.now = (s.bc.now ?? 0) + COLLECTION_HANDOVER_TIMELOCK + 1;
        const ap = await stranger.send({ to: s.collection, value: GRAM('0.2'), body: applyMinterBody() });
        const m = (await s.bc.runGetMethod(s.collection, 'minter')).stackReader.readAddress();
        log(`ApplyMinter by a STRANGER: exit ${exitOf(ap, s.collection)}   minter now ${m.toString().slice(0, 10)}…`);
        expect(m.equals(mallory.address)).toBe(true);
        // a registration now charges the buyer and mints nothing
        const NAME = '\u{1F41B}\u{1F41C}';
        const { h, item } = await register(s, alice, NAME);
        const st = await s.bc.getContract(item);
        log(`registration with a rotated minter: item account state = ${st.accountState?.type ?? 'uninit'}`);
        const reg = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
        log(`registry says owner = ${reg?.toString().slice(0, 10)}…, and the buyer paid in full`);
        expect(reg!.equals(alice.address)).toBe(true);
        expect(st.accountState?.type).not.toBe('active');
        // restore
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(s.registrar) });
        s.bc.now = (s.bc.now ?? 0) + COLLECTION_HANDOVER_TIMELOCK + 1;
        await stranger.send({ to: s.collection, value: GRAM('0.2'), body: applyMinterBody() });
    });

    it('A2-4 policyHash: write-once-nonzero, lockable, and NO op resets it', async () => {
        let p = await policy(s.bc, s.registrar);
        log(`genesis                       : 0x${p.hash.toString(16)}  locked=${p.locked}`);
        expect(p.hash).toBe(0n);
        expect(p.locked).toBe(false);

        // the sentinel cannot be written
        let r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNormalizationPolicyBody(0n) });
        log(`SetNormalizationPolicy(0)     : exit ${exitOf(r, s.registrar)} (466 BAD_POLICY_HASH)`);
        expect(exitOf(r, s.registrar)).toBe(466);

        // the sentinel cannot be locked
        r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: lockNormalizationPolicyBody() });
        log(`LockNormalizationPolicy first : exit ${exitOf(r, s.registrar)} (466 — will not freeze 0)`);
        expect(exitOf(r, s.registrar)).toBe(466);

        // publish, then re-publish (allowed while unlocked)
        const H = policyHash();
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNormalizationPolicyBody(H ^ 1n) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNormalizationPolicyBody(H) });
        p = await policy(s.bc, s.registrar);
        log(`published (re-writable)       : 0x${p.hash.toString(16).slice(0, 16)}…  locked=${p.locked}`);
        expect(p.hash).toBe(H);

        // lock
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: lockNormalizationPolicyBody() });
        p = await policy(s.bc, s.registrar);
        expect(p.locked).toBe(true);
        log(`LOCKED                        : locked=${p.locked}`);

        // ...and now every write is refused
        r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNormalizationPolicyBody(H ^ 2n) });
        log(`SetNormalizationPolicy(other) : exit ${exitOf(r, s.registrar)} (438 POLICY_LOCKED)`);
        expect(exitOf(r, s.registrar)).toBe(438);
        r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNormalizationPolicyBody(H) });
        log(`SetNormalizationPolicy(same)  : exit ${exitOf(r, s.registrar)} (438 — even a no-op rewrite)`);
        expect(exitOf(r, s.registrar)).toBe(438);

        // THE REAL QUESTION: policyLocked lives inside the `prices` cell. Every op
        // that rewrites that cell is a candidate reset. Fire all of them.
        const fee = await s.bc.treasury('feedest', { balance: toNano('10') });
        const clobbers: [string, Cell][] = [
            ['SetFirstYearPrice', setFirstYearPriceBody(2, GRAM('12'))],
            ['SetPermanentPrice', setPermanentPriceBody(GRAM('1200'))],
            ['SetPartner',        setPartnerBody(mallory.address, 100)],
            ['RemovePartner',     removePartnerBody(mallory.address)],
            ['SetReferralBps',    setReferralBpsBody(400)],
            ['SetReferrerRate',   setReferrerRateBody(mallory.address, 1000)],
            ['SetFeeDestination', setFeeDestinationBody(fee.address)],
            ['SetCommitTiming',   setCommitTimingBody(60, 7200)],
            ['LockPrices',        lockPricesBody()],
            ['LockImports',       lockImportsBody()],
        ];
        log('');
        log('  op                    exit   policyHash still H?   locked?');
        for (const [label, body] of clobbers) {
            const res = await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body });
            const q = await policy(s.bc, s.registrar);
            log(`  ${label.padEnd(20)} ${String(exitOf(res, s.registrar) ?? 0).padStart(4)}   `
              + `${q.hash === H ? 'yes' : 'NO  0x' + q.hash.toString(16)}                   ${q.locked}`);
            expect(q.hash).toBe(H);
            expect(q.locked).toBe(true);
        }
        // and the three sibling locks are equally one-way
        const q = await s.bc.runGetMethod(s.registrar, 'pricesLocked');
        const il = await s.bc.runGetMethod(s.registrar, 'importsLocked');
        log('');
        log(`pricesLocked=${q.stackReader.readBoolean()}  importsLocked=${il.stackReader.readBoolean()}`);
        const again = await s.admin.send({ to: s.registrar, value: GRAM('0.3'),
            body: setFirstYearPriceBody(2, GRAM('13')) });
        log(`SetFirstYearPrice after LockPrices: exit ${exitOf(again, s.registrar)} (447 PRICES_LOCKED)`);
        expect(exitOf(again, s.registrar)).toBe(447);
    });

    it('A2-5 the source has exactly one writer per lock, and it only ever writes TRUE', () => {
        const reg = require('fs').readFileSync('contracts/emoji_registrar_v4.tolk', 'utf8') as string;
        const col = require('fs').readFileSync('contracts/emoji_nft_collection.tolk', 'utf8') as string;
        const res = require('fs').readFileSync('contracts/emoji_resolver_v2.tolk', 'utf8') as string;
        for (const [name, src] of [['policyLocked', reg], ['pricesLocked', reg],
                                   ['importsLocked', reg], ['handoverLocked', col],
                                   ['handoverLocked', res]] as [string, string][]) {
            const writes = src.split('\n').filter(l => new RegExp(`\\b${name}\\s*=`).test(l)
                                                    && !/:\s*bool/.test(l));
            log(`${name.padEnd(16)} writes: ${writes.length}  -> ${writes.map(w => w.trim().split('//')[0].trim()).join(' | ')}`);
            expect(writes.length).toBe(1);
            expect(writes[0]).toMatch(/=\s*true/);
        }
    });
});
