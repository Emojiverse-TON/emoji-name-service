// r8_stub.spec.ts — ADVERSARIAL LENS: the R8-1 `dnsresolve` stub on the COLLECTION.
//
// The collection had no get-method that took caller-supplied bytes until R8-1.
// Now it has one, it is the address published to every integrator
// (integration/emojiZone.ts EMOJI_ZONE.resolver), and it is the first thing a
// wallet touches when a user types a name. Three questions:
//
//   1. INVARIANTS. Is resolved_bits always 0 or 8, never > the query length?
//      Can hostile bytes make it throw anything other than 70? Is gas flat?
//   2. COMPOSITION. Root -> collection stub -> resolver, over the REAL mainnet
//      bytecode in tests/fixtures/mainnetDns.ts. Does the walk ever end
//      somewhere the user did not intend?
//   3. AGREEMENT. Can the stub and the resolver disagree about which label was
//      asked for?
//
// Read-only. Nothing here mutates a .tolk file or rebuilds.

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
import {
    MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_TON_COLLECTION,
    MAINNET_FOUNDATION_ITEM, cells,
} from '../fixtures/mainnetDns';

const sha256 = (x: string) => BigInt('0x' + createHash('sha256').update(x, 'utf8').digest('hex'));
const CAT_NEXT_RESOLVER = sha256('dns_next_resolver');
const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
const TAG_NEXT_RESOLVER = 0xba93;
const TAG_SMC_ADDRESS = 0x9fd3;
const NAME = '\u{1F680}\u{1F319}';           // 🚀🌙
const ITEM_OWNER = () => Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

interface Ask { bits: number; data: Cell | null; exit: number; gas: bigint }

/** Ask any account's dnsresolve with a RAW cell, so ragged/ref-bearing slices
 *  are expressible. Never throws — an exception is reported as an exit code. */
async function askCell(at: Address, sub: Cell, category: bigint = CATEGORY_WALLET): Promise<Ask> {
    try {
        const r = await s.bc.runGetMethod(at, 'dnsresolve', [
            { type: 'slice', cell: sub } as any,
            { type: 'int', value: category } as any,
        ]);
        if (r.exitCode !== 0) return { bits: -1, data: null, exit: r.exitCode, gas: r.gasUsed };
        const e: any = r.stack[1];
        return {
            bits: Number((r.stack[0] as any).value),
            data: e?.type === 'cell' ? e.cell : null,
            exit: 0, gas: r.gasUsed,
        };
    } catch (e: any) {
        return { bits: -1, data: null, exit: e.exitCode ?? -999, gas: e.gasUsed ?? 0n };
    }
}

const askBytes = (at: Address, b: Buffer, c: bigint = CATEGORY_WALLET) =>
    askCell(at, beginCell().storeBuffer(b).endCell(), c);

function record(c: Cell | null) {
    if (!c) return { tag: 0, address: null as Address | null };
    const p = c.beginParse();
    if (p.remainingBits < 16) return { tag: -1, address: null };
    const tag = p.loadUint(16);
    return { tag, address: p.remainingBits >= 267 ? p.loadAddress() : null };
}

/** A GetMethod for wrappers/tonDnsClient.ts, backed by this sandbox. */
const client = async (address: string, _m: string,
                      args: { subdomain: Buffer; category: bigint }) => {
    const r = await askBytes(Address.parse(address), args.subdomain, args.category);
    if (r.exit !== 0) throw new Error(`exit_code ${r.exit}`);
    return { bits: r.bits, data: r.data };
};

async function register(name: string, emojiCount: number, salt = 0x5a17n) {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
    s.bc.now! += 120;
    await alice.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount, numYears: 1, newOwner: alice.address,
            name, content,
            signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey,
                                         4102444800, s.registrar, alice.address) }) });
    await alice.send({ to: s.resolver, value: GRAM('0.1'),
        body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                              record: walletRecordCell(alice.address) }) });
    return nameHash;
}

/** `change_dns_record` on a `.ton` domain item: point its dns_next_resolver at `to`. */
const delegateBody = (to: Address) => beginCell()
    .storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
    .storeUint(CAT_NEXT_RESOLVER, 256)
    .storeRef(beginCell().storeUint(TAG_NEXT_RESOLVER, 16).storeAddress(to).endCell())
    .endCell();

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    // bootstrap wiring, exactly as docs/LAUNCH_READINESS.md step 1 does it
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.resolver) });
});

