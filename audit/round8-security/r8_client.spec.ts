// r8_client.spec.ts — LENS: THE CLIENT PREPEND (R8-5), AS AN INTEGRATOR MEETS IT.
//
// wrappers/tonDnsClient.ts is the integration deliverable. R8-5 made `resolve()`
// prepend a \0 to the FIRST query, matching tonweb and MyTonWallet. This suite
// walks that byte through every parent shape that exists — the real mainnet
// config-#4 root, the real `.ton` collection, a real `.ton` domain item,
// Fragment's usernames collection, our own collection stub and all four
// `dns_parent.tolk` modes — and then pushes it against the length budget the
// registrar was designed around.
//
// THE UPSTREAM WE COPIED FROM (fetched from source while writing this file):
//
//   tonweb  src/contract/dns/DnsUtils.js  `domainToBytes()`
//       let rawDomain = arr.reverse().join('\0') + '\0';
//       if (rawDomain.length < 126) {           // <-- THE GUARD
//           rawDomain = '\0' + rawDomain;
//       }
//
//   tonweb  `dnsResolveImpl()`
//       if (resultLen > len) throw new Error('invalid response ...');
//       ... else if (resultLen === len) { return cell ? parse...(cell) : null; }
//
// R8-5 took the prepend and left the guard behind. That is the subject of the
// second describe block below.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell, contractAddress } from '@ton/core';
import { SandboxContract, TreasuryContract, createShardAccount, internal } from '@ton/sandbox';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { deployStack, GRAM, Stack, exitOf } from '../_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../../wrappers/EmojiRegistrarV4';
import { setResolverBody , announceMinterBody } from '../../wrappers/EmojiNft';
import { setRecordBody, walletRecordCell, CATEGORY_WALLET } from '../../wrappers/EmojiResolverV2';
import { resolve, toInternalName, formatTrace, GetMethod } from '../../wrappers/tonDnsClient';
import {
    MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_TON_COLLECTION,
    MAINNET_USERNAMES_COLLECTION, MAINNET_FOUNDATION_ITEM, cells,
} from '../fixtures/mainnetDns';

const PARENT_CODE = () => Cell.fromBase64(readFileSync('build/dns_parent.boc.b64', 'utf-8'));
const sha256 = (t: string) => BigInt('0x' + createHash('sha256').update(t, 'utf8').digest('hex'));
const CAT_NEXT_RESOLVER = sha256('dns_next_resolver');
const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
const TAG_NEXT_RESOLVER = 0xba93;
const TAG_SMC_ADDRESS = 0x9fd3;

// 25 bytes, ONE emoji unit (a ZWJ cluster). The densest legal name material.
const FAMILY = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}';
/** exactly MAX_NAME_BYTES = 111 bytes, 7 units — the longest legal name. */
const NAME_111 = FAMILY.repeat(4) + '\u{1F680}\u{1F319}\u{2728}';
/** 110 bytes, 7 units — one byte shorter, otherwise identical in shape. */
const NAME_110 = FAMILY.repeat(4) + '\u{1F680}\u{2728}\u{2728}';
/** a short ordinary name, for the control cases. */
const NAME_SHORT = '\u{1F680}\u{1F319}';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let bob: SandboxContract<TreasuryContract>;

async function ask(at: Address, bytes: Buffer, category: bigint = CATEGORY_WALLET) {
    const r = await s.bc.runGetMethod(at, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
        { type: 'int', value: category } as any,
    ]);
    if (r.exitCode !== 0) throw new Error(`exit_code ${r.exitCode}`);
    const e: any = r.stack[1];
    return {
        bits: Number((r.stack[0] as any).value),
        data: (e?.type === 'cell' ? e.cell : null) as Cell | null,
    };
}

function record(c: Cell | null) {
    if (!c) return { tag: 0, address: null as Address | null };
    const p = c.beginParse();
    if (p.remainingBits < 16) return { tag: -1, address: null };
    const tag = p.loadUint(16);
    return { tag, address: p.remainingBits >= 267 ? p.loadAddress() : null };
}

