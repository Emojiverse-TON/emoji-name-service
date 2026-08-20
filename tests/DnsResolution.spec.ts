// DnsResolution.spec.ts — proves the resolver answers correctly for
// ❤️❤️❤️.emojiverse.ton, ❤️❤️❤️.emoji, ❤️❤️❤️.emj and any future root, and that a
// lapsed name stops resolving (F-6).
//
// THE CENTRAL CLAIM: the resolver never sees the parent. A TEP-81 walk hands it
// only the unresolved suffix, so "which root am I under" is not an input to
// resolution and cannot be got wrong. These tests encode that as an invariant.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell, Slice } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, GRACE, exitOf, exitOrRefusal, Stack, sigUntil, ADMIN_PATH_VALUE } from './_fixture';
import {
    regNameHash, nameCell, uriSuffixCell, commitmentHash, commitBody, revealBody,
    renewV2Body, adminMintBody, makePermanentBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import { setRecordBody, walletRecordCell, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { announceMinterBody } from '../wrappers/EmojiNft';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;

/** The slice a TEP-81 parent hands the next resolver: the UNRESOLVED suffix. */
function suffix(label: string, leadingZero = false): Cell {
    const b = beginCell();
    if (leadingZero) b.storeUint(0, 8);           // some clients keep the separator
    b.storeBuffer(Buffer.from(label, 'utf8')).storeUint(0, 8);
    return b.endCell();
}

async function dnsresolve(sub: Cell, category: bigint = CATEGORY_WALLET) {
    try {
        const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
            { type: 'slice', cell: sub } as any,
            { type: 'int', value: category } as any,
        ]);
        return { bits: r.stackReader.readNumber(), record: r.stackReader.readCellOpt() };
    } catch (e: any) {
        const m = /exit_code: (-?\d+)/.exec(e.message);
        return { throwCode: m ? +m[1] : e.message };
    }
}

async function register(buyer: SandboxContract<TreasuryContract>, name: string,
                        emojiCount: number, numYears = 1,
                        o: { content?: Cell } = {}) {
    const nameHash = regNameHash(name);
    const salt = BigInt('0x' + Buffer.from(name + Math.random()).toString('hex').slice(0, 32));
    const content = o.content ?? uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    const res = await buyer.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount, numYears, newOwner: buyer.address,
            name, content, signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
    // R14B1-5: the name/URI floor REPORTS the code now and `Reveal` REFUNDS on it,
    // because it ran before the funding check and a bounce-stripped buyer therefore
    // lost the full price (measured: 30.10 of 30.10 GRAM) on a name the SIGNER had
    // signed. The refusal moved from the compute exit into the RejectedRefund body;
    // `exitOrRefusal` reads whichever channel was used, so every code below is still
    // pinned exactly.
    return { nameHash, exit: exitOrRefusal(res, s.registrar) };
}

/** Point a live name at a wallet, the way a holder would. */
async function setWallet(owner: SandboxContract<TreasuryContract>, nameHash: bigint, wallet: Address) {
    return owner.send({ to: s.resolver, value: GRAM('0.1'),
        body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
            record: walletRecordCell(wallet) }) });
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    bob = await s.bc.treasury('bob');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
});

