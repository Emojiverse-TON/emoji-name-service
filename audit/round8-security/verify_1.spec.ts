// verify_1.spec.ts — ADVERSARIAL VERIFICATION of the R8-1 "stub is unreachable
// under the launch parent" claim.
//
// The claim: pointing `emojiverse.ton` (a `.ton` domain ITEM) at the COLLECTION
// makes every name in the zone unresolvable, because the item eats the `\0`
// self-reference byte and the stub hard-requires it.
//
// I try to (a) make that happen, (b) make the GOOD thing happen with the SAME
// setup, and (c) find out whether the stub is genuinely "unreachable" or only
// unreachable in one of the two parent shapes.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell, contractAddress } from '@ton/core';
import { SandboxContract, TreasuryContract, createShardAccount, internal } from '@ton/sandbox';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { deployStack, GRAM, Stack } from '../_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../../wrappers/EmojiRegistrarV4';
import { setResolverBody , announceMinterBody } from '../../wrappers/EmojiNft';
import { setRecordBody, walletRecordCell, CATEGORY_WALLET } from '../../wrappers/EmojiResolverV2';
import { resolve, toInternalName, formatTrace } from '../../wrappers/tonDnsClient';
import { EMOJI_ZONE, PARENTS } from '../../integration/emojiZone';
import {
    MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_TON_COLLECTION,
    MAINNET_FOUNDATION_ITEM, cells,
} from '../fixtures/mainnetDns';

const sha256 = (x: string) => BigInt('0x' + createHash('sha256').update(x, 'utf8').digest('hex'));
const CAT_NEXT_RESOLVER = sha256('dns_next_resolver');
const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
const TAG_NEXT_RESOLVER = 0xba93;
const TAG_SMC_ADDRESS = 0x9fd3;
const PARENT_CODE = () => Cell.fromBase64(readFileSync('build/dns_parent.boc.b64', 'utf-8'));

const NAME = '\u{1F680}\u{1F319}';          // 🚀🌙
const ITEM_OWNER = Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

async function ask(at: Address, bytes: Buffer, category: bigint = CATEGORY_WALLET) {
    const r = await s.bc.runGetMethod(at, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
        { type: 'int', value: category } as any,
    ]);
    if (r.exitCode !== 0) throw new Error(`exit_code ${r.exitCode}`);
    const e: any = r.stack[1];
    return { bits: Number((r.stack[0] as any).value), data: (e?.type === 'cell' ? e.cell : null) as Cell | null };
}

const client = async (address: string, _m: string, a: { subdomain: Buffer; category: bigint }) =>
    ask(Address.parse(address), a.subdomain, a.category);

function rec(c: Cell | null) {
    if (!c) return { tag: 0, address: null as Address | null };
    const p = c.beginParse();
    if (p.remainingBits < 16) return { tag: -1, address: null };
    const tag = p.loadUint(16);
    return { tag, address: p.remainingBits >= 267 ? p.loadAddress() : null };
}

const delegateBody = (to: Address) => beginCell()
    .storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
    .storeUint(CAT_NEXT_RESOLVER, 256)
    .storeRef(beginCell().storeUint(TAG_NEXT_RESOLVER, 16).storeAddress(to).endCell())
    .endCell();

/** Send the one owner message that turns the mainnet `.ton` item into our parent. */
async function pointLaunchParentAt(to: Address) {
    const r = await s.bc.sendMessage(internal({
        from: ITEM_OWNER, to: MAINNET_FOUNDATION_ITEM.address, value: GRAM('0.05'), body: delegateBody(to),
    }));
    const tx: any = r.transactions.find((t: any) =>
        t.inMessage?.info?.dest?.toString() === MAINNET_FOUNDATION_ITEM.address.toString()
        && !t.inMessage?.info?.bounced);
    expect(tx.description.computePhase.exitCode, 'owner message must be accepted').toBe(0);
}

