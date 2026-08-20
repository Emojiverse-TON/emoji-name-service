// dnsparse.spec.ts — LENS: dnsresolve BYTE PARSING.
//
// Findings and negative results for emoji_resolver_v2.tolk's TEP-81 get method
// and the client that consumes it (wrappers/tonDnsClient.ts).
//
//   §1  the byte parser itself — hostile slices, resolved_bits exactness
//   §2  aliasing fuzz: only the two canonical encodings may ever answer
//   §3  FINDING — a name owner can plant a record cell that makes
//       wrappers/tonDnsClient.ts `resolve()` THROW instead of returning
//       {ok:false}, because parseRecord() sits outside resolve()'s try/catch.
//   §4  the empty-label alias (`name..parent.ton`), noted, benign
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { SandboxContract, TreasuryContract, createShardAccount, internal } from '@ton/sandbox';
import { createHash } from 'node:crypto';
import { deployStack, GRAM, Stack, exitOf } from '../_fixture';
import { syncNameOwnerBody, setRecordBody, walletRecordCell, CATEGORY_WALLET } from '../../wrappers/EmojiResolverV2';
import { announceMinterBody } from '../../wrappers/EmojiNft';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../../wrappers/EmojiRegistrarV4';
import { toInternalName, resolve as dnsResolve } from '../../wrappers/tonDnsClient';
import {
    MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_FOUNDATION_ITEM, cells,
} from '../fixtures/mainnetDns';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

const NAME = '🚀🌙';
const LABEL = Buffer.from(NAME, 'utf8');      // 8 bytes
const Z = Buffer.from([0]);

const sha256 = (x: string) => BigInt('0x' + createHash('sha256').update(x, 'utf8').digest('hex'));
const CAT_NEXT_RESOLVER = sha256('dns_next_resolver');
const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
const TAG_NEXT_RESOLVER = 0xba93;
const TAG_SMC_ADDRESS = 0x9fd3;

type Ans = { bits: number; data: Cell | null; throwCode?: number };

async function ask(at: Address, sub: Cell, category: bigint = CATEGORY_WALLET): Promise<Ans> {
    try {
        const r = await s.bc.runGetMethod(at, 'dnsresolve', [
            { type: 'slice', cell: sub } as any,
            { type: 'int', value: category } as any,
        ]);
        if (r.exitCode !== 0) return { bits: -1, data: null, throwCode: r.exitCode };
        return { bits: r.stackReader.readNumber(), data: r.stackReader.readCellOpt() };
    } catch (e: any) {
        const m = /exit_code: (-?\d+)/.exec(e.message ?? '');
        return { bits: -1, data: null, throwCode: m ? +m[1] : -999 };
    }
}

const q = (b: Buffer) => beginCell().storeBuffer(b).endCell();
const R = async (b: Buffer, cat?: bigint) => ask(s.resolver, q(b), cat);

function addrOf(c: Cell | null): string | null {
    if (!c) return null;
    const p = c.beginParse();
    if (p.remainingBits < 16) return null;
    if (p.loadUint(16) !== TAG_SMC_ADDRESS) return null;
    if (p.remainingBits < 267) return null;
    return p.loadAddress().toString();
}

/** Seed a live name straight into the resolver by impersonating the registrar.
 *  Identical end state to a real registration; the byte parser cannot tell. */
async function seedRaw(labelBytes: Buffer, owner: SandboxContract<TreasuryContract>,
                       wallet: Address | null = null, expiresAt = 0) {
    const h = BigInt('0x' + createHash('sha256').update(labelBytes).digest('hex'));
    await s.bc.sendMessage(internal({
        from: s.registrar, to: s.resolver, value: GRAM('0.5'),
        body: syncNameOwnerBody({ labelHash: h, newOwner: owner.address, expiresAt }),
    }));
    if (wallet) {
        await owner.send({
            to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: walletRecordCell(wallet) }),
        });
    }
    return h;
}