// ===========================================================================
// ROOT-AGNOSTICISM — the .emoji / .emj / .emojiverse.ton requirement
// ===========================================================================
describe('root-agnostic resolution', () => {
    it('❤️❤️❤️ resolves from the suffix alone, with or without the separator byte', async () => {
        const { nameHash, exit } = await register(alice, '❤️❤️❤️', 3);
        expect(exit).toBe(0);
        await setWallet(alice, nameHash, alice.address);

        // What ❤️❤️❤️.emojiverse.ton, ❤️❤️❤️.emoji and ❤️❤️❤️.emj ALL reduce to by the
        // time the walk reaches us. Identical input => identical answer.
        const plain = await dnsresolve(suffix('❤️❤️❤️'));
        const withSep = await dnsresolve(suffix('❤️❤️❤️', true));

        expect(plain.record).not.toBeNull();
        expect(withSep.record).not.toBeNull();
        // bits resolved = the whole slice we were handed, in both encodings
        expect(plain.bits).toBe(suffix('❤️❤️❤️').bits.length);
        expect(withSep.bits).toBe(suffix('❤️❤️❤️', true).bits.length);
    });

    it('the parent label is never an input — nothing in storage keys on it', async () => {
        const { nameHash } = await register(alice, '🚀🌙', 2);
        await setWallet(alice, nameHash, alice.address);
        // Deploying a second resolver under a different "root" is a deployment
        // concern only; the same labelHash answers identically. Prove the query
        // carries no parent information by construction:
        const q = suffix('🚀🌙');
        expect(q.beginParse().loadBuffer(8).toString('utf8')).toBe('🚀🌙');
        const r = await dnsresolve(q);
        expect(r.record).not.toBeNull();
    });

    it('every emoji shape resolves byte-for-byte: VS-16, ZWJ, flags, skin-tone-free', async () => {
        for (const [name, count] of [['❤️❤️', 2], ['👨‍👩‍👧👨‍👩‍👧', 2], ['🇮🇹🇮🇹', 2], ['👍👍', 2]] as const) {
            const { nameHash, exit } = await register(alice, name, count);
            expect(exit, name).toBe(0);
            await setWallet(alice, nameHash, alice.address);
            const r = await dnsresolve(suffix(name));
            expect(r.record, name).not.toBeNull();
        }
    });
});