/** The GetMethod wrappers/tonDnsClient.ts wants, backed by this sandbox. Builds
 *  the query cell exactly as any real provider must — which is where a 1024-bit
 *  query dies, on mainnet as well as here. */
const client: GetMethod = async (address, _m, args) =>
    ask(Address.parse(address), args.subdomain, args.category);

async function deployParent(mode: number, next: Address, salt: number): Promise<Address> {
    const owner = await s.bc.treasury(`p-${mode}-${salt}`);
    const data = beginCell().storeAddress(owner.address).storeAddress(next).storeUint(mode, 8).endCell();
    const addr = contractAddress(0, { code: PARENT_CODE(), data });
    await s.bc.sendMessage(internal({
        from: owner.address, to: addr, value: GRAM('2'),
        body: beginCell().endCell(), stateInit: { code: PARENT_CODE(), data },
    }));
    return addr;
}

async function register(name: string, emojiCount: number, salt: bigint) {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
    s.bc.now! += 120;
    const r = await alice.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount, numYears: 1, newOwner: alice.address, name, content,
            signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) });
    expect(exitOf(r, s.registrar),
        `a ${Buffer.byteLength(name)}-byte / ${emojiCount}-unit name must be registrable`).toBe(0);
    return nameHash;
}

async function pointAt(nameHash: bigint, to: Address) {
    const r = await alice.send({ to: s.resolver, value: GRAM('0.2'),
        body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET, record: walletRecordCell(to) }) });
    expect(exitOf(r, s.resolver)).toBe(0);
}

/** `foundation.ton` is a byte-exact stand-in for `emojiverse.ton`: both labels
 *  are 10 characters, so "ton\0foundation\0" and "ton\0emojiverse\0" are both
 *  the same 15 bytes the registrar budgets for in MAX_NAME_BYTES. */
const LAUNCH_PARENT = 'foundation.ton';
const itemOwner = () => Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');
const delegateBody = (to: Address) => beginCell()
    .storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
    .storeUint(CAT_NEXT_RESOLVER, 256)
    .storeRef(beginCell().storeUint(TAG_NEXT_RESOLVER, 16).storeAddress(to).endCell())
    .endCell();

async function delegateLaunchParentTo(target: Address) {
    const r = await s.bc.sendMessage(internal({
        from: itemOwner(), to: MAINNET_FOUNDATION_ITEM.address,
        value: GRAM('0.05'), body: delegateBody(target),
    }));
    const tx: any = r.transactions.find((t: any) =>
        t.inMessage?.info?.dest?.toString() === MAINNET_FOUNDATION_ITEM.address.toString()
        && !t.inMessage?.info?.bounced);
    expect(tx.description.computePhase.exitCode).toBe(0);
}

// ---------------------------------------------------------------------------
// Two reference walkers, used only to isolate the prepend as a variable.
// ---------------------------------------------------------------------------

/** wrappers/tonDnsClient.ts's algorithm with the prepend REMOVED — i.e. the
 *  file exactly as it stood before R8-5. */
async function resolveNoPrepend(root: string, fqdn: string) {
    return walkFrom(toInternalName(fqdn), root);
}

/** wrappers/tonDnsClient.ts's algorithm with tonweb's guard restored:
 *  prepend only while the internal name still leaves room for the byte. */
async function resolveTonwebGuarded(root: string, fqdn: string) {
    const internalName = toInternalName(fqdn);
    const query = internalName.length < 126
        ? Buffer.concat([Buffer.from([0]), internalName])
        : internalName;
    return walkFrom(query, root);
}

