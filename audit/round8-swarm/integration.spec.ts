// integration.spec.ts — LENS: THE RESOLVER AS SEEN BY A REAL CLIENT.
//
// Scratch/probe file. Walks names end-to-end through mainnet's real config-#4
// root, the real `.ton` collection and a real `.ton` domain item into our
// resolver, using wrappers/tonDnsClient.ts as the client.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { SandboxContract, TreasuryContract, createShardAccount, internal } from '@ton/sandbox';
import { createHash } from 'node:crypto';
import { deployStack, GRAM, Stack, exitOf } from '../_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../../wrappers/EmojiRegistrarV4';
import { setRecordBody, walletRecordCell, CATEGORY_WALLET, CATEGORY } from '../../wrappers/EmojiResolverV2';
import { resolve, toInternalName, formatTrace } from '../../wrappers/tonDnsClient';
import {
    MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_TON_COLLECTION,
    MAINNET_FOUNDATION_ITEM, cells,
} from '../fixtures/mainnetDns';

const sha256 = (x: string) => BigInt('0x' + createHash('sha256').update(x, 'utf8').digest('hex'));
const CAT_NEXT_RESOLVER = sha256('dns_next_resolver');
const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
const TAG_NEXT_RESOLVER = 0xba93;
const TAG_SMC_ADDRESS = 0x9fd3;

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;

async function ask(at: Address, bytes: Buffer, category: bigint = CATEGORY_WALLET) {
    const sub = beginCell().storeBuffer(bytes).endCell();
    const r = await s.bc.runGetMethod(at, 'dnsresolve',
        [{ type: 'slice', cell: sub } as any, { type: 'int', value: category } as any]);
    if (r.exitCode !== 0) throw new Error(`exit_code ${r.exitCode}`);
    const bits = Number((r.stack[0] as any).value);
    const e: any = r.stack[1];
    return { bits, data: (e?.type === 'cell' ? e.cell : null) as Cell | null };
}

const client = async (address: string, _m: string,
                      args: { subdomain: Buffer; category: bigint }) =>
    ask(Address.parse(address), args.subdomain, args.category);

async function register(buyer: SandboxContract<TreasuryContract>, name: string, emojiCount: number) {
    const nameHash = regNameHash(name);
    const salt = BigInt('0x' + createHash('sha256').update(name).digest('hex').slice(0, 32));
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    const r = await buyer.send({ to: s.registrar, value: GRAM('200'),
        body: revealBody({ nameHash, salt, emojiCount, numYears: 1, newOwner: buyer.address, name, content,
            signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey, 4102444800, s.registrar, buyer.address) }) });
    return { nameHash, exit: exitOf(r, s.registrar) };
}

const itemOwner = () => Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');
const delegateBody = (to: Address) => beginCell()
    .storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
    .storeUint(CAT_NEXT_RESOLVER, 256)
    .storeRef(beginCell().storeUint(TAG_NEXT_RESOLVER, 16).storeAddress(to).endCell())
    .endCell();

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    bob = await s.bc.treasury('bob');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    for (const a of MAINNET_DNS_ACCOUNTS) {
        const { code, data } = cells(a);
        await s.bc.setShardAccount(a.address, createShardAccount({
            address: a.address, code, data,
            balance: GRAM('100'), workchain: a.address.workChain,
        }));
    }
    // foundation.ton stands in for emojiverse.ton
    await s.bc.sendMessage(internal({
        from: itemOwner(), to: MAINNET_FOUNDATION_ITEM.address,
        value: GRAM('0.05'), body: delegateBody(s.resolver),
    }));
});

const ROOT = () => MAINNET_ROOT.address.toString();

// ===========================================================================
// PROBE 1 — the name exists but has NO wallet record. What does the client do?
// ===========================================================================
describe('PROBE 1: registered name with no wallet record', () => {
    it('reports what the full production walk returns', async () => {
        const { exit } = await register(alice, '❤️❤️❤️', 3);
        expect(exit).toBe(0);
        const res = await resolve(client, ROOT(), '❤️❤️❤️.foundation.ton');
        console.log('NO-RECORD WALK:\n' + formatTrace(res));
        expect(res.ok).toBe(false);
    });
});

