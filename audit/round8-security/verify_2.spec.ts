// verify_2.spec.ts — ADVERSARIAL VERIFICATION of the R8-5 "\0 prepend" claim.
//
// CLAIM UNDER TEST: wrappers/tonDnsClient.ts:128 prepends \0 unconditionally, so
// the longest legal name (MAX_NAME_BYTES = 111) under the launch parent produces
// a 128-byte first query = 1024 bits, one bit over a cell, and cannot be asked
// at all.
//
// I do not reuse the other agent's name, helpers or assertions. The name below
// was found by an independent search over wrappers/emoji-table.json for a
// 7-cluster combination whose CANONICAL form is exactly 111 bytes, and a
// 110-byte sibling for the control.
//
// Structure, in order:
//   A. arithmetic, independently derived
//   B. the name is really sellable (chain + off-chain signer path)
//   C. the resolver really holds it (the GOOD thing, at the last hop)
//   D. the shipped client through the production chain (the BAD thing)
//   E. controls: 110-byte sibling, prepend removed, tonweb's guard restored
//   F. scope: which entry points are actually affected

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { SandboxContract, TreasuryContract, createShardAccount, internal } from '@ton/sandbox';
import { createHash } from 'node:crypto';
import { deployStack, GRAM, Stack } from '../_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../../wrappers/EmojiRegistrarV4';
import { setResolverBody , announceMinterBody } from '../../wrappers/EmojiNft';
import { setRecordBody, walletRecordCell, CATEGORY_WALLET } from '../../wrappers/EmojiResolverV2';
import { resolve, toInternalName, DNS_SMC_ADDRESS_TAG, DNS_NEXT_RESOLVER_TAG } from '../../wrappers/tonDnsClient';
import { normalizeEmojiName, MAX_NAME_BYTES } from '../../wrappers/normalization';
import {
    MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_TON_COLLECTION,
    MAINNET_FOUNDATION_ITEM, cells,
} from '../fixtures/mainnetDns';

const sha256 = (s: string) => BigInt('0x' + createHash('sha256').update(s, 'utf8').digest('hex'));
const CAT_NEXT_RESOLVER = sha256('dns_next_resolver');
const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
const ITEM_OWNER = Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');

// Found by searching the frozen table (not copied from the other agent).
// 3 x ⌚ (3B) + 👨‍👦‍👦 (18B) + 3 x 🏴󠁧󠁢󠁥󠁮󠁧󠁿 (28B) = 9 + 18 + 84 = 111 bytes, 7 clusters.
const NAME_111 = '\u{231A}\u{231A}\u{231A}'
    + '\u{1F468}\u{200D}\u{1F466}\u{200D}\u{1F466}'
    + '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'.repeat(3);
// same shape, one byte shorter: 👁️‍🗨️ is 17B where 👨‍👦‍👦 is 18B.
const NAME_110 = '\u{231A}\u{231A}\u{231A}'
    + '\u{1F441}\u{FE0F}\u{200D}\u{1F5E8}\u{FE0F}'
    + '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'.repeat(3);

const B = (s: string) => Buffer.byteLength(s, 'utf8');

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

/** Raw dnsresolve. Returns exit=-1 if the SLICE could not even be built. */
async function ask(at: Address, bytes: Buffer, category: bigint = CATEGORY_WALLET) {
    let sub: Cell;
    try {
        sub = beginCell().storeBuffer(bytes).endCell();
    } catch (e: any) {
        return { bits: -1, data: null as Cell | null, exit: -1, build: e.message as string };
    }
    const r = await s.bc.runGetMethod(at, 'dnsresolve',
        [{ type: 'slice', cell: sub } as any, { type: 'int', value: category } as any]);
    if (r.exitCode !== 0) return { bits: -1, data: null as Cell | null, exit: r.exitCode, build: '' };
    const e: any = r.stack[1];
    return {
        bits: Number((r.stack[0] as any).value),
        data: (e?.type === 'cell' ? e.cell : null) as Cell | null,
        exit: 0, build: '',
    };
}

const client = async (address: string, _m: string, a: { subdomain: Buffer; category: bigint }) => {
    const r = await ask(Address.parse(address), a.subdomain, a.category);
    if (r.exit !== 0) throw new Error(r.build || `exit_code ${r.exit}`);
    return { bits: r.bits, data: r.data };
};

function tagOf(c: Cell | null) {
    if (!c) return 0;
    const p = c.beginParse();
    if (p.remainingBits < 16) return -1;
    return p.loadUint(16);
}
function addrOf(c: Cell | null): Address | null {
    if (!c) return null;
    const p = c.beginParse();
    p.loadUint(16);
    return p.remainingBits >= 267 ? p.loadAddress() : null;
}