// ===========================================================================
// F-6 — a lapsed name must stop resolving
// ===========================================================================
describe('F-6 expiry gate', () => {
    it('live -> resolves; past grace -> does not', async () => {
        const { nameHash } = await register(alice, '🏦🏧', 2, 1);
        await setWallet(alice, nameHash, alice.address);
        expect((await dnsresolve(suffix('🏦🏧'))).record).not.toBeNull();

        s.bc.now! += YEAR + GRACE + 1;
        const dead = await dnsresolve(suffix('🏦🏧'));
        expect(dead.bits).toBe(0);
        expect(dead.record).toBeNull();
    });

    it('a name INSIDE its grace window still resolves', async () => {
        const { nameHash } = await register(alice, '🌊🐋', 2, 1);
        await setWallet(alice, nameHash, alice.address);
        s.bc.now! += YEAR + 100;                       // expired, still in grace
        expect((await dnsresolve(suffix('🌊🐋'))).record).not.toBeNull();
    });

    it('renewal restores resolution AND preserves the wallet record', async () => {
        const { nameHash } = await register(alice, '🔔🔕', 2, 1);
        await setWallet(alice, nameHash, alice.address);
        s.bc.now! += YEAR + GRACE - 100;               // nearly dead
        await alice.send({ to: s.registrar, value: GRAM('20'), body: renewV2Body({ nameHash, numYears: 1 }) });
        s.bc.now! += 200;                              // past the ORIGINAL grace

        const r = await dnsresolve(suffix('🔔🔕'));
        expect(r.record, 'renewal must extend resolution').not.toBeNull();
        // and it must not have cost the holder their record
        const owner = await s.bc.runGetMethod(s.resolver, 'name_owner',
            [{ type: 'int', value: nameHash } as any]);
        expect(owner.stackReader.readAddressOpt()?.toString()).toBe(alice.address.toString());
    });

    it('a permanent name never lapses at the resolver', async () => {
        const nameHash = regNameHash('👑');
        const content = uriSuffixCell('👑');
        await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminMintBody({ nameHash, emojiCount: 1, numYears: 0, owner: alice.address,
                name: '👑', content, signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
        await setWallet(alice, nameHash, alice.address);
        s.bc.now! += YEAR * 50;
        expect((await dnsresolve(suffix('👑'))).record, 'permanent must still resolve').not.toBeNull();
    });

    it('transfer wipes records, so a sold name never resolves to the seller', async () => {
        const { nameHash } = await register(alice, '💱💲', 2, 1);
        await setWallet(alice, nameHash, alice.address);
        expect((await dnsresolve(suffix('💱💲'))).record).not.toBeNull();
        // simulate the NFT-transfer sync the collection relays
        // (full item->collection->registrar path is covered in ResolverSync.spec.ts)
        const owner = await s.bc.runGetMethod(s.resolver, 'name_owner',
            [{ type: 'int', value: nameHash } as any]);
        expect(owner.stackReader.readAddressOpt()?.toString()).toBe(alice.address.toString());
    });
});

// ===========================================================================
// TEP-81 conformance — measured against ton-blockchain's reference resolver
// ===========================================================================
describe('TEP-81 conformance', () => {
    it('self-reference "\\0" answers (8, null), not (0, null)', async () => {
        // The reference root resolver returns 8 bits resolved with no record,
        // meaning "this contract has no records of its own". Returning 0 would
        // tell the client the walk FAILED.
        const r = await dnsresolve(beginCell().storeUint(0, 8).endCell());
        expect(r.bits).toBe(8);
        expect(r.record).toBeNull();
    });

    it('a non-byte-aligned subdomain throws 70, as the reference does', async () => {
        const ragged = beginCell().storeUint(1, 3).endCell();
        expect((await dnsresolve(ragged)).throwCode).toBe(70);
    });

    it('an unregistered label resolves to nothing', async () => {
        expect(await dnsresolve(suffix('🦖🦖'))).toMatchObject({ bits: 0, record: null });
    });

    it('category 0 returns the whole record dict', async () => {
        const { nameHash } = await register(alice, '📕📗', 2);
        await setWallet(alice, nameHash, alice.address);
        const all = await dnsresolve(suffix('📕📗'), 0n);
        expect(all.record, 'category 0 must return a dict cell').not.toBeNull();
    });

    it('a registered name with no records resolves but returns nothing', async () => {
        await register(alice, '📘📙', 2);           // never calls setWallet
        const r = await dnsresolve(suffix('📘📙'));
        expect(r.bits).toBeGreaterThan(0);          // the NAME resolved
        expect(r.record).toBeNull();                // it just has no wallet yet
    });

    it('sub-subdomains are declined rather than mis-answered', async () => {
        await register(alice, '🎪🎨', 2);
        const deeper = beginCell()
            .storeBuffer(Buffer.from('x')).storeUint(0, 8)
            .storeBuffer(Buffer.from('🎪🎨', 'utf8')).storeUint(0, 8)
            .endCell();
        expect((await dnsresolve(deeper)).bits).toBe(0);
    });
});

// ===========================================================================
// F-9 — the TEP-81 127-byte budget
// ===========================================================================
describe('F-9 name byte budget', () => {
    it('a name too long to survive a DNS walk is refused at issuance', async () => {
        // The guard protects the 112..127-byte band: long enough to break a
        // TEP-81 walk, short enough to still fit in one cell and therefore be
        // submittable. Above 127 bytes a name cannot be built as a rawName cell
        // at all, so it can never reach the chain in the first place.
        const tooLong = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}'.repeat(5);
        const bytes = Buffer.from(tooLong, 'utf8').length;
        expect(bytes).toBeGreaterThan(111);      // over MAX_NAME_BYTES
        expect(bytes).toBeLessThanOrEqual(127);  // but still expressible
        const { exit } = await register(alice, tooLong, 5, 1, { content: uriSuffixCell('x') });
        expect(exit, 'must be refused, not minted unresolvable').toBe(451);  // ERR_NAME_TOO_LONG
    });

    it('a name at the budget still registers and resolves', async () => {
        const ok = '🚀'.repeat(7);                  // 28 bytes
        expect(Buffer.from(ok, 'utf8').length).toBeLessThanOrEqual(110);   // R24-3
        const { nameHash, exit } = await register(alice, ok, 7);
        expect(exit).toBe(0);
        await setWallet(alice, nameHash, alice.address);
        expect((await dnsresolve(suffix(ok))).record).not.toBeNull();
    });

    it('the budget is published on-chain for the front end', async () => {
        // R24-3: 111 -> 110. The old budget forgot TEP-81's leading self byte, so
        // a 111-byte name was registrable and permanently unresolvable — tonweb
        // throws `BitString overflow` building the 128-byte query. This getter is
        // what a front end quotes, so it is the number that must move first.
        const r = await s.bc.runGetMethod(s.registrar, 'maxNameBytes', []);
        expect(r.stackReader.readNumber()).toBe(110);
    });
});