// ===========================================================================
// PROBE 2 — prefix / suffix names
// ===========================================================================
describe('PROBE 2: one name whose bytes are a prefix of another', () => {
    it('🌙 vs 🚀🌙 vs 🌙🚀', async () => {
        const r1 = await register(alice, '🌙🚀', 2);
        const r2 = await register(bob, '🚀🌙', 2);
        console.log('reg exits', r1.exit, r2.exit);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: r1.nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        await bob.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: r2.nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(bob.address) }) });

        const a = await resolve(client, ROOT(), '🌙🚀.foundation.ton');
        const b = await resolve(client, ROOT(), '🚀🌙.foundation.ton');
        console.log('🌙🚀 ->', a.ok, a.address?.toString(), '| alice', alice.address.toString());
        console.log('🚀🌙 ->', b.ok, b.address?.toString(), '| bob  ', bob.address.toString());
        expect(a.address!.toString()).toBe(alice.address.toString());
        expect(b.address!.toString()).toBe(bob.address.toString());
    });
});

// ===========================================================================
// PROBE 3 — resolved_bits invariants over a hostile corpus, at OUR resolver
// ===========================================================================
describe('PROBE 3: resolved_bits invariants', () => {
    it('bits is 0 or n, always a multiple of 8, never > n', async () => {
        const { nameHash } = await register(alice, '🚀🌙', 2);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });

        const L = Buffer.from('🚀🌙', 'utf8');
        const Z = Buffer.from([0]);
        const corpus: Buffer[] = [
            Buffer.alloc(0),
            Z,
            Buffer.concat([Z, Z]),
            Buffer.concat([Z, Z, Z]),
            L,
            Buffer.concat([L, Z]),
            Buffer.concat([Z, L, Z]),
            Buffer.concat([Z, Z, L, Z]),
            Buffer.concat([L, Z, Z]),
            Buffer.concat([L, Z, Buffer.from('x'), Z]),
            Buffer.concat([Buffer.from('x'), Z, L, Z]),
            Buffer.concat([L.subarray(1), Z]),
            Buffer.concat([L.subarray(4), Z]),
            Buffer.concat([L.subarray(0, 4), Z]),
            Buffer.from('ton\0foundation\0🚀🌙\0', 'utf8'),
        ];
        for (const q of corpus) {
            let out: string;
            try {
                const r = await ask(s.resolver, q);
                const n = q.length * 8;
                out = `bits=${r.bits} n=${n} rec=${r.data ? 'yes' : 'no'}`;
                expect(r.bits % 8, `q=${q.toString('hex')}`).toBe(0);
                expect(r.bits, `q=${q.toString('hex')}`).toBeLessThanOrEqual(n);
                expect([0, n], `q=${q.toString('hex')}`).toContain(r.bits);
            } catch (e: any) { out = 'THREW ' + e.message; }
            console.log(`q=${JSON.stringify(q.toString('latin1'))} (${q.length}B) -> ${out}`);
        }
    });
});

// ===========================================================================
// PROBE 4 — FQDN shapes a user could type
// ===========================================================================
describe('PROBE 4: odd FQDNs through the production chain', () => {
    it('sweeps', async () => {
        const { nameHash } = await register(alice, '🚀🌙', 2);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });

        const fqdns = [
            '🚀🌙.foundation.ton',
            '🚀🌙..foundation.ton',
            '🚀🌙...foundation.ton',
            '🚀🌙.x.foundation.ton',
            'x.🚀🌙.foundation.ton',
            '.🚀🌙.foundation.ton',
            '🚀🌙.foundation.ton.',
            '🚀🌙.www.ton',
            '🚀🌙.FOUNDATION.ton',
            '🚀🌙.foundation.TON',
            '🚀🌙.ton',
        ];
        for (const f of fqdns) {
            const res = await resolve(client, ROOT(), f);
            console.log(`${f.padEnd(28)} -> ok=${res.ok} addr=${res.address?.toString() ?? '-'} `
                + `hops=${res.hops.length} reason=${res.reason ?? ''}`);
        }
        expect(true).toBe(true);
    });
});

// ===========================================================================
// PROBE 5 — category 0 (all records) through the client
// ===========================================================================
describe('PROBE 5: category 0', () => {
    it('what does the client make of the dict?', async () => {
        const { nameHash } = await register(alice, '🚀🌙', 2);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        const r = await ask(s.resolver, Buffer.from('🚀🌙\0', 'utf8'), 0n);
        console.log('cat0 bits', r.bits, 'root bits', r.data?.bits.length, 'refs', r.data?.refs.length);
        console.log('cat0 first bits hex', r.data?.bits.toString().slice(0, 40));
        const res = await resolve(client, ROOT(), '🚀🌙.foundation.ton', 0n);
        console.log('cat0 walk:', res.ok, res.address?.toString(), res.reason);
        expect(true).toBe(true);
    });
});