/** Deploy a dns_parent in `mode` pointing at `next`. */
async function parent(mode: number, next: Address, tag: string): Promise<Address> {
    const owner = await s.bc.treasury(`p-${tag}`);
    const data = beginCell().storeAddress(owner.address).storeAddress(next).storeUint(mode, 8).endCell();
    const addr = contractAddress(0, { code: PARENT_CODE(), data });
    await s.bc.sendMessage(internal({
        from: owner.address, to: addr, value: GRAM('2'),
        body: beginCell().endCell(), stateInit: { code: PARENT_CODE(), data },
    }));
    return addr;
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    // R8-1 bootstrap wiring, exactly as R8OneAddress does it.
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.resolver) });

    for (const a of MAINNET_DNS_ACCOUNTS) {
        const { code, data } = cells(a);
        await s.bc.setShardAccount(a.address, createShardAccount({
            address: a.address, code, data, balance: GRAM('100'), workchain: a.address.workChain,
        }));
    }

    // register 🚀🌙 to alice and give it a wallet record
    const nameHash = regNameHash(NAME);
    const salt = 0xbeefn;
    const content = uriSuffixCell(NAME);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
    s.bc.now! += 120;
    await alice.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount: 2, numYears: 1, newOwner: alice.address, name: NAME, content,
            signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) });
    await alice.send({ to: s.resolver, value: GRAM('0.1'),
        body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });

    // sanity: the name really does resolve at the record contract
    const direct = await ask(s.resolver, Buffer.concat([Buffer.from(NAME, 'utf8'), Buffer.from([0])]));
    expect(rec(direct.data).tag, 'precondition: the name must resolve at the record contract').toBe(TAG_SMC_ADDRESS);
});

// ===========================================================================
describe('1. does the bad thing actually happen?', () => {
    it('item -> COLLECTION: the walk dies at the collection with resolved_bits = 0', async () => {
        await pointLaunchParentAt(s.collection);

        const res = await resolve(client, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);
        // eslint-disable-next-line no-console
        console.log('\n--- item -> COLLECTION ---\n' + formatTrace(res));

        expect(res.ok).toBe(false);
        expect(res.hops).toHaveLength(4);
        expect(res.hops[3].resolver).toBe(s.collection.toString());
        // what the collection was handed: the BARE label, no separator
        expect(Buffer.from(res.hops[3].query, 'hex').toString('utf8')).toBe(`${NAME}\0`);
        expect(res.hops[3].resolvedBits).toBe(0);
        expect(res.reason).toMatch(/not found/);
        expect(res.address).toBeNull();
    });

    it('the same bare bytes: collection says 0, record contract says the full answer', async () => {
        const bare = Buffer.concat([Buffer.from(NAME, 'utf8'), Buffer.from([0])]);
        const col = await ask(s.collection, bare);
        const res = await ask(s.resolver, bare);
        expect(col.bits).toBe(0);
        expect(col.data).toBeNull();
        expect(res.bits).toBe(bare.length * 8);
        expect(rec(res.data).address!.toString()).toBe(alice.address.toString());
    });
});

// ===========================================================================
describe('2. does the GOOD thing happen with the same setup?', () => {
    it('item -> RECORD CONTRACT: the identical walk resolves to alice', async () => {
        await pointLaunchParentAt(s.resolver);

        const res = await resolve(client, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);
        // eslint-disable-next-line no-console
        console.log('\n--- item -> RECORD CONTRACT ---\n' + formatTrace(res));

        expect(res.ok, res.reason).toBe(true);
        expect(res.address!.toString()).toBe(alice.address.toString());
        expect(res.hops.map(h => h.resolver)).toEqual([
            MAINNET_ROOT.address.toString(),
            MAINNET_TON_COLLECTION.address.toString(),
            MAINNET_FOUNDATION_ITEM.address.toString(),
            s.resolver.toString(),
        ]);
    });

    it('THE CLAIM\'S CONSEQUENCE IS WRONG: the correct wiring keeps BOTH properties at once',
        async () => {
            // The claim says recovery "forfeits the single-address property R8-1
            // exists to deliver". It does not. The parent's dns_next_resolver and
            // the address published to integrators are two independent things.
            await pointLaunchParentAt(s.resolver);

            // (a) the generic .ton chain resolves — any wallet, no integration
            const viaTon = await resolve(client, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);
            expect(viaTon.ok, viaTon.reason).toBe(true);
            expect(viaTon.address!.toString()).toBe(alice.address.toString());

            // (b) an INTEGRATED wallet holds one address — the collection — and
            //     resolves against it directly. This is literally what
            //     MyTonWallet does: strip the suffix, dnsResolve(zone.resolver, base).
            const viaZone = await resolve(client, s.collection.toString(), NAME);
            expect(viaZone.ok, viaZone.reason).toBe(true);
            expect(viaZone.address!.toString()).toBe(alice.address.toString());
            expect(viaZone.hops.map(h => h.resolver)).toEqual([
                s.collection.toString(), s.resolver.toString(),
            ]);

            // (c) and the collection is still the TEP-62 collection every indexer
            //     keys on — same address answering both jobs.
            const cd = await s.bc.runGetMethod(s.collection, 'get_collection_data', []);
            expect(cd.exitCode).toBe(0);
        });
});