// ===========================================================================
// 1. THE STUB UNDER HOSTILE BYTES
// ===========================================================================
describe('r8-stub · invariants under hostile slices', () => {
    it('resolved_bits is ALWAYS 0 or 8 and never exceeds the query length', async () => {
        const cases: { what: string; cell: Cell }[] = [];
        // empty
        cases.push({ what: 'empty', cell: beginCell().endCell() });
        // 1..127 bytes of \0, and of \0 followed by junk, and of junk
        for (const n of [1, 2, 3, 8, 64, 126, 127]) {
            cases.push({ what: `${n}x\\0`, cell: beginCell().storeBuffer(Buffer.alloc(n, 0)).endCell() });
            cases.push({ what: `\\0+${n}xFF`,
                cell: beginCell().storeBuffer(Buffer.concat([Buffer.from([0]), Buffer.alloc(n - 1 > 0 ? n - 1 : 1, 0xff)])).endCell() });
            cases.push({ what: `${n}xFF`,
                cell: beginCell().storeBuffer(Buffer.alloc(n, 0xff)).endCell() });
        }
        // slices carrying refs (data byte-aligned, refs must be ignored)
        cases.push({ what: '\\0 + 4 refs', cell: beginCell().storeUint(0, 8)
            .storeRef(beginCell().endCell()).storeRef(beginCell().endCell())
            .storeRef(beginCell().endCell()).storeRef(beginCell().endCell()).endCell() });
        cases.push({ what: '0 bits + 1 ref',
            cell: beginCell().storeRef(beginCell().storeUint(0xdead, 16).endCell()).endCell() });
        cases.push({ what: '\\0label\\0 + ref',
            cell: beginCell().storeBuffer(Buffer.concat([Buffer.from([0]), Buffer.from(NAME, 'utf8'), Buffer.from([0])]))
                .storeRef(beginCell().storeUint(1, 8).endCell()).endCell() });
        // 1016 bits = 127 bytes, the widest byte-aligned slice a cell can hold
        cases.push({ what: '1016 bits leading \\0',
            cell: beginCell().storeBuffer(Buffer.concat([Buffer.from([0]), Buffer.alloc(126, 0x41)])).endCell() });
        // an 8-bit slice whose first byte is 0, and one whose first byte is not
        cases.push({ what: 'exactly \\0', cell: beginCell().storeUint(0, 8).endCell() });
        cases.push({ what: 'exactly 0x41', cell: beginCell().storeUint(0x41, 8).endCell() });

        const seen = new Set<number>();
        for (const c of cases) {
            const n = c.cell.bits.length;
            const r = await askCell(s.collection, c.cell);
            expect(r.exit, `${c.what} must not throw`).toBe(0);
            seen.add(r.bits);
            expect([0, 8], `${c.what} returned resolved_bits=${r.bits}`).toContain(r.bits);
            expect(r.bits, `${c.what}: resolved_bits ${r.bits} > query bits ${n}`)
                .toBeLessThanOrEqual(n);
        }
        expect([...seen].sort()).toEqual([0, 8]);   // both branches were exercised
    });

    it('the only throw reachable from any bit-length is 70', async () => {
        const codes = new Set<number>();
        for (let bits = 0; bits <= 64; bits++) {
            for (const fill of [0n, 1n, 0xffn]) {
                const b = beginCell();
                for (let i = 0; i < bits; i++) b.storeUint(Number((fill >> BigInt(i % 8)) & 1n), 1);
                const r = await askCell(s.collection, b.endCell());
                if (r.exit !== 0) codes.add(r.exit);
                else expect([0, 8]).toContain(r.bits);
            }
        }
        // 1023 bits — the widest possible slice, and ragged
        const wide = beginCell();
        for (let i = 0; i < 1023; i++) wide.storeUint(i % 2, 1);
        const w = await askCell(s.collection, wide.endCell());
        if (w.exit !== 0) codes.add(w.exit);
        expect([...codes], 'a code other than 70 escaped the stub').toEqual([70]);
    });

    it('gas is flat in the attacker-controlled input — no length-dependent work', async () => {
        const rows: string[] = [];
        const delegating: bigint[] = [];
        for (const n of [1, 2, 3, 16, 64, 127]) {
            const r = await askBytes(s.collection, Buffer.concat([Buffer.from([0]), Buffer.alloc(n - 1, 0x41)]));
            expect(r.exit).toBe(0);
            rows.push(`${String(n).padStart(3)} bytes -> bits=${r.bits} gas=${r.gas}`);
            if (n > 1) delegating.push(r.gas);      // n==1 takes the (8,null) early return
        }
        // eslint-disable-next-line no-console
        console.log('\n--- collection dnsresolve gas ---\n' + rows.join('\n') + '\n');
        const min = delegating.reduce((a, b) => (a < b ? a : b));
        const max = delegating.reduce((a, b) => (a > b ? a : b));
        // O(1) in the delegating branch: 2 bytes and 127 bytes must cost the same
        expect(Number(max - min), `gas spread ${min}..${max}`).toBe(0);
        // and the whole thing is cheap enough that no client budget is at risk
        expect(Number(max)).toBeLessThan(20000);
    });

    it('a query with refs answers identically to the same bytes without them', async () => {
        const bytes = Buffer.concat([Buffer.from([0]), Buffer.from(NAME, 'utf8'), Buffer.from([0])]);
        const plain = await askBytes(s.collection, bytes);
        const withRef = await askCell(s.collection, beginCell().storeBuffer(bytes)
            .storeRef(beginCell().storeUint(0xffff, 16).endCell()).endCell());
        expect(withRef.exit).toBe(0);
        expect(withRef.bits).toBe(plain.bits);
        expect(record(withRef.data).address!.toString())
            .toBe(record(plain.data).address!.toString());
    });

    it('the stub leaks nothing but the pointer, and answers the same for every category', async () => {
        const bytes = Buffer.concat([Buffer.from([0]), Buffer.from(NAME, 'utf8'), Buffer.from([0])]);
        const seen = new Set<string>();
        for (const cat of [0n, 1n, CATEGORY_WALLET, CAT_NEXT_RESOLVER, (1n << 256n) - 1n]) {
            const r = await askBytes(s.collection, bytes, cat);
            expect(r.exit).toBe(0);
            expect(r.bits).toBe(8);
            const p = r.data!.beginParse();
            expect(p.loadUint(16)).toBe(TAG_NEXT_RESOLVER);
            expect(p.loadAddress().toString()).toBe(s.resolver.toString());
            expect(p.remainingBits, 'the record carries nothing beyond the address').toBe(0);
            expect(p.remainingRefs).toBe(0);
            seen.add(r.data!.hash().toString('hex'));
        }
        expect(seen.size, 'category must not change the answer').toBe(1);
    });
});

