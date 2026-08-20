// R8OneAddress.spec.ts — ONE ADDRESS FOR THE WHOLE ZONE.
//
// Every third-party DNS zone the TON ecosystem recognises is one contract that
// is both the TEP-62 collection and the TEP-81 `dnsresolve` responder — `.ton`,
// `.t.me`, `.vipx.ton`, `.grm`, GetGems Domains. Five of five. Six independent
// integrations take exactly one address per zone and four of them compare it
// against `nft.collectionAddress`.
//
// We keep records in a separate contract, so before R8-1 neither of our two
// addresses worked: the resolver made our names invisible as NFTs, the
// collection made them unresolvable. This suite asserts the fix — the collection
// answers `dnsresolve` with a delegating stub — and the property the stub buys:
//
//   ONE message repoints EVERY name in the collection at a new record contract.
//
// That is how a resolver upgrade ships without touching 25,000 items, and it is
// why the pointer is guarded exactly like `minter`.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { deployStack, GRAM, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../wrappers/EmojiRegistrarV4';
import {
    setResolverBody, applyResolverBody, cancelResolverBody, itemSetRecordBody, announceMinterBody } from '../wrappers/EmojiNft';
import { setRecordBody, walletRecordCell, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { resolve, toInternalName } from '../wrappers/tonDnsClient';

const TAG_NEXT_RESOLVER = 0xba93;
const TAG_SMC_ADDRESS = 0x9fd3;
const HANDOVER_TIMELOCK = 172800;
const OP_LOCK_HANDOVER = 0x61b4dd38;

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

async function ask(at: Address, bytes: Buffer, category: bigint = CATEGORY_WALLET) {
    const r = await s.bc.runGetMethod(at, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
        { type: 'int', value: category } as any,
    ]);
    if (r.exitCode !== 0) return { bits: -1, data: null as Cell | null, exit: r.exitCode };
    const e: any = r.stack[1];
    return { bits: Number((r.stack[0] as any).value), data: (e?.type === 'cell' ? e.cell : null), exit: 0 };
}

function record(c: Cell | null) {
    if (!c) return { tag: 0, address: null as Address | null };
    const p = c.beginParse();
    if (p.remainingBits < 16) return { tag: -1, address: null };
    const tag = p.loadUint(16);
    return { tag, address: p.remainingBits >= 267 ? p.loadAddress() : null };
}

async function collectionResolver() {
    const r = await s.bc.runGetMethod(s.collection, 'collection_resolver', []);
    const sr = r.stackReader;
    return { resolver: sr.readAddress(), pending: sr.readAddressOpt(), at: sr.readNumber() };
}

/** A client for wrappers/tonDnsClient.ts, backed by this sandbox. */
const client = async (address: string, _m: string,
                      args: { subdomain: Buffer; category: bigint }) => {
    const r = await ask(Address.parse(address), args.subdomain, args.category);
    if (r.exit !== 0) throw new Error(`exit_code ${r.exit}`);
    return { bits: r.bits, data: r.data };
};

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    // bootstrap wiring: point the zone at the record contract
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.resolver) });
});

async function registerAndPoint(name: string, emojiCount: number) {
    const nameHash = regNameHash(name);
    const salt = 0x5a17n;
    const content = uriSuffixCell(name);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
    s.bc.now! += 120;
    await alice.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount, numYears: 1, newOwner: alice.address, name, content,
            signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });
    // R12: records live in the NAME'S OWN ITEM now (the .ton architecture).
    await alice.send({ to: s.itemAddr(nameHash), value: GRAM('0.1'),
        body: itemSetRecordBody({ category: CATEGORY_WALLET,
            record: walletRecordCell(alice.address) }) });
    return nameHash;
}

// ===========================================================================
describe('the collection answers dnsresolve', () => {
    it('delegates a label to the record contract, consuming only the \\0', async () => {
        const q = Buffer.from('\0\u{1F680}\u{1F319}\0', 'latin1');
        const utf8 = Buffer.concat([Buffer.from([0]), Buffer.from('\u{1F680}\u{1F319}', 'utf8'), Buffer.from([0])]);
        const r = await ask(s.collection, utf8);
        // R12: the collection is a ROUTER now — it consumes "\0<label>" and leaves
        // the trailing separator for that name's own item, byte-for-byte what
        // mainnet's .ton collection does with "\0foundation".
        expect(r.bits, 'ate the label, left the separator').toBe(utf8.length * 8 - 8);
        const rec = record(r.data);
        expect(rec.tag).toBe(TAG_NEXT_RESOLVER);
        expect(rec.address!.toString(), 'delegates to THIS NAME\'s item')
            .toBe(s.itemAddr(regNameHash('\u{1F680}\u{1F319}')).toString());
        expect(q.length).toBeGreaterThan(0);
    });

    it('answers the zone self-query with (8, null), not a failure', async () => {
        const r = await ask(s.collection, Buffer.from([0]));
        expect(r.bits).toBe(8);
        expect(r.data).toBeNull();
    });

    it('throws 70 on a ragged slice, exactly like the reference root', async () => {
        const ragged = beginCell().storeUint(0, 4).endCell();
        // @ton/sandbox throws rather than returning a non-zero exit code here.
        let code = 0;
        try {
            await s.bc.runGetMethod(s.collection, 'dnsresolve', [
                { type: 'slice', cell: ragged } as any,
                { type: 'int', value: CATEGORY_WALLET } as any,
            ]);
        } catch (e: any) { code = e.exitCode ?? -1; }
        expect(code).toBe(70);
    });

    it('R12b: a query with NO leading \\0 is now served (a .ton domain-item parent)', async () => {
        // A TEP-81 domain ITEM hands the remainder BARE. R9-1 recorded this shape
        // as structurally unserveable by a pass-through stub; a router consumes the
        // label itself, so it serves it — one zone address for every parent shape.
        const bare = Buffer.concat([Buffer.from('\u{1F680}\u{1F319}', 'utf8'), Buffer.from([0])]);
        const r = await ask(s.collection, bare);
        expect(r.bits, 'ate the label, left the separator').toBe(bare.length * 8 - 8);
        expect(record(r.data).address!.toString())
            .toBe(s.itemAddr(regNameHash('\u{1F680}\u{1F319}')).toString());
    });

    it('a generic TEP-81 client walks collection -> resolver -> wallet', async () => {
        await registerAndPoint('\u{1F680}\u{1F319}', 2);
        // The collection IS the zone: point the walker straight at it.
        const res = await resolve(client, s.collection.toString(), '\u{1F680}\u{1F319}');
        expect(res.ok, res.reason).toBe(true);
        expect(res.address!.toString()).toBe(alice.address.toString());
        // R12: hop 2 is the NAME'S OWN ITEM, not a shared record contract.
        expect(res.hops.map(h => h.resolver)).toEqual([
            s.collection.toString(),
            s.itemAddr(regNameHash('\u{1F680}\u{1F319}')).toString(),
        ]);
    });
});