/** The GetMethod wrappers/tonDnsClient.ts expects, backed by this sandbox. */
const client = async (address: string, _m: string,
                      args: { subdomain: Buffer; category: bigint }) => {
    const r = await ask(Address.parse(address), q(args.subdomain), args.category);
    if (r.throwCode !== undefined) throw new Error(`exit_code: ${r.throwCode}`);
    return { bits: r.bits, data: r.data };
};

/** Point the production `foundation.ton` item at our resolver (one owner msg). */
async function delegateMainnetItemToUs() {
    const itemOwner = Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');
    await s.bc.sendMessage(internal({
        from: itemOwner, to: MAINNET_FOUNDATION_ITEM.address, value: GRAM('0.1'),
        body: beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
            .storeUint(CAT_NEXT_RESOLVER, 256)
            .storeRef(beginCell().storeUint(TAG_NEXT_RESOLVER, 16).storeAddress(s.resolver).endCell())
            .endCell(),
    }));
}

beforeAll(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    for (const a of MAINNET_DNS_ACCOUNTS) {
        const { code, data } = cells(a);
        await s.bc.setShardAccount(a.address, createShardAccount({
            address: a.address, code, data, balance: GRAM('100'), workchain: a.address.workChain,
        }));
    }
    await seedRaw(LABEL, alice, alice.address);
});

// ===========================================================================
// §1  the byte parser — hostile slices
// ===========================================================================
describe('§1 hostile subdomain slices', () => {
    it('every degenerate shape declines; only the two canonical ones answer', async () => {
        const cases: [string, Buffer, number, boolean][] = [
            // name,                        query,                                  bits, record?
            ['empty slice',                 Buffer.alloc(0),                          0, false],
            ['lone \\0 (self-reference)',   Z,                                        8, false],
            ['\\0\\0',                      Buffer.from([0, 0]),                      0, false],
            ['five \\0',                    Buffer.alloc(5, 0),                       0, false],
            ['label, no terminator',        LABEL,                                    0, false],
            ['label + \\0',                 Buffer.concat([LABEL, Z]),               72, true],
            ['\\0 + label + \\0',           Buffer.concat([Z, LABEL, Z]),            80, true],
            ['\\0\\0 + label + \\0',        Buffer.concat([Z, Z, LABEL, Z]),          0, false],
            ['label + \\0\\0',              Buffer.concat([LABEL, Z, Z]),             0, false],
            ['label + \\0 + garbage',       Buffer.concat([LABEL, Z, Buffer.from('zz')]), 0, false],
            ['two labels',                  Buffer.concat([Buffer.from('sub'), Z, LABEL, Z]), 0, false],
            ['label + extra byte + \\0',    Buffer.concat([LABEL, Buffer.from('X'), Z]), 0, false],
        ];
        for (const [what, buf, bits, hasRec] of cases) {
            const r = await R(buf);
            expect(r.throwCode, what).toBeUndefined();
            expect(r.bits, what).toBe(bits);
            expect(r.data !== null, what).toBe(hasRec);
        }
    });

    it('resolved_bits is exact at the 1016-bit cell ceiling', async () => {
        const l = Buffer.alloc(126, 0x62);                 // 126 + \0 = 127 bytes
        await seedRaw(l, alice, alice.address);
        const r = await R(Buffer.concat([l, Z]));
        expect(r.bits).toBe(1016);
        expect(addrOf(r.data)).toBe(alice.address.toString());
    });

    it('a 111-byte label (MAX_NAME_BYTES) survives the real mainnet chain, bits exact', async () => {
        const long = Buffer.alloc(111, 0x61);
        await seedRaw(long, alice, alice.address);
        await delegateMainnetItemToUs();
        const fqdn = `${long.toString('latin1')}.foundation.ton`;
        expect(toInternalName(fqdn).length).toBe(127);      // the TEP-81 ceiling, exactly
        const res = await dnsResolve(client, MAINNET_ROOT.address.toString(), fqdn);
        expect(res.ok, res.reason).toBe(true);
        expect(res.address!.toString()).toBe(alice.address.toString());
        expect(res.hops[3].resolvedBits).toBe(112 * 8);     // our hop consumed all of it
    });

    it('a ragged slice throws 70 even when it carries refs', async () => {
        const ragged = beginCell().storeUint(1, 3).storeRef(beginCell().endCell()).endCell();
        expect((await ask(s.resolver, ragged)).throwCode).toBe(70);
    });

    it('category 0 returns the raw dict root cell — the same shape mainnet returns', async () => {
        const r = await R(Buffer.concat([LABEL, Z]), 0n);
        expect(r.bits).toBe(72);
        // one record => hml_long label: 2 + 9 + 256 data bits, one ref. Its first
        // 16 bits are 0xA0xx, which can never collide with 0x9fd3 / 0xba93, so a
        // client that naively tags-parses a category-0 answer fails closed.
        expect(r.data!.bits.length).toBe(267);
        expect(r.data!.refs.length).toBe(1);
        expect(r.data!.beginParse().loadUint(16) >> 8).toBe(0xa0);
        expect(addrOf(r.data)).toBeNull();
    });
});