function exitTo(r: { transactions: any[] }, to: Address): number {
    const tx = r.transactions.find((t: any) =>
        t.inMessage?.info?.dest?.toString() === to.toString() && !t.inMessage?.info?.bounced);
    if (!tx) throw new Error(`no tx to ${to.toString()}`);
    return tx.description?.computePhase?.exitCode ?? -1;
}

/** Full commit/reveal with a REAL signer attestation. Returns the reveal exit code. */
async function buy(name: string, emojiCount: number, salt: bigint) {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
    s.bc.now! += 120;
    const res = await alice.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount, numYears: 1, newOwner: alice.address, name, content,
            signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) });
    await alice.send({ to: s.resolver, value: GRAM('0.1'),
        body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
            record: walletRecordCell(alice.address) }) });
    return { nameHash, exit: exitTo(res as any, s.registrar) };
}

/** Point the production foundation.ton item at our resolver. One owner message. */
async function delegate() {
    const r = await s.bc.sendMessage(internal({
        from: ITEM_OWNER, to: MAINNET_FOUNDATION_ITEM.address, value: GRAM('0.05'),
        body: beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
            .storeUint(CAT_NEXT_RESOLVER, 256)
            .storeRef(beginCell().storeUint(DNS_NEXT_RESOLVER_TAG, 16).storeAddress(s.resolver).endCell())
            .endCell(),
    }));
    expect(exitTo(r, MAINNET_FOUNDATION_ITEM.address)).toBe(0);
}

/**
 * My own walker. Byte-for-byte the algorithm in wrappers/tonDnsClient.ts, with
 * the leading-\0 policy as a parameter, so the prepend is the ONLY variable
 * between runs. `guard` = tonweb's `domainToBytes` rule, corrected to bytes.
 */
async function walk(root: string, fqdn: string, mode: 'always' | 'never' | 'guard') {
    const internalName = toInternalName(fqdn);
    const prepend = mode === 'always' || (mode === 'guard' && internalName.length <= 126);
    let query = prepend ? Buffer.concat([Buffer.from([0]), internalName]) : internalName;
    let at = root;
    const asked: number[] = [];
    for (let i = 0; i < 8; i++) {
        const n = query.length * 8;
        asked.push(query.length);
        const r = await ask(Address.parse(at), query, CATEGORY_WALLET);
        if (r.exit !== 0) return { ok: false, address: null as Address | null, asked, why: r.build || `exit ${r.exit}` };
        if (r.bits === 0) return { ok: false, address: null, asked, why: 'not found' };
        if (r.bits === n) {
            return tagOf(r.data) === DNS_SMC_ADDRESS_TAG
                ? { ok: true, address: addrOf(r.data), asked, why: '' }
                : { ok: false, address: null, asked, why: `terminal tag ${tagOf(r.data)}` };
        }
        if (tagOf(r.data) !== DNS_NEXT_RESOLVER_TAG) return { ok: false, address: null, asked, why: 'no next resolver' };
        query = query.subarray(r.bits / 8);
        at = addrOf(r.data)!.toString();
    }
    return { ok: false, address: null, asked, why: 'too many hops' };
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.resolver) });
    for (const a of MAINNET_DNS_ACCOUNTS) {
        const { code, data } = cells(a);
        await s.bc.setShardAccount(a.address, createShardAccount({
            address: a.address, code, data, balance: GRAM('100'), workchain: a.address.workChain,
        }));
    }
});