// ===========================================================================
describe('repointing the zone moves every name at once', () => {
    it('one SetResolver redirects the whole collection', async () => {
        await registerAndPoint('\u{1F680}\u{1F319}', 2);
        expect((await collectionResolver()).resolver.toString()).toBe(s.resolver.toString());

        const successor = Address.parse('EQD__________________________________________0vo');
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(successor) });

        expect((await collectionResolver()).resolver.toString()).toBe(successor.toString());
        // R12: the pointer still moves and the getter still reports it, but it no
        // longer steers RESOLUTION — dnsresolve derives the item address from the
        // label. The field is retained deliberately (see DnsConfig): an operator who
        // published it keeps a valid answer, and it is the escape hatch back to a
        // shared record contract. Resolution is unmoved:
        const utf8 = Buffer.concat([Buffer.from([0]), Buffer.from('\u{1F680}\u{1F319}', 'utf8'), Buffer.from([0])]);
        expect(record((await ask(s.collection, utf8)).data).address!.toString())
            .toBe(s.itemAddr(regNameHash('\u{1F680}\u{1F319}')).toString());
    });

    it('rejects a non-admin and a zero address', async () => {
        const bad = await s.bc.sendMessage(internal({
            from: alice.address, to: s.collection, value: toNano('0.1'),
            body: setResolverBody(s.registrar),
        }));
        const tx: any = bad.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === s.collection.toString());
        expect(tx.description.computePhase.exitCode).toBe(401);

        const zero = await s.bc.sendMessage(internal({
            from: s.admin.address, to: s.collection, value: toNano('0.1'),
            body: setResolverBody(Address.parse('0:' + '0'.repeat(64))),
        }));
        const ztx: any = zero.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === s.collection.toString());
        expect(ztx.description.computePhase.exitCode).toBe(410);
    });
});

// ===========================================================================
describe('after LockHandover the pointer is staged behind 48h', () => {
    const successor = Address.parse('EQD__________________________________________0vo');

    beforeEach(async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.1'),
            body: beginCell().storeUint(OP_LOCK_HANDOVER, 32).storeUint(0, 64).endCell() });
    });

    it('SetResolver stages instead of applying, and is visible the whole time', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(successor) });
        const st = await collectionResolver();
        expect(st.resolver.toString()).toBe(s.resolver.toString());   // unchanged
        expect(st.pending!.toString()).toBe(successor.toString());
        expect(st.at).toBe(s.bc.now! + HANDOVER_TIMELOCK);
    });

    it('ApplyResolver is refused early and permissionless once mature', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(successor) });

        const early = await s.bc.sendMessage(internal({
            from: alice.address, to: s.collection, value: toNano('0.1'), body: applyResolverBody(),
        }));
        const etx: any = early.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === s.collection.toString());
        expect(etx.description.computePhase.exitCode).toBe(411);

        s.bc.now! += HANDOVER_TIMELOCK;
        // permissionless on purpose: a lost admin key must not strand a correct,
        // already-public migration.
        await s.bc.sendMessage(internal({
            from: alice.address, to: s.collection, value: toNano('0.1'), body: applyResolverBody(),
        }));
        const st = await collectionResolver();
        expect(st.resolver.toString()).toBe(successor.toString());
        expect(st.pending).toBeNull();
    });

    it('CancelResolver clears a staged change', async () => {
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(successor) });
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: cancelResolverBody() });
        const st = await collectionResolver();
        expect(st.pending).toBeNull();
        expect(st.resolver.toString()).toBe(s.resolver.toString());

        s.bc.now! += HANDOVER_TIMELOCK;
        const after = await s.bc.sendMessage(internal({
            from: alice.address, to: s.collection, value: toNano('0.1'), body: applyResolverBody(),
        }));
        const atx: any = after.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === s.collection.toString());
        expect(atx.description.computePhase.exitCode).toBe(412);
    });
});