// ===========================================================================
// 2. COMPOSITION OVER PRODUCTION BYTECODE
// ===========================================================================
describe('r8-stub · root -> collection -> resolver, against mainnet', () => {
    beforeEach(async () => {
        for (const a of MAINNET_DNS_ACCOUNTS) {
            const { code, data } = cells(a);
            await s.bc.setShardAccount(a.address, createShardAccount({
                address: a.address, code, data,
                balance: GRAM('100'), workchain: a.address.workChain,
            }));
        }
    });

    it('BASELINE: the collection works as a DIRECT zone entry (client prepends \\0)', async () => {
        await register(NAME, 2);
        const res = await resolve(client, s.collection.toString(), NAME);
        expect(res.ok, formatTrace(res)).toBe(true);
        expect(res.address!.toString()).toBe(alice.address.toString());
    });

    it('BASELINE: a native TLD root leaves the separator, so the stub is reachable', async () => {
        await register(NAME, 2);
        // The mainnet root's own byte contract: it resolves the ZONE LABEL and
        // leaves the trailing \0, so a zone contract under it is asked "\0<label>\0".
        const asZoneWouldSee = Buffer.concat([Buffer.from([0]), Buffer.from(NAME, 'utf8'), Buffer.from([0])]);
        const r = await askBytes(s.collection, asZoneWouldSee);
        expect(r.bits).toBe(8);
        expect(record(r.data).address!.toString()).toBe(s.resolver.toString());
    });

    // ---------------------------------------------------------------------
    // THE FINDING
    // ---------------------------------------------------------------------
    it('DEFECT: under the LAUNCH parent (a .ton domain item) the stub answers 0 for every name', async () => {
        await register(NAME, 2);

        // integration/emojiZone.ts, PARENTS:
        //   "Each is a `.ton` domain whose `dns_next_resolver` record points at
        //    EMOJI_ZONE.resolver."
        // and EMOJI_ZONE.resolver is documented as THE COLLECTION ADDRESS
        //   "/** The COLLECTION address. See the note above — this is not a typo. */"
        // So: wire the real mainnet `.ton` domain item at the collection.
        const wired = await s.bc.sendMessage(internal({
            from: ITEM_OWNER(), to: MAINNET_FOUNDATION_ITEM.address,
            value: GRAM('0.05'), body: delegateBody(s.collection),
        }));
        const wtx: any = wired.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === MAINNET_FOUNDATION_ITEM.address.toString());
        expect(wtx.description.computePhase.exitCode, 'the owner message must be accepted').toBe(0);

        // Walk it exactly as a wallet does: mainnet root -> mainnet .ton
        // collection -> mainnet domain item -> us.
        const res = await resolve(client, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);

        // hop 3 IS our collection, and it is handed a BARE label — the mainnet
        // item ate the self-reference byte, which is what production items do
        // (tests/MainnetDnsChain.spec.ts pins that behaviour).
        expect(res.hops).toHaveLength(4);
        expect(res.hops[3].resolver).toBe(s.collection.toString());
        expect(Buffer.from(res.hops[3].query, 'hex').toString('utf8')).toBe(`${NAME}\0`);
        expect(Buffer.from(res.hops[3].query, 'hex')[0], 'no leading \\0 survives a .ton item')
            .not.toBe(0);

        // ...and the stub refuses it. resolved_bits = 0 means LOOKUP FAILED.
        expect(res.hops[3].resolvedBits).toBe(0);
        expect(res.ok, 'the launch path resolved — finding is stale').toBe(false);
        expect(res.reason).toMatch(/not found/);

        // Proof it is the STUB and not the name: the very same name, same block,
        // resolves when the item points one hop further on, at the resolver.
        await s.bc.sendMessage(internal({
            from: ITEM_OWNER(), to: MAINNET_FOUNDATION_ITEM.address,
            value: GRAM('0.05'), body: delegateBody(s.resolver),
        }));
        const good = await resolve(client, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);
        expect(good.ok, formatTrace(good)).toBe(true);
        expect(good.address!.toString()).toBe(alice.address.toString());

        // eslint-disable-next-line no-console
        console.log('\n--- collection as the .ton-item delegation target ---\n' + formatTrace(res) +
                    '\n--- resolver as the delegation target ---\n' + formatTrace(good) + '\n');
    });

    it('DEFECT SCOPE: it is EVERY name, not one — and the stub cannot express a fix', async () => {
        await register(NAME, 2);
        const other = '\u{2764}\u{FE0F}\u{2764}\u{FE0F}\u{2764}\u{FE0F}';
        // second name, different label, same zone
        const h2 = regNameHash(other);
        const content2 = uriSuffixCell(other);
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h2, 0x99n, alice.address)) });
        s.bc.now! += 120;
        await alice.send({ to: s.registrar, value: GRAM('120'),
            body: revealBody({ nameHash: h2, salt: 0x99n, emojiCount: 3, numYears: 1,
                newOwner: alice.address, name: other, content: content2,
                signature: signAttestationV2(h2, 3, content2, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) });
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h2, category: CATEGORY_WALLET,
                                  record: walletRecordCell(alice.address) }) });

        await s.bc.sendMessage(internal({
            from: ITEM_OWNER(), to: MAINNET_FOUNDATION_ITEM.address,
            value: GRAM('0.05'), body: delegateBody(s.collection),
        }));

        for (const label of [NAME, other]) {
            const res = await resolve(client, MAINNET_ROOT.address.toString(), `${label}.foundation.ton`);
            expect(res.ok, `${label} resolved`).toBe(false);
            expect(res.hops[3].resolvedBits).toBe(0);
        }

        // And there is no answer the stub COULD give: delegating means returning
        // 0 < resolved_bits < n, and it has no bytes of its own to consume in a
        // bare label. The resolver survives this only because it terminates.
        const bare = Buffer.concat([Buffer.from(NAME, 'utf8'), Buffer.from([0])]);
        const atResolver = await askBytes(s.resolver, bare);
        expect(atResolver.bits).toBe(bare.length * 8);            // terminal, full consume
        expect(record(atResolver.data).tag).toBe(TAG_SMC_ADDRESS);
        const atCollection = await askBytes(s.collection, bare);
        expect(atCollection.bits).toBe(0);                        // the asymmetry, isolated
    });

    it('SECOND REPRO, no mainnet fixture: dns_parent mode 0 (ITEM) kills it, mode 3 (ZONE) does not', async () => {
        // contracts/dns_parent.tolk documents mode 0 as the ITEM shape and mode 3
        // as the ZONE shape, both settled against production in
        // tests/MainnetDnsChain.spec.ts. Walking the collection under each pins
        // the defect to the shape rather than to one fixture.
        await register(NAME, 2);
        const PARENT_CODE = Cell.fromBase64(readFileSync('build/dns_parent.boc.b64', 'utf-8'));
        const mk = async (mode: number, tag: string) => {
            const owner = await s.bc.treasury(`sec-parent-${tag}`);
            const data = beginCell().storeAddress(owner.address).storeAddress(s.collection)
                .storeUint(mode, 8).endCell();
            const addr = contractAddress(0, { code: PARENT_CODE, data });
            await s.bc.sendMessage(internal({
                from: owner.address, to: addr, value: GRAM('2'),
                body: beginCell().endCell(), stateInit: { code: PARENT_CODE, data },
            }));
            return addr;
        };

        // ZONE shape (a native `.emoji` root): leaves the separator -> works.
        const zone = await mk(3, 'zone');
        const viaZone = await resolve(client, zone.toString(), `${NAME}.emoji`);
        expect(viaZone.ok, `native-root path must work:\n${formatTrace(viaZone)}`).toBe(true);
        expect(viaZone.address!.toString()).toBe(alice.address.toString());

        // ITEM shape (`emojiverse.ton`): eats the separator -> dead at the stub.
        const item = await mk(0, 'item');
        const viaItem = await resolve(client, item.toString(), NAME);
        expect(viaItem.ok, 'the .ton-item path resolved — finding is stale').toBe(false);
        const last = viaItem.hops[viaItem.hops.length - 1];
        expect(last.resolver).toBe(s.collection.toString());
        expect(last.resolvedBits).toBe(0);
    });

    it('the .ton collection above us behaves as MainnetDnsChain says, so the blame is ours', async () => {
        // Guard against the finding being an artefact of the fixture: re-derive
        // the byte contract from production bytecode rather than trusting it.
        const q = toInternalName('foundation.ton');
        const r0 = await askBytes(MAINNET_ROOT.address, q);
        const toColl = q.subarray(r0.bits / 8);
        const r1 = await askBytes(MAINNET_TON_COLLECTION.address, toColl);
        const toItem = toColl.subarray(r1.bits / 8);
        expect(toItem.toString('latin1')).toBe('\0');
        const r2 = await askBytes(MAINNET_FOUNDATION_ITEM.address,
            Buffer.concat([Buffer.from([0]), Buffer.from(NAME, 'utf8'), Buffer.from([0])]));
        expect(r2.bits, 'the production item consumes exactly the \\0').toBe(8);
    });
});