async function walkFrom(start: Buffer, root: string) {
    let query = start;
    let at = root;
    const trace: string[] = [];
    for (let i = 0; i < 8; i++) {
        const n = query.length * 8;
        let r: { bits: number; data: Cell | null };
        try {
            r = await client(at, 'dnsresolve', { subdomain: query, category: CATEGORY_WALLET });
        } catch (e: any) {
            return { ok: false, address: null as Address | null, reason: `threw: ${e.message}`, trace };
        }
        const rec = record(r.data);
        trace.push(`${i}: ${at} bits=${r.bits}/${n} tag=0x${rec.tag.toString(16)}`);
        if (r.bits === 0) return { ok: false, address: null, reason: 'not found', trace };
        if (r.bits === n) {
            if (rec.tag !== TAG_SMC_ADDRESS) return { ok: false, address: null, reason: `tag ${rec.tag}`, trace };
            return { ok: true, address: rec.address, reason: '', trace };
        }
        if (rec.tag !== TAG_NEXT_RESOLVER || !rec.address) {
            return { ok: false, address: null, reason: 'partial with no next_resolver', trace };
        }
        query = query.subarray(r.bits / 8);
        at = rec.address.toString();
    }
    return { ok: false, address: null, reason: 'too many hops', trace };
}

beforeEach(async () => {
    s = await deployStack({ fund: '300' });
    alice = await s.bc.treasury('alice');
    bob = await s.bc.treasury('bob');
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
// 1. THE BYTE, MEASURED AT EVERY HOP THAT EXISTS
// ===========================================================================
describe('r8-client · the prepended byte at every real parent shape', () => {
    it('every production parent ACCOUNTS for the extra byte: remainders are exact', async () => {
        // The root: +8 bits versus the same query without the prepend, so the
        // remainder handed down is byte-identical either way.
        const q = Buffer.concat([Buffer.from([0]), toInternalName(LAUNCH_PARENT)]);
        const bare = toInternalName(LAUNCH_PARENT);
        const rP = await ask(MAINNET_ROOT.address, q);
        const rB = await ask(MAINNET_ROOT.address, bare);
        expect(rP.bits).toBe(rB.bits + 8);
        expect(q.subarray(rP.bits / 8).toString('latin1')).toBe(bare.subarray(rB.bits / 8).toString('latin1'));
        expect(q.subarray(rP.bits / 8).toString('latin1')).toBe('\0foundation\0');

        // The `.ton` collection: consumes "\0foundation", leaves the separator.
        const toColl = q.subarray(rP.bits / 8);
        const rC = await ask(MAINNET_TON_COLLECTION.address, toColl);
        expect(rC.bits).toBe(11 * 8);
        expect(toColl.subarray(rC.bits / 8).toString('latin1')).toBe('\0');
        expect(record(rC.data).address!.toString()).toBe(MAINNET_FOUNDATION_ITEM.address.toString());

        // The domain item: consumes exactly the separator, hands the rest bare.
        const rI = await ask(MAINNET_FOUNDATION_ITEM.address, Buffer.from('\0sub\0', 'latin1'));
        expect(rI.bits).toBe(8);

        // Fragment's usernames collection tolerates BOTH shapes, +8 for the
        // prepend — so pointing the client straight at it as a zone also works.
        const fP = await ask(MAINNET_USERNAMES_COLLECTION.address,
            Buffer.concat([Buffer.from([0]), toInternalName('durov')]));
        const fB = await ask(MAINNET_USERNAMES_COLLECTION.address, toInternalName('durov'));
        expect(fP.bits).toBe(fB.bits + 8);
        expect(record(fP.data).tag).toBe(TAG_NEXT_RESOLVER);
    });

    it('the full production walk still resolves with the prepend, hop for hop', async () => {
        const h = await register(NAME_SHORT, 2, 0x1n);
        await pointAt(h, bob.address);
        await delegateLaunchParentTo(s.resolver);

        const res = await resolve(client, MAINNET_ROOT.address.toString(), `${NAME_SHORT}.${LAUNCH_PARENT}`);
        expect(res.ok, `${res.reason}\n${formatTrace(res)}`).toBe(true);
        expect(res.address!.toString()).toBe(bob.address.toString());
        expect(res.hops.map((x) => x.resolver)).toEqual([
            MAINNET_ROOT.address.toString(),
            MAINNET_TON_COLLECTION.address.toString(),
            MAINNET_FOUNDATION_ITEM.address.toString(),
            s.resolver.toString(),
        ]);
        // our resolver is handed the BARE label — the item ate the separator
        expect(Buffer.from(res.hops[3].query, 'hex').toString('utf8')).toBe(`${NAME_SHORT}\0`);
    });

    it('dns_parent: modes 0 and 3 survive the prepend; 1 and 2 behave as documented', async () => {
        const h = await register(NAME_SHORT, 2, 0x2n);
        await pointAt(h, bob.address);

        // mode 0 = ITEM shape, entered directly as a zone.
        const item = await deployParent(0, s.resolver, 1);
        const a = await resolve(client, item.toString(), NAME_SHORT);
        expect(a.ok, `mode 0: ${a.reason}`).toBe(true);
        expect(a.address!.toString()).toBe(bob.address.toString());

        // mode 3 = ZONE shape, a native `.emoji` root.
        const zone = await deployParent(3, s.resolver, 2);
        const b = await resolve(client, zone.toString(), `${NAME_SHORT}.emoji`);
        expect(b.ok, `mode 3: ${b.reason}`).toBe(true);
        expect(b.address!.toString()).toBe(bob.address.toString());

        // A three-deep production-shaped chain: root(3) -> collection(3) -> item(0).
        const it2 = await deployParent(0, s.resolver, 3);
        const coll = await deployParent(3, it2, 4);
        const root = await deployParent(3, coll, 5);
        const c = await resolve(client, root.toString(), `${NAME_SHORT}.emojiverse.ton`);
        expect(c.ok, `chain: ${c.reason}\n${formatTrace(c)}`).toBe(true);
        expect(c.address!.toString()).toBe(bob.address.toString());

        // mode 1 (claim one byte regardless) and mode 2 (eat the label AND its
        // separator) match nothing in production. Neither may produce a WRONG
        // address — failing is the only acceptable outcome.
        for (const mode of [1, 2]) {
            const p = await deployParent(mode, s.resolver, 10 + mode);
            const r = await resolve(client, p.toString(), `${NAME_SHORT}.emoji`);
            if (r.ok) expect(r.address!.toString(), `mode ${mode} resolved wrongly`)
                .toBe(bob.address.toString());
        }
    });

    it('no shape makes an UNREGISTERED name resolve, and none returns bits > n', async () => {
        const ghost = '\u{1F994}\u{1F409}';
        await delegateLaunchParentTo(s.resolver);
        const shapes: Array<[string, string]> = [
            [MAINNET_ROOT.address.toString(), `${ghost}.${LAUNCH_PARENT}`],
            [MAINNET_ROOT.address.toString(), `${ghost}.ton`],
            [s.collection.toString(), ghost],
            [s.resolver.toString(), ghost],
        ];
        for (const [root, fqdn] of shapes) {
            const r = await resolve(client, root, fqdn);
            expect(r.ok, `${fqdn} from ${root} resolved a name nobody registered`).toBe(false);
            for (const hop of r.hops) {
                const n = Buffer.from(hop.query, 'hex').length * 8;
                expect(hop.resolvedBits, `resolved_bits ${hop.resolvedBits} > query ${n}`)
                    .toBeLessThanOrEqual(n);
            }
        }
    });
});

// ===========================================================================
// 2. FINDING — THE PREPENDED BYTE OVERRUNS THE QUERY CELL AT MAX_NAME_BYTES
// ===========================================================================
describe('r8-client · DEFECT: the prepend blows the 1023-bit query cell', () => {
    it('the arithmetic: MAX_NAME_BYTES was set to saturate 127 bytes exactly', () => {
        // emoji_registrar_v4.tolk, F-9:
        //   127 - len("ton\0emojiverse\0") - len("\0") = 127 - 15 - 1 = 111
        expect(Buffer.byteLength(NAME_111)).toBe(111);
        const internalName = toInternalName(`${NAME_111}.emojiverse.ton`);
        expect(internalName.length).toBe(127);            // the whole budget, used
        expect(internalName.length * 8).toBe(1016);       // fits one cell, 7 bits spare
        // R8-5 adds one more byte, unconditionally.
        expect(internalName.length * 8 + 8).toBe(1024);   // one bit over a cell
    });

    it('a 111-byte name is registrable on chain AND accepted by the off-chain signer', async () => {
        // Both halves matter: if either refused it the name would be unsellable
        // and the defect unreachable. The registrar took it at exit code 0 with
        // emojiCount 7, and wrappers/normalization.ts returns the same 111 bytes
        // as canonical (checked separately; the chain check is the binding one).
        const h = await register(NAME_111, 7, 0x111n);
        await pointAt(h, bob.address);
        const direct = await ask(s.resolver,
            Buffer.concat([Buffer.from(NAME_111, 'utf8'), Buffer.from([0])]));
        expect(direct.bits).toBe(112 * 8);
        expect(record(direct.data).address!.toString()).toBe(bob.address.toString());
    });

    it('DEFECT: under the launch parent the longest legal name cannot be QUERIED at all', async () => {
        const h = await register(NAME_111, 7, 0x111n);
        await pointAt(h, bob.address);
        await delegateLaunchParentTo(s.resolver);
        const fqdn = `${NAME_111}.${LAUNCH_PARENT}`;

        // (a) The shipped client. The very first query is 128 bytes and no cell
        //     can hold it, so the walk dies before a single hop is made. This is
        //     not a sandbox artefact: a get-method argument is a slice, a slice
        //     lives in a cell, and a cell is 1023 bits everywhere.
        const shipped = await resolve(client, MAINNET_ROOT.address.toString(), fqdn);
        expect(shipped.ok).toBe(false);
        expect(shipped.reason).toBe('get-method threw: Bits overflow: 1024 > 1023');
        expect(shipped.hops).toHaveLength(1);
        expect(shipped.hops[0].resolvedBits).toBe(-1);          // never even asked

        // (b) The SAME name, the SAME production chain, the client as it stood
        //     before R8-5. It resolves, to the right address. So the name is
        //     perfectly resolvable and the prepend is the sole cause.
        const pre = await resolveNoPrepend(MAINNET_ROOT.address.toString(), fqdn);
        expect(pre.ok, `${pre.reason}\n${pre.trace.join('\n')}`).toBe(true);
        expect(pre.address!.toString()).toBe(bob.address.toString());

        // (c) tonweb's guard — `if (rawDomain.length < 126)` — restores it.
        const guarded = await resolveTonwebGuarded(MAINNET_ROOT.address.toString(), fqdn);
        expect(guarded.ok, `${guarded.reason}\n${guarded.trace.join('\n')}`).toBe(true);
        expect(guarded.address!.toString()).toBe(bob.address.toString());
    });

    it('the cliff is exactly one byte wide: 110 resolves, 111 does not', async () => {
        const h110 = await register(NAME_110, 7, 0x110n);
        await pointAt(h110, bob.address);
        const h111 = await register(NAME_111, 7, 0x111n);
        await pointAt(h111, alice.address);
        await delegateLaunchParentTo(s.resolver);

        const ok = await resolve(client, MAINNET_ROOT.address.toString(), `${NAME_110}.${LAUNCH_PARENT}`);
        expect(ok.ok, `${ok.reason}\n${formatTrace(ok)}`).toBe(true);
        expect(ok.address!.toString()).toBe(bob.address.toString());

        const dead = await resolve(client, MAINNET_ROOT.address.toString(), `${NAME_111}.${LAUNCH_PARENT}`);
        expect(dead.ok).toBe(false);

        // And the registrar happily sells anything up to 111, so the whole band
        // of names it considers legal but no client can ask about is
        //   labelBytes > 126 - len("ton\0<zone>\0") - 1
        // which for the planned zone is exactly the 111-byte names.
        const budget = 126 - Buffer.byteLength('ton\0emojiverse\0', 'latin1') - 1;
        expect(budget).toBe(110);
    });

    it('the defect is the FULL CHAIN only — the zone-entry shortcut still fits', async () => {
        // Scope, stated precisely so the fix is not over-applied. Entering at the
        // collection (the R8-1 "one address") or at a native `.emoji` root costs
        // far fewer prefix bytes, so those paths are unaffected.
        const h = await register(NAME_111, 7, 0x111n);
        await pointAt(h, bob.address);

        const atZone = await resolve(client, s.collection.toString(), NAME_111);
        expect(atZone.ok, `${atZone.reason}\n${formatTrace(atZone)}`).toBe(true);
        expect(atZone.address!.toString()).toBe(bob.address.toString());
        expect(Buffer.from(atZone.hops[0].query, 'hex').length).toBe(113);

        const emojiRoot = await deployParent(3, s.resolver, 60);
        const native = await resolve(client, emojiRoot.toString(), `${NAME_111}.emoji`);
        expect(native.ok, `${native.reason}\n${formatTrace(native)}`).toBe(true);
        expect(native.address!.toString()).toBe(bob.address.toString());
    });
});

// ===========================================================================
// 3. FINDING — resolve() THROWS OUT OF THE LIBRARY ON A RECORD ANYONE CAN WRITE
// ===========================================================================
describe('r8-client · DEFECT: parseRecord escapes the error model', () => {
    // tonDnsClient.ts's whole error contract is "return {ok:false, reason}" — it
    // even wraps the get-method call in try/catch to keep that promise. But
    // parseRecord() reads a 16-bit tag and then calls loadAddress() with no
    // check that an address is actually there, and it runs OUTSIDE that catch.

    /** the smallest record our resolver accepts that trips it: just the tag. */
    const tagOnly = (tag: number) => beginCell().storeUint(tag, 16).endCell();

    it('the resolver accepts a 16-bit wallet record (nothing rejects it)', async () => {
        const h = await register(NAME_SHORT, 2, 0x3n);
        const r = await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: tagOnly(TAG_SMC_ADDRESS) }) });
        expect(exitOf(r, s.resolver), 'MAX_RECORD_* bound size, not shape').toBe(0);
        const got = await ask(s.resolver, Buffer.concat([Buffer.from(NAME_SHORT, 'utf8'), Buffer.from([0])]));
        expect(got.data!.bits.length).toBe(16);
    });

    it('DEFECT: resolve() throws instead of returning {ok:false} — any name owner can arm it', async () => {
        const h = await register(NAME_SHORT, 2, 0x3n);
        await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: tagOnly(TAG_SMC_ADDRESS) }) });

        let threw: string | null = null;
        try {
            await resolve(client, s.collection.toString(), NAME_SHORT);
        } catch (e: any) { threw = e.message; }
        expect(threw, 'resolve() must never throw; it returns a reason').not.toBeNull();
        expect(threw).toBe('Index 16 > 16 is out of bounds');   // Slice.loadAddress() on an empty tail

        // Same through the whole production chain, so it is not an artefact of
        // entering at the zone.
        await delegateLaunchParentTo(s.resolver);
        let threw2: string | null = null;
        try {
            await resolve(client, MAINNET_ROOT.address.toString(), `${NAME_SHORT}.${LAUNCH_PARENT}`);
        } catch (e: any) { threw2 = e.message; }
        expect(threw2).toBe('Index 16 > 16 is out of bounds');
    });

    it('a next_resolver-tagged stub record does it too, on the delegation path', async () => {
        const h = await register(NAME_SHORT, 2, 0x3n);
        await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: tagOnly(TAG_NEXT_RESOLVER) }) });
        let threw: string | null = null;
        try { await resolve(client, s.collection.toString(), NAME_SHORT); }
        catch (e: any) { threw = e.message; }
        expect(threw).not.toBeNull();
    });

    it('CONTRAST: an untagged record is handled correctly — the guard exists, it is just short', async () => {
        const h = await register(NAME_SHORT, 2, 0x3n);
        await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET,
                record: beginCell().storeUint(0x1234, 16).storeUint(0, 8).endCell() }) });
        const r = await resolve(client, s.collection.toString(), NAME_SHORT);
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(/terminal record was other/);
    });
});