// ===========================================================================
// PROBE 6 — a name-owner-planted dns_next_resolver record
// ===========================================================================
describe('PROBE 6: owner plants a dns_next_resolver record on their own name', () => {
    it('does the client follow it?', async () => {
        const { nameHash } = await register(alice, '🚀🌙', 2);
        // no wallet record; instead a next-resolver record pointing at bob's wallet
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY.dnsNextResolver,
                record: beginCell().storeUint(TAG_NEXT_RESOLVER, 16).storeAddress(bob.address).endCell() }) });
        const wallet = await resolve(client, ROOT(), '🚀🌙.foundation.ton');
        console.log('wallet-cat walk:', wallet.ok, wallet.address?.toString(), wallet.reason);
        const nx = await resolve(client, ROOT(), '🚀🌙.foundation.ton', CAT_NEXT_RESOLVER);
        console.log('nextres-cat walk:', nx.ok, nx.address?.toString(), nx.reason);
        console.log(formatTrace(nx));
        expect(true).toBe(true);
    });
});

// ===========================================================================
// PROBE 7 — a real sale: does the walk follow the BUYER?
// ===========================================================================
import { transferBody, itemAddress, resyncOwnerBody , announceMinterBody } from '../../wrappers/EmojiNft';
import { resolverStorageCell } from '../../wrappers/EmojiResolverV2';
import { contractAddress } from '@ton/core';
import { RES_CODE } from '../_fixture';

async function nameOwnerAt(res: Address, h: bigint) {
    const r = await s.bc.runGetMethod(res, 'name_owner', [{ type: 'int', value: h } as any]);
    const e: any = r.stack[0];
    if (e?.type !== 'slice' && e?.type !== 'cell') return null;
    try { return (e.cell as Cell).beginParse().loadAddress(); } catch { return null; }
}

describe('PROBE 7: a sale at the contract-asserted minimum value', () => {
    it('with 3 resolvers registered, does every resolver follow the buyer?', async () => {
        // stand up two MORE resolvers so the registrar has MAX_RESOLVERS = 3
        const extra: Address[] = [];
        for (const tag of ['r2', 'r3']) {
            const t = await s.bc.treasury(tag);
            const st = resolverStorageCell({ admin: t.address, registrar: s.registrar });
            const a = contractAddress(0, { code: RES_CODE(), data: st });
            await s.bc.sendMessage(internal({ from: s.admin.address, to: a, value: GRAM('5'),
                body: beginCell().endCell(), stateInit: { code: RES_CODE(), data: st } }));
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(a) });
            extra.push(a);
        }
        const all = [s.resolver, ...extra];

        const { nameHash, exit } = await register(alice, '🚀🌙', 2);
        expect(exit).toBe(0);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });

        const before = await resolve(client, ROOT(), '🚀🌙.foundation.ton');
        console.log('BEFORE sale ->', before.ok, before.address?.toString());

        // alice sells to bob, funded at exactly the item's asserted minimum
        // (forwardTonAmount 0 + NOTIFY_VALUE 0.16 + MIN_TRANSFER_GAS 0.05)
        const item = itemAddress(s.bc as any ? (await import('../_fixture')).ITEM_CODE() : null as any, nameHash, s.collection);
        const tr = await alice.send({ to: item, value: GRAM('0.21'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address }) });
        console.log('transfer exit item:', exitOf(tr, item),
            '| collection:', exitOf(tr, s.collection), '| registrar:', exitOf(tr, s.registrar));
        for (const r of all) console.log('  resolver', r.toString().slice(0, 10),
            'exit', exitOf(tr, r), 'owner', (await nameOwnerAt(r, nameHash))?.toString());

        const after = await resolve(client, ROOT(), '🚀🌙.foundation.ton');
        console.log('AFTER sale  ->', after.ok, after.address?.toString(),
            '| alice', alice.address.toString(), '| bob', bob.address.toString());
        expect(after.address?.toString()).not.toBe(alice.address.toString());
    });
});

// ===========================================================================
// PROBE 8 — does the mainnet root prefix-match its zone labels?
// ===========================================================================
describe('PROBE 8: root zone matching', () => {
    it('sweeps near-miss TLDs', async () => {
        for (const f of ['x.tonfoo', 'x.to', 'x.tonn', 'x.tOn', 'x.ton', 'x.t.mee', 'x.tt.me']) {
            const r = await ask(MAINNET_ROOT.address, toInternalName(f));
            console.log(`${f.padEnd(12)} -> bits=${r.bits}`);
        }
        expect(true).toBe(true);
    });
});