// ===========================================================================
// 3. DO THE STUB AND THE RESOLVER AGREE ABOUT THE LABEL?
// ===========================================================================
describe('r8-stub · stub/resolver agreement', () => {
    it('every shape that survives the stub resolves to the label the client asked for', async () => {
        await register(NAME, 2);
        const L = Buffer.from(NAME, 'utf8');
        const Z = Buffer.from([0]);

        const probes: { what: string; q: Buffer; expect: 'alice' | 'miss' }[] = [
            { what: '\\0label\\0 (canonical)', q: Buffer.concat([Z, L, Z]), expect: 'alice' },
            { what: '\\0\\0label\\0 (trailing-dot fqdn)', q: Buffer.concat([Z, Z, L, Z]), expect: 'alice' },
            { what: '\\0label\\0sub\\0', q: Buffer.concat([Z, L, Z, Buffer.from('sub'), Z]), expect: 'miss' },
            { what: '\\0sub\\0label\\0', q: Buffer.concat([Z, Buffer.from('sub'), Z, L, Z]), expect: 'miss' },
            { what: '\\0label (unterminated)', q: Buffer.concat([Z, L]), expect: 'miss' },
            { what: '\\0\\0\\0', q: Buffer.concat([Z, Z, Z]), expect: 'miss' },
            { what: 'label\\0 (bare - no separator)', q: Buffer.concat([L, Z]), expect: 'miss' },
        ];

        for (const p of probes) {
            const c0 = await askBytes(s.collection, p.q);
            expect(c0.exit, `${p.what} threw`).toBe(0);
            if (c0.bits === 0) {
                expect(p.expect, `${p.what}: stub said 0 but a hit was expected`).toBe('miss');
                continue;
            }
            expect(c0.bits).toBe(8);
            const rest = p.q.subarray(1);
            if (rest.length === 0) { expect(p.expect).toBe('miss'); continue; }
            const c1 = await askBytes(s.resolver, rest);
            expect(c1.exit, `${p.what} threw at the resolver`).toBe(0);
            const hit = c1.bits === rest.length * 8 && record(c1.data).tag === TAG_SMC_ADDRESS;
            if (p.expect === 'alice') {
                expect(hit, `${p.what} should have resolved`).toBe(true);
                expect(record(c1.data).address!.toString(),
                    `${p.what} resolved to the WRONG address`).toBe(alice.address.toString());
            } else {
                expect(hit, `${p.what} resolved when it should not have`).toBe(false);
            }
        }
    });

    it('FUZZ: 240 random queries never produce an address the caller did not ask for', async () => {
        await register(NAME, 2);
        const L = Buffer.from(NAME, 'utf8');
        const canonical = new Set([
            Buffer.concat([Buffer.from([0]), L, Buffer.from([0])]).toString('hex'),
            Buffer.concat([Buffer.from([0, 0]), L, Buffer.from([0])]).toString('hex'),
        ]);
        let seed = 0x1234abcd;
        const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
        const pieces = [L, Buffer.from([0]), Buffer.from('sub'), Buffer.alloc(3, 0xff),
                        Buffer.from([0, 0]), Buffer.from(NAME.slice(0, 2), 'utf8')];

        let hits = 0;
        for (let i = 0; i < 240; i++) {
            let q: Buffer;
            if (i % 20 === 0) {
                // seed the corpus with the shapes that SHOULD terminate, so a
                // silent "nothing ever resolved" cannot pass as coverage
                q = i % 40 === 0
                    ? Buffer.concat([Buffer.from([0]), L, Buffer.from([0])])
                    : Buffer.concat([Buffer.from([0, 0]), L, Buffer.from([0])]);
            } else {
                const parts: Buffer[] = [];
                const k = 1 + rnd(5);
                for (let j = 0; j < k; j++) parts.push(pieces[rnd(pieces.length)]);
                q = Buffer.concat(parts).subarray(0, 127);
            }
            if (q.length === 0) continue;

            const c0 = await askBytes(s.collection, q);
            expect(c0.exit, `threw on ${q.toString('hex')}`).toBe(0);
            expect([0, 8]).toContain(c0.bits);
            expect(c0.bits).toBeLessThanOrEqual(q.length * 8);
            if (c0.bits === 0) continue;
            const rest = q.subarray(1);
            if (rest.length === 0) continue;

            const c1 = await askBytes(s.resolver, rest);
            expect(c1.exit, `resolver threw on ${rest.toString('hex')}`).toBe(0);
            const r = record(c1.data);
            if (c1.bits === rest.length * 8 && r.tag === TAG_SMC_ADDRESS) {
                hits++;
                // The ONLY thing that may terminate is the name that was
                // registered, at the address its owner set.
                expect(canonical.has(q.toString('hex')),
                    `unexpected terminal hit for ${q.toString('hex')}`).toBe(true);
                expect(r.address!.toString()).toBe(alice.address.toString());
            }
        }
        expect(hits, 'the fuzz never reached a terminal record — it proved nothing').toBeGreaterThan(0);
    });

    it('RULED OUT: a self-pointing zone terminates rather than looping forever', async () => {
        // SetResolver rejects the zero address but not the collection's own
        // address. If a bootstrap script ever wrote it, each hop still consumes
        // exactly one byte, so the walk is bounded by the query length.
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.collection) });
        const q = Buffer.alloc(6, 0);
        let cur = q, hops = 0;
        while (hops < 20) {
            const r = await askBytes(s.collection, cur);
            expect(r.exit).toBe(0);
            hops++;
            if (r.bits === 0 || r.bits === cur.length * 8) break;
            expect(r.bits).toBe(8);
            cur = cur.subarray(1);
        }
        expect(hops, 'a self-pointing zone must terminate inside the query length')
            .toBeLessThanOrEqual(q.length);
    });

    it('an unregistered label is refused by the resolver, never short-circuited by the stub', async () => {
        // The stub delegates blindly. That is only safe if the resolver is the
        // sole authority on existence — check it cannot be bypassed.
        const ghost = Buffer.concat([Buffer.from([0]),
            Buffer.from('\u{1F984}\u{1F409}', 'utf8'), Buffer.from([0])]);
        const c0 = await askBytes(s.collection, ghost);
        expect(c0.bits).toBe(8);                                  // stub says "go ask"
        expect(record(c0.data).address!.toString()).toBe(s.resolver.toString());
        const c1 = await askBytes(s.resolver, ghost.subarray(1));
        expect(c1.bits, 'an unregistered name must be a hard miss').toBe(0);
    });
});