// ===========================================================================
// 4. MYTONWALLET, SIMULATED EXACTLY
// ===========================================================================
describe('r8-client · MyTonWallet: strip suffix, encodeDomain, prepend, walk, parse', () => {
    /** MyTonWallet's encodeDomain for a stripped label: "<label>\0". */
    const encodeDomain = (label: string) =>
        Buffer.concat([Buffer.from(label, 'utf8'), Buffer.from([0])]);

    /** tonweb's parseSmartContractAddressImpl, byte for byte: it indexes
     *  bits.array[0] and [1] and throws if they are not the prefix. */
    function parsePrefixed(cell: Cell, p0: number, p1: number): Address {
        const arr = cell.bits.subbuffer(0, cell.bits.length >= 16 ? 16 : cell.bits.length);
        if (!arr || arr[0] !== p0 || arr[1] !== p1) throw new Error('Invalid dns record value prefix');
        return cell.beginParse().skip(16).loadAddress();
    }

    /** The whole MyTonWallet path, including the throw the lens asks about. */
    async function myTonWalletResolve(zone: Address, label: string) {
        let query = Buffer.concat([Buffer.from([0]), encodeDomain(label)]);
        let at = zone;
        for (let i = 0; i < 8; i++) {
            const len = query.length * 8;
            const r = await ask(at, query, CATEGORY_WALLET);
            if (r.bits === 0) return null;                              // not resolvable
            if (r.bits % 8 !== 0) throw new Error('domain split not at a component boundary');
            if (r.bits > len) throw new Error(`invalid response ${r.bits}/${len}`);
            if (r.bits === len) {
                return r.data ? parsePrefixed(r.data, 0x9f, 0xd3) : null;
            }
            if (!r.data) return null;
            at = parsePrefixed(r.data, 0xba, 0x93);                     // next resolver
            query = query.subarray(r.bits / 8);
        }
        throw new Error('too many hops');
    }

    it('resolves a normal name, and NO well-formed name makes it throw', async () => {
        const names: Array<[string, number]> = [
            [NAME_SHORT, 2], ['\u{1F308}\u{2728}', 2], [FAMILY.repeat(2), 2],
            [NAME_110, 7], [NAME_111, 7],
        ];
        let salt = 0x900n;
        for (const [name, units] of names) {
            const h = await register(name, units, salt++);
            await pointAt(h, bob.address);
            const got = await myTonWalletResolve(s.collection, name);
            expect(got, `MyTonWallet failed on a ${Buffer.byteLength(name)}-byte name`).not.toBeNull();
            expect(got!.toString()).toBe(bob.address.toString());
        }
    });

    it('a name with NO wallet record returns null rather than throwing', async () => {
        const h = await register(NAME_SHORT, 2, 0x910n);
        expect(h).toBeGreaterThan(0n);
        expect(await myTonWalletResolve(s.collection, NAME_SHORT)).toBeNull();
    });

    it('an unregistered name returns null rather than throwing', async () => {
        expect(await myTonWalletResolve(s.collection, '\u{1F994}\u{1F409}')).toBeNull();
    });

    it('the wallet-record THROW is reachable, but only from a record the owner wrote', async () => {
        // The answer to the lens question: our stack never *manufactures* a
        // mis-tagged wallet record. It does, however, store whatever the name
        // owner sends — exactly as a `.ton` item's change_dns_record does — so a
        // name owner can make every MyTonWallet resolution of THEIR OWN name
        // raise 'Invalid dns record value prefix'. Same exposure as `.ton`,
        // scoped to the attacker's own name, so it is not a defect of ours.
        const h = await register(NAME_SHORT, 2, 0x911n);
        await alice.send({ to: s.resolver, value: GRAM('0.2'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET,
                record: beginCell().storeUint(0xdead, 16).storeAddress(alice.address).endCell() }) });
        let threw: string | null = null;
        try { await myTonWalletResolve(s.collection, NAME_SHORT); }
        catch (e: any) { threw = e.message; }
        expect(threw).toMatch(/Invalid dns record value prefix/);
    });
});