// ===========================================================================
// PROBE 9 — a crafted record dict whose ROOT CELL looks like a dns_smc_address
// ===========================================================================
describe('PROBE 9: category-0 dict misparse', () => {
    it('two categories chosen so the dict root cell begins 0x9fd3', async () => {
        const { nameHash } = await register(alice, '🚀🌙', 2);
        // top-254-bit common prefix P = 1001100 followed by zeros
        const P = 0b1001100n << 247n;              // 254 bits
        const keyA = P << 2n;                      // ...|0|0
        const keyB = (P << 2n) | 2n;               // ...|1|0
        for (const k of [keyA, keyB]) {
            const r = await alice.send({ to: s.resolver, value: GRAM('0.1'),
                body: setRecordBody({ labelHash: nameHash, category: k,
                    record: beginCell().storeUint(0xdead, 16).endCell() }) });
            console.log('setRecord exit', exitOf(r, s.resolver));
        }
        const r0 = await ask(s.resolver, Buffer.from('🚀🌙\0', 'utf8'), 0n);
        console.log('dict root bits', r0.data?.bits.length, 'refs', r0.data?.refs.length,
            'hex', r0.data?.bits.toString().slice(0, 20));
        const res = await resolve(client, ROOT(), '🚀🌙.foundation.ton', 0n);
        console.log('CAT-0 WALK ->', JSON.stringify({ ok: res.ok, address: res.address, reason: res.reason }));
        expect(true).toBe(true);
    });
});

// ===========================================================================
// PROBE 10 — Ⓜ️ (U+24C2): registrable on chain, LOWERCASED by real wallets
// ===========================================================================
import { normalizeEmojiName } from '../../wrappers/normalization';

/** Exactly what MyTonWallet / tonweb `domainToBytes` send: the FQDN is
 *  `.toLowerCase()`d before it is split, reversed and \0-joined. */
function toInternalNameAsWalletsDo(fqdn: string): Buffer {
    return toInternalName(fqdn.toLowerCase());
}

describe('PROBE 10: the one registrable emoji with a Unicode case mapping', () => {
    it('Ⓜ️🚀 resolves from canonical bytes but NOT from what a wallet sends', async () => {
        const NAME = 'Ⓜ️🚀';
        const norm: any = normalizeEmojiName(NAME);
        console.log('canonical =', JSON.stringify(norm.canonical), 'ok', norm.ok, 'count', norm.emojiCount);
        expect(norm.ok).toBe(true);
        expect(norm.canonical).toBe(NAME);
        expect(NAME.toLowerCase()).not.toBe(NAME);

        const { nameHash, exit } = await register(alice, NAME, 2);
        console.log('register exit', exit);
        expect(exit).toBe(0);
        const sr = await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        expect(exitOf(sr, s.resolver)).toBe(0);

        // 1. exact canonical bytes — the way our own tests always ask
        const good = await resolve(client, ROOT(), `${NAME}.foundation.ton`);
        console.log('CANONICAL walk ->', good.ok, good.address?.toString());
        expect(good.ok).toBe(true);
        expect(good.address!.toString()).toBe(alice.address.toString());

        // 2. what a real wallet actually sends
        const q = toInternalNameAsWalletsDo(`${NAME}.foundation.ton`);
        console.log('wallet query hex', q.toString('hex'));
        const bad = await resolve(
            async (a, m, args) => ask(Address.parse(a), args.subdomain, args.category),
            ROOT(), '', 0n, 8) as any;
        // resolve() re-derives the query from fqdn, so drive the walk manually
        let query = q, at = ROOT(), hops = 0, addr: Address | null = null, stop = '';
        while (hops++ < 8) {
            const r = await ask(Address.parse(at), query);
            const n = query.length * 8;
            if (r.bits === 0) { stop = 'resolved_bits = 0 (name not found)'; break; }
            const p = r.data!.beginParse();
            const tag = p.loadUint(16);
            if (r.bits === n) {
                if (tag === TAG_SMC_ADDRESS) addr = p.loadAddress();
                else stop = 'terminal record tag 0x' + tag.toString(16);
                break;
            }
            at = p.loadAddress().toString();
            query = query.subarray(r.bits / 8);
        }
        console.log('WALLET walk ->', addr?.toString() ?? null, stop);
        expect(addr).toBeNull();
        expect(stop).toMatch(/not found/);
    });
});