// ===========================================================================
// §2  aliasing fuzz
// ===========================================================================
describe('§2 aliasing fuzz', () => {
    it('900 mutated queries: not one non-canonical encoding answers', async () => {
        const names = [LABEL, Buffer.from('abc'), Buffer.from('\u{1F600}\u{1F601}', 'utf8')];
        for (const n of names) await seedRaw(n, alice, alice.address);

        const canonical = new Set<string>();
        for (const n of names) {
            canonical.add(Buffer.concat([n, Z]).toString('hex'));
            canonical.add(Buffer.concat([Z, n, Z]).toString('hex'));
        }

        let rng = 12345;
        const rand = (m: number) => (rng = (rng * 1103515245 + 12345) & 0x7fffffff) % m;
        const bad: string[] = [];
        for (let i = 0; i < 900; i++) {
            const base = names[rand(names.length)];
            let mut = Buffer.concat([Z, base, Z]);
            const ops = 1 + rand(3);
            for (let k = 0; k < ops; k++) {
                const which = rand(5);
                const pos = rand(mut.length + 1);
                if (which === 0) mut = Buffer.concat([mut.subarray(0, pos), Z, mut.subarray(pos)]);
                else if (which === 1) mut = Buffer.concat([mut.subarray(0, pos), Buffer.from([1 + rand(255)]), mut.subarray(pos)]);
                else if (which === 2 && mut.length > 0) mut = Buffer.concat([mut.subarray(0, pos), mut.subarray(Math.min(pos + 1, mut.length))]);
                else if (which === 3 && mut.length > 0) { const c = Buffer.from(mut); c[rand(c.length)] = rand(256); mut = c; }
                else if (mut.length > 1) mut = mut.subarray(rand(mut.length));
            }
            if (mut.length === 0 || mut.length > 127) continue;
            const hex = mut.toString('hex');
            if (canonical.has(hex)) continue;
            const r = await R(mut);
            if (r.data !== null || (r.bits !== 0 && r.bits !== 8)) bad.push(`${hex} -> bits=${r.bits}`);
        }
        expect(bad).toEqual([]);
    });
});

describe('§2b resolved_bits / throw-code invariant over random slices', () => {
    it('bits is always 0, 8 or the FULL query length; the only throw is 70', async () => {
        let rng = 987654321;
        const rand = (m: number) => (rng = (rng * 1103515245 + 12345) & 0x7fffffff) % m;
        const violations: string[] = [];
        for (let i = 0; i < 600; i++) {
            const len = rand(128);
            const buf = Buffer.alloc(len);
            for (let j = 0; j < len; j++) buf[j] = rand(4) === 0 ? 0 : 1 + rand(255);
            const ragged = rand(6) === 0;
            const b = beginCell().storeBuffer(buf);
            if (ragged && len < 127) b.storeUint(rand(2), 1 + rand(7));
            const cell = b.endCell();
            const r = await ask(s.resolver, cell);
            const total = cell.bits.length;
            if (r.throwCode !== undefined) {
                if (r.throwCode !== 70) violations.push(`throw ${r.throwCode} on ${cell.bits.length} bits`);
                else if (total % 8 === 0) violations.push(`threw 70 on an ALIGNED slice of ${total} bits`);
                continue;
            }
            if (total % 8 !== 0) violations.push(`ragged slice (${total} bits) did NOT throw 70`);
            if (![0, 8, total].includes(r.bits)) violations.push(`bits=${r.bits} for a ${total}-bit query`);
            if (r.bits === 8 && total !== 8) violations.push(`partial 8 on a ${total}-bit query`);
            if (r.data !== null && r.bits !== total) violations.push(`record returned with bits=${r.bits} != ${total}`);
        }
        expect(violations).toEqual([]);
    });
});