// ===========================================================================
// A. ARITHMETIC — derived here, not taken on trust
// ===========================================================================
describe('A. the budget, recomputed', () => {
    it('my 111-byte name really is 111 bytes and 7 clusters, canonical as typed', () => {
        expect(B(NAME_111)).toBe(111);
        expect(B(NAME_111)).toBe(MAX_NAME_BYTES);
        expect(B(NAME_110)).toBe(110);
        const a: any = normalizeEmojiName(NAME_111);
        const b: any = normalizeEmojiName(NAME_110);
        expect(a.ok, `111: ${a.reason}`).toBe(true);
        expect(b.ok, `110: ${b.reason}`).toBe(true);
        expect(a.emojiCount).toBe(7);
        expect(b.emojiCount).toBe(7);
        // canonical === typed, so nothing below can be blamed on normalisation
        expect(a.canonical).toBe(NAME_111);
        expect(b.canonical).toBe(NAME_110);
    });

    it('foundation.ton is a byte-exact stand-in for the launch parent emojiverse.ton', () => {
        expect('foundation'.length).toBe('emojiverse'.length);
        expect(toInternalName(`${NAME_111}.foundation.ton`).length)
            .toBe(toInternalName(`${NAME_111}.emojiverse.ton`).length);
    });

    it('the internal name fills a cell EXACTLY, leaving no room for the prefix', () => {
        const withoutPrefix = toInternalName(`${NAME_111}.emojiverse.ton`);
        expect(withoutPrefix.length).toBe(127);          // "ton\0emojiverse\0<111>\0"
        expect(withoutPrefix.length * 8).toBe(1016);     // fits: 1016 <= 1023
        expect((withoutPrefix.length + 1) * 8).toBe(1024); // with the prefix: over
        expect(1024).toBeGreaterThan(1023);
        // and the 110-byte sibling has exactly one bit-byte of headroom
        expect((toInternalName(`${NAME_110}.emojiverse.ton`).length + 1) * 8).toBe(1016);
    });

    it('a 1024-bit slice is simply not constructible', () => {
        const ok = () => beginCell().storeBuffer(Buffer.alloc(127)).endCell();
        expect(ok().bits.length).toBe(1016);
        expect(() => beginCell().storeBuffer(Buffer.alloc(128)).endCell()).toThrow();
    });
});

// ===========================================================================
// B. THE NAME IS SELLABLE — both gates say yes
// ===========================================================================
describe('B. the chain sells this name', () => {
    it('registers at exit 0 with a real attestation, and maxNameBytes() agrees', async () => {
        const r = await s.bc.runGetMethod(s.registrar, 'maxNameBytes', []);
        expect(r.stackReader.readNumber()).toBe(111);
        const { exit } = await buy(NAME_111, 7, 0xc0ffeen);
        expect(exit, 'a 111-byte 7-emoji name must be registrable').toBe(0);
    });

    it('the 110-byte sibling registers too, so the pair differ only in length', async () => {
        expect((await buy(NAME_110, 7, 0xc0ffefn)).exit).toBe(0);
    });
});

// ===========================================================================
// C. THE GOOD THING — the record is really there, at the last hop
// ===========================================================================
describe('C. the record exists and the resolver answers for it', () => {
    it('our resolver returns alice for the 112-byte bare query the item hands down', async () => {
        await buy(NAME_111, 7, 0xc0ffeen);
        const bare = Buffer.concat([Buffer.from(NAME_111, 'utf8'), Buffer.from([0])]);
        expect(bare.length).toBe(112);
        const r = await ask(s.resolver, bare);
        expect(r.exit).toBe(0);
        expect(r.bits).toBe(896);                       // 112 * 8
        expect(tagOf(r.data)).toBe(DNS_SMC_ADDRESS_TAG);
        expect(addrOf(r.data)!.toString()).toBe(alice.address.toString());
    });
});

// ===========================================================================
// D. THE BAD THING — the shipped client, the production chain
// ===========================================================================
describe('D. wrappers/tonDnsClient.ts under the launch parent', () => {
    it('DEFECT: the 111-byte name cannot even be ASKED — the walk dies before hop 0', async () => {
        await buy(NAME_111, 7, 0xc0ffeen);
        await delegate();

        const res = await resolve(client, MAINNET_ROOT.address.toString(), `${NAME_111}.foundation.ton`);
        expect(res.ok).toBe(false);
        expect(res.address).toBeNull();
        // one "hop" recorded, and it was never actually asked: resolvedBits = -1
        expect(res.hops).toHaveLength(1);
        expect(res.hops[0].resolver).toBe(MAINNET_ROOT.address.toString());
        expect(res.hops[0].resolvedBits).toBe(-1);
        expect(res.reason).toMatch(/1024 > 1023/);
        // the query it tried to build was 128 bytes
        expect(Buffer.from(res.hops[0].query, 'hex').length).toBe(128);
        expect(Buffer.from(res.hops[0].query, 'hex')[0]).toBe(0);
    });

    it('and the same holds for the real launch suffix .emojiverse.ton', async () => {
        // no chain needed: the failure is in constructing the FIRST query.
        await buy(NAME_111, 7, 0xc0ffeen);
        const res = await resolve(client, MAINNET_ROOT.address.toString(), `${NAME_111}.emojiverse.ton`);
        expect(res.ok).toBe(false);
        expect(res.hops[0].resolvedBits).toBe(-1);
        expect(res.reason).toMatch(/overflow/i);
    });
});