// ===========================================================================
// 5. THE WORST CASE THE LENS NAMES: A TRUNCATED LABEL THAT STILL RESOLVES
// ===========================================================================
describe('r8-client · an off-by-one label can never land on a registered name', () => {
    it('a mode-1 parent below an item eats a label byte — and the walk DIES, it does not lie', async () => {
        const h = await register(NAME_SHORT, 2, 0xa1n);
        await pointAt(h, bob.address);

        // item(0) eats the separator, so the mode-1 hop below it has no \0 left
        // to eat and takes the first byte of the LABEL instead. This is exactly
        // the off-by-one the lens is worried about, built on purpose.
        const bad = await deployParent(1, s.resolver, 70);
        const item = await deployParent(0, bad, 71);
        const r = await resolve(client, item.toString(), NAME_SHORT);
        expect(r.ok, 'a truncated label must never resolve').toBe(false);
        expect(r.hops).toHaveLength(3);
        // the resolver really was handed a truncated label, and answered 0
        const handed = Buffer.from(r.hops[2].query, 'hex');
        expect(handed.length).toBe(Buffer.byteLength(NAME_SHORT));         // one byte short
        expect(handed[0]).toBeGreaterThanOrEqual(0x80);                    // a continuation byte
        expect(r.hops[2].resolvedBits).toBe(0);
    });

    it('STRUCTURAL: no single-byte truncation of any legal name is itself registrable', async () => {
        // Why the miss above can never become a hit. Every legal name is UTF-8
        // emoji, so dropping its first byte leaves a leading continuation byte
        // (0x80..0xBF), which assertCanonicalName refuses as ERR_NAME_NOT_UTF8
        // before it ever reaches the namespace. A truncated label therefore has
        // no registered pre-image to collide with — not "unlikely", impossible.
        for (const name of [NAME_SHORT, '\u{1F308}\u{2728}', FAMILY.repeat(2)]) {
            const raw = Buffer.from(name, 'utf8');
            expect(raw[0]).toBeGreaterThanOrEqual(0xC0);            // a lead byte
            const truncated = raw.subarray(1);
            expect(truncated[0]).toBeGreaterThanOrEqual(0x80);
            expect(truncated[0]).toBeLessThanOrEqual(0xBF);         // stray continuation
        }

        // and the chain agrees: submitting one is refused, not minted.
        const stray = Buffer.from(NAME_SHORT, 'utf8').subarray(1);
        const rawName = beginCell().storeBuffer(stray).endCell();
        const nameHash = BigInt('0x' + createHash('sha256').update(stray).digest('hex'));
        const content = uriSuffixCell('x');
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, 0xa2n, alice.address)) });
        s.bc.now! += 120;
        const rr = await alice.send({ to: s.registrar, value: GRAM('120'),
            body: revealBody({ nameHash, salt: 0xa2n, emojiCount: 2, numYears: 1,
                newOwner: alice.address, rawName, content,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) });
        expect(exitOf(rr, s.registrar), 'a truncated label must be unregistrable').not.toBe(0);
    });
});