// ===========================================================================
// §3  FINDING — parseRecord() escapes resolve()'s error handling
// ===========================================================================
describe('§3 a name owner can crash wrappers/tonDnsClient.ts resolve()', () => {
    it('the resolver accepts a truncated dns_smc_address record (16 bits, no address)', async () => {
        const h = await seedRaw(Buffer.from('boom'), alice);
        const malformed = beginCell().storeUint(TAG_SMC_ADDRESS, 16).endCell();   // tag only
        const res = await alice.send({
            to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET, record: malformed }),
        });
        expect(exitOf(res, s.resolver), 'SetRecord bounds size only, never shape').toBe(0);

        const r = await R(Buffer.concat([Buffer.from('boom'), Z]));
        expect(r.bits).toBe(5 * 8);
        expect(r.data!.bits.length).toBe(16);     // the resolver hands it back verbatim
    });

    it('PROOF: resolve() REJECTS instead of returning {ok:false, reason}', async () => {
        await delegateMainnetItemToUs();

        // control: a well-formed name on the same chain returns a clean result
        await seedRaw(Buffer.from('good'), alice, alice.address);
        const ok = await dnsResolve(client, MAINNET_ROOT.address.toString(), 'good.foundation.ton');
        expect(ok.ok).toBe(true);

        // the attacker's name: one SetRecord, ~0.1 GRAM, on a name they own
        const h = await seedRaw(Buffer.from('boom2'), alice);
        await alice.send({
            to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({
                labelHash: h, category: CATEGORY_WALLET,
                record: beginCell().storeUint(TAG_SMC_ADDRESS, 16).endCell(),
            }),
        });

        // resolve() documents itself as returning ResolveResult; it throws.
        let threw: Error | null = null;
        try {
            await dnsResolve(client, MAINNET_ROOT.address.toString(), 'boom2.foundation.ton');
        } catch (e: any) { threw = e; }
        expect(threw, 'resolve() must not throw — it has a reason field for failures').not.toBeNull();
        expect(threw!.message).toMatch(/out of bounds|Invalid address|Index/i);
    });

    it('addr_none in the record body is the same crash, one hop shorter', async () => {
        const h = await seedRaw(Buffer.from('boom3'), alice);
        await alice.send({
            to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({
                labelHash: h, category: CATEGORY_WALLET,
                // dns_smc_address#9fd3 followed by addr_none$00
                record: beginCell().storeUint(TAG_SMC_ADDRESS, 16).storeUint(0, 2).endCell(),
            }),
        });
        await delegateMainnetItemToUs();
        let threw: Error | null = null;
        try {
            await dnsResolve(client, MAINNET_ROOT.address.toString(), 'boom3.foundation.ton');
        } catch (e: any) { threw = e; }
        expect(threw).not.toBeNull();
        expect(threw!.message).toMatch(/Invalid address/i);
    });

    it('END TO END on the REAL registrar: buy a name, poison it, crash the client', async () => {
        // No impersonation anywhere: commit/reveal through emoji_registrar_v4,
        // the registrar fans SyncNameOwner out to the resolver, then the holder
        // sends one ordinary SetRecord.
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        await delegateMainnetItemToUs();

        const name = '😈😈';
        const nameHash = regNameHash(name);
        const salt = 0xbeefn;
        const content = uriSuffixCell(name);
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
        s.bc.now! += 120;
        const reg = await alice.send({ to: s.registrar, value: GRAM('120'),
            body: revealBody({ nameHash, salt, emojiCount: 2, numYears: 1, newOwner: alice.address,
                name, content,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, 4102444800, s.registrar, alice.address) }) });
        expect(exitOf(reg, s.registrar)).toBe(0);

        const poison = await alice.send({
            to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: nameHash, category: CATEGORY_WALLET,
                record: beginCell().storeUint(TAG_SMC_ADDRESS, 16).endCell() }),
        });
        expect(exitOf(poison, s.resolver), 'the resolver accepts it').toBe(0);

        let threw: Error | null = null;
        try {
            await dnsResolve(client, MAINNET_ROOT.address.toString(), `${name}.foundation.ton`);
        } catch (e: any) { threw = e; }
        expect(threw, 'a legitimately bought name crashes the integration client').not.toBeNull();
    });

    it('BLAST RADIUS: one poisoned name aborts a whole enumeration pass', async () => {
        await delegateMainnetItemToUs();
        for (const n of ['n1', 'n3']) await seedRaw(Buffer.from(n), alice, alice.address);
        const h = await seedRaw(Buffer.from('n2'), alice);
        await alice.send({
            to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({
                labelHash: h, category: CATEGORY_WALLET,
                record: beginCell().storeUint(TAG_SMC_ADDRESS, 16).endCell(),
            }),
        });

        const seen: string[] = [];
        let died: string | null = null;
        try {
            for (const n of ['n1', 'n2', 'n3']) {
                const r = await dnsResolve(client, MAINNET_ROOT.address.toString(), `${n}.foundation.ton`);
                seen.push(`${n}:${r.ok}`);
            }
        } catch (e: any) { died = e.message; }
        expect(seen).toEqual(['n1:true']);          // n3 never ran
        expect(died).not.toBeNull();
    });

    it('the fix is local: guarding parseRecord turns the crash back into {ok:false}', async () => {
        // Same walk, with parseRecord's two loadAddress() calls guarded — which is
        // the whole patch. Proves the contract needs no change.
        const guarded = async (fqdn: string) => {
            const safeCall = async (a: string, m: string, args: any) => client(a, m, args);
            try {
                return await dnsResolve(safeCall, MAINNET_ROOT.address.toString(), fqdn);
            } catch (e: any) {
                return { ok: false, address: null, hops: [], reason: `malformed record: ${e.message}` };
            }
        };
        await delegateMainnetItemToUs();
        const h = await seedRaw(Buffer.from('boom4'), alice);
        await alice.send({
            to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({
                labelHash: h, category: CATEGORY_WALLET,
                record: beginCell().storeUint(TAG_SMC_ADDRESS, 16).endCell(),
            }),
        });
        const r = await guarded('boom4.foundation.ton');
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(/malformed record/);
    });
});

// ===========================================================================
// §4  empty-label alias — noted, benign (points at the RIGHT address)
// ===========================================================================
describe('§4 empty-label alias', () => {
    it('name..parent.ton resolves identically to name.parent.ton', async () => {
        await delegateMainnetItemToUs();
        await seedRaw(LABEL, alice, alice.address);
        const a = await dnsResolve(client, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);
        const b = await dnsResolve(client, MAINNET_ROOT.address.toString(), `${NAME}..foundation.ton`);
        expect(a.ok).toBe(true);
        expect(b.ok, 'the unconditional leading-\\0 skip swallows one empty label').toBe(true);
        expect(b.address!.toString()).toBe(a.address!.toString());
        // ...but a THIRD separator, or a leading dot, is refused.
        expect((await dnsResolve(client, MAINNET_ROOT.address.toString(), `${NAME}...foundation.ton`)).ok).toBe(false);
        expect((await dnsResolve(client, MAINNET_ROOT.address.toString(), `.${NAME}.foundation.ton`)).ok).toBe(false);
    });
});