// ===========================================================================
describe('3. is the stub really "unreachable"? no — only under an ITEM-shaped parent', () => {
    it('a ZONE-shaped parent (native .emoji root / .ton-collection shape) reaches it fine', async () => {
        // dns_parent mode 3 = the zone shape confirmed against mainnet: consume
        // my own label, LEAVE the trailing \0. The collection then has its
        // self-reference byte and delegates normally.
        const root = await parent(3, s.collection, 'zone');
        const res = await resolve(client, root.toString(), `${NAME}.emoji`);
        // eslint-disable-next-line no-console
        console.log('\n--- native .emoji root -> COLLECTION -> record contract ---\n' + formatTrace(res));

        expect(res.ok, res.reason).toBe(true);
        expect(res.address!.toString()).toBe(alice.address.toString());
        expect(res.hops.map(h => h.resolver)).toEqual([
            root.toString(), s.collection.toString(), s.resolver.toString(),
        ]);
        // the collection got the separator, consumed exactly it, and delegated
        expect(Buffer.from(res.hops[1].query, 'hex').toString('utf8')).toBe(`\0${NAME}\0`);
        expect(res.hops[1].resolvedBits).toBe(8);
        expect(res.hops[1].record).toBe('dns_next_resolver');
    });

    it('a chain that stacks a zone parent ABOVE the collection also works', async () => {
        // root(mode 3, "ton") -> zone(mode 3, "emojiverse") -> collection -> record
        const zone = await parent(3, s.collection, 'z2');
        const top = await parent(3, zone, 'z3');
        const res = await resolve(client, top.toString(), `${NAME}.emojiverse.ton`);
        expect(res.ok, `${res.reason}\n${formatTrace(res)}`).toBe(true);
        expect(res.address!.toString()).toBe(alice.address.toString());
    });

    it('the ITEM shape is the only one that breaks it — mode 0 reproduces without any mainnet code',
        async () => {
            const item = await parent(0, s.collection, 'item');
            const res = await resolve(client, item.toString(), NAME);
            // mode 0 eats the leading \0 and hands the bare label on
            expect(res.ok).toBe(false);
            expect(res.hops[1].resolver).toBe(s.collection.toString());
            expect(res.hops[1].resolvedBits).toBe(0);

            // same parent, pointed at the record contract instead: resolves
            const item2 = await parent(0, s.resolver, 'item2');
            const ok = await resolve(client, item2.toString(), NAME);
            expect(ok.ok, ok.reason).toBe(true);
            expect(ok.address!.toString()).toBe(alice.address.toString());
        });
});

// ===========================================================================
describe('4. what would an operator actually be told to do?', () => {
    it('the descriptor makes `resolver` and `collection` the SAME published address', () => {
        // This is the footgun the claim is really about: after R8-1 the field
        // named `resolver` holds the COLLECTION address...
        expect(EMOJI_ZONE.resolver).toBe(EMOJI_ZONE.collection);
        // ...and PARENTS is documented as pointing dns_next_resolver at it.
        expect(PARENTS.find(p => p.status === 'launch')!.fqdnSuffix).toBe('emojiverse.ton');
    });

    it('no test in the suite pins which contract a `.ton` parent must point at', async () => {
        // MainnetDnsChain and R7RootAgnostic both use s.resolver, but nothing
        // asserts that the collection is the WRONG target for an item parent.
        // Assert it here, so the operator-facing rule is mechanical:
        await pointLaunchParentAt(s.collection);
        const bad = await resolve(client, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);
        expect(bad.ok).toBe(false);

        await pointLaunchParentAt(s.resolver);
        const good = await resolve(client, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);
        expect(good.ok, good.reason).toBe(true);
    });
});