// ===========================================================================
// E. CONTROLS — is it the prepend, or is it my setup?
// ===========================================================================
describe('E. controls', () => {
    it('CONTROL 1: the 110-byte sibling resolves to alice through the identical chain', async () => {
        await buy(NAME_110, 7, 0xc0ffefn);
        await delegate();
        const res = await resolve(client, MAINNET_ROOT.address.toString(), `${NAME_110}.foundation.ton`);
        expect(res.ok, res.reason).toBe(true);
        expect(res.address!.toString()).toBe(alice.address.toString());
        expect(res.hops).toHaveLength(4);
        expect(res.hops.map(h => h.resolver)).toEqual([
            MAINNET_ROOT.address.toString(),
            MAINNET_TON_COLLECTION.address.toString(),
            MAINNET_FOUNDATION_ITEM.address.toString(),
            s.resolver.toString(),
        ]);
        // the cliff is one byte wide: 127-byte first query is fine, 128 is not
        expect(Buffer.from(res.hops[0].query, 'hex').length).toBe(127);
    });

    it('CONTROL 2: with the prepend REMOVED, the 111-byte name resolves to alice', async () => {
        await buy(NAME_111, 7, 0xc0ffeen);
        await delegate();
        const r = await walk(MAINNET_ROOT.address.toString(), `${NAME_111}.foundation.ton`, 'never');
        expect(r.ok, r.why).toBe(true);
        expect(r.address!.toString()).toBe(alice.address.toString());
        // root eats "ton" (24 bits), collection eats "\0foundation" (88), item eats "\0" (8)
        expect(r.asked).toEqual([127, 124, 113, 112]);
    });

    it('CONTROL 3: with tonweb\'s guard restored, BOTH lengths resolve to alice', async () => {
        await buy(NAME_111, 7, 0xc0ffeen);
        await buy(NAME_110, 7, 0xc0ffefn);
        await delegate();
        const long = await walk(MAINNET_ROOT.address.toString(), `${NAME_111}.foundation.ton`, 'guard');
        const short = await walk(MAINNET_ROOT.address.toString(), `${NAME_110}.foundation.ton`, 'guard');
        expect(long.ok, long.why).toBe(true);
        expect(short.ok, short.why).toBe(true);
        expect(long.address!.toString()).toBe(alice.address.toString());
        expect(short.address!.toString()).toBe(alice.address.toString());
        expect(long.asked[0]).toBe(127);    // guard fired: no prefix
        expect(short.asked[0]).toBe(127);   // guard did not fire: 126 + 1
    });

    it('CONTROL 4: the guard does NOT break the collection zone, which needs the \\0', async () => {
        await buy(NAME_111, 7, 0xc0ffeen);
        // R8-1: the collection refuses a bare query outright.
        const bare = Buffer.concat([Buffer.from(NAME_111, 'utf8'), Buffer.from([0])]);
        expect((await ask(s.collection, bare)).bits).toBe(0);
        // the guard keeps the prefix here (112 <= 126) and the walk works
        const g = await walk(s.collection.toString(), NAME_111, 'guard');
        expect(g.ok, g.why).toBe(true);
        expect(g.address!.toString()).toBe(alice.address.toString());
        expect(g.asked).toEqual([113, 112]);
        // ...whereas removing the prepend outright would break it
        const n = await walk(s.collection.toString(), NAME_111, 'never');
        expect(n.ok).toBe(false);
    });
});

// ===========================================================================
// F. SCOPE — how wide is the blast radius, honestly
// ===========================================================================
describe('F. which entry points are affected', () => {
    it('shipped client: collection-as-zone is FINE, the deep parent is not', async () => {
        await buy(NAME_111, 7, 0xc0ffeen);
        await delegate();
        const direct = await resolve(client, s.collection.toString(), NAME_111);
        expect(direct.ok, direct.reason).toBe(true);
        expect(direct.address!.toString()).toBe(alice.address.toString());

        const deep = await resolve(client, MAINNET_ROOT.address.toString(), `${NAME_111}.foundation.ton`);
        expect(deep.ok).toBe(false);
    });

    it('the affected band is exactly one length: 111 bytes and nothing else', async () => {
        // walk every label length the registrar can sell and see which first
        // queries the shipped client can build at all.
        const broken: number[] = [];
        for (let len = 100; len <= 111; len++) {
            const q = Buffer.concat([Buffer.from([0]), Buffer.alloc(15), Buffer.alloc(len + 1)]);
            try { beginCell().storeBuffer(q).endCell(); } catch { broken.push(len); }
        }
        expect(broken).toEqual([111]);
    });
});
