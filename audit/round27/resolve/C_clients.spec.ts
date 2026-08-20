// R27/resolve · C — WHAT EACH CLIENT ACTUALLY SEES.
//
// Three questions, all measurable without a network:
//   C1  Is our unregistered-name degradation the SAME as `.ton`'s and `.t.me`'s?
//       (If it is, every client already handles it and it is not a new failure.)
//   C2  Which names does tonapi's own input guard refuse — and will the chain
//       sell them?
//   C3  Does any reachable answer hit a shape a real client mis-handles?
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract, createShardAccount, internal } from '@ton/sandbox';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { deployStack, GRAM, Stack, sigUntil, wireCollection, YEAR, GRACE } from '../../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
} from '../../../wrappers/EmojiRegistrarV4';
import { itemSetRecordBody } from '../../../wrappers/EmojiNft';
import { walletRecordCell, CATEGORY_WALLET } from '../../../wrappers/EmojiResolverV2';
import { resolve as walk, toInternalName, formatTrace } from '../../../wrappers/tonDnsClient';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import {
    tryParseEmojiName, assertTonapiSafe, parseEmojiName, toPathSegment,
    TONAPI_BANNED_BYTE_LENGTHS,
} from '../../../integration/tonapi/emojiNames';
import {
    MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_TON_COLLECTION,
    MAINNET_USERNAMES_COLLECTION, MAINNET_FOUNDATION_ITEM, cells,
} from '../../../tests/fixtures/mainnetDns';

const sha256s = (x: string) => BigInt('0x' + createHash('sha256').update(x, 'utf8').digest('hex'));
const CAT_NEXT = sha256s('dns_next_resolver');
const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
const TAG_NEXT = 0xba93;
const OWNER = Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');
const Z = Buffer.from([0]);
const enc = (x: string) => Buffer.from(x, 'utf8');
const NAME = '\u{1F680}\u{1F319}';

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

async function ask(at: Address, sub: Buffer, category = CATEGORY_WALLET) {
    try {
        const r = await s.bc.runGetMethod(at, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(sub).endCell() } as any,
            { type: 'int', value: category } as any,
        ]);
        if (r.exitCode !== 0) return { ok: false as const, err: `exit_code ${r.exitCode}`, bits: -1, cell: null as Cell | null };
        const e: any = r.stack[1];
        return { ok: true as const, err: '', bits: Number((r.stack[0] as any).value),
                 cell: (e?.type === 'cell' ? e.cell : null) as Cell | null };
    } catch (e: any) {
        return { ok: false as const, err: e?.message ?? String(e), bits: -1, cell: null as Cell | null };
    }
}
function nextOf(c: Cell | null): Address | null {
    if (!c) return null;
    const p = c.beginParse();
    if (p.remainingBits < 16 + 267) return null;
    if (p.loadUint(16) !== TAG_NEXT) return null;
    return p.loadAddress();
}
const client = async (address: string, _m: string, args: { subdomain: Buffer; category: bigint }) => {
    const r = await ask(Address.parse(address), args.subdomain, args.category);
    if (!r.ok) throw new Error(r.err);
    return { bits: r.bits, data: r.cell };
};
async function installMainnet() {
    for (const a of MAINNET_DNS_ACCOUNTS) {
        const { code, data } = cells(a);
        await s.bc.setShardAccount(a.address, createShardAccount({
            address: a.address, code, data, balance: GRAM('100'), workchain: a.address.workChain }));
    }
}
const delegateBody = (to: Address) => beginCell()
    .storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64).storeUint(CAT_NEXT, 256)
    .storeRef(beginCell().storeUint(TAG_NEXT, 16).storeAddress(to).endCell()).endCell();

async function register(buyer: SandboxContract<TreasuryContract>, name: string, units: number) {
    const nameHash = regNameHash(name);
    const salt = 0x271n;
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    const r = await buyer.send({ to: s.registrar, value: GRAM('400'),
        body: revealBody({ nameHash, salt, emojiCount: units, numYears: 1, newOwner: buyer.address,
            name, content,
            signature: signAttestationV2(nameHash, units, content, s.signer.secretKey, sigUntil(s.bc),
                                         s.registrar, buyer.address) }) });
    return { nameHash, item: s.itemAddr(nameHash), r };
}

beforeEach(async () => {
    s = await deployStack();
    await wireCollection(s as any);
    alice = await s.bc.treasury('alice');
});

// ===========================================================================
// C1 · PARITY WITH THE ZONES EVERY CLIENT ALREADY SUPPORTS
// ===========================================================================
describe('C1 · is our "unregistered" answer the same shape .ton and .t.me give?', () => {
    it('all three zones delegate BLIND to a derived, never-deployed item', async () => {
        await installMainnet();
        const rows: { zone: string; q: Buffer; at: Address }[] = [
            { zone: '.ton      ', q: Buffer.from('\0qqzzxxnotaname77\0', 'latin1'), at: MAINNET_TON_COLLECTION.address },
            { zone: '.t.me     ', q: Buffer.from('\0qqzzxxnotaname77\0', 'latin1'), at: MAINNET_USERNAMES_COLLECTION.address },
            { zone: '.emj (us) ', q: Buffer.concat([Z, enc('\u{1F996}\u{1F996}'), Z]), at: s.collection },
        ];
        for (const row of rows) {
            const a = await ask(row.at, row.q);
            const item = nextOf(a.cell);
            const st = item ? await s.bc.getContract(item) : null;
            const b = item ? await ask(item, Z) : null;
            console.log(`  ${row.zone} q=${row.q.length}B  bits=${a.bits} (${a.bits / 8}B)`
                + `  delegate=${item ? 'YES' : 'no'}  target=${st?.accountState?.type ?? 'nonexistent'}`
                + `  hopB="${b?.err ?? `bits=${b?.bits}`}"`);
            // every one of them: partial resolution + delegation to a dead account
            expect(a.bits, row.zone).toBeGreaterThan(0);
            expect(a.bits, row.zone).toBeLessThan(row.q.length * 8);
            expect(item, row.zone).not.toBeNull();
            expect(st!.accountState?.type, row.zone).not.toBe('active');
            expect(b!.ok, row.zone).toBe(false);
        }
    });

    it('the FULL walk for an unregistered name is identical for .ton and for us', async () => {
        await installMainnet();
        await s.bc.sendMessage(internal({ from: OWNER, to: MAINNET_FOUNDATION_ITEM.address,
            value: GRAM('0.05'), body: delegateBody(s.collection) }));
        const ton = await walk(client, MAINNET_ROOT.address.toString(), 'qqzzxxnotaname77.ton');
        const emj = await walk(client, MAINNET_ROOT.address.toString(), `\u{1F996}\u{1F996}.foundation.ton`);
        console.log(`  .ton unregistered : hops=${ton.hops.length}  reason="${ton.reason}"`);
        console.log(`  .emj unregistered : hops=${emj.hops.length}  reason="${emj.reason}"`);
        expect(ton.ok).toBe(false);
        expect(emj.ok).toBe(false);
        expect(emj.reason).toBe(ton.reason);        // byte-for-byte the same failure
    });
});

// ===========================================================================
// C2 · tonapi's 48/52-BYTE GUARD — names the chain sells that tonapi 400s
// ===========================================================================
describe('C2 · the tonapi byte-length guard vs what the registrar will mint', () => {
    /** Concrete, ordinary names whose canonical spelling lands on a banned length. */
    function nameOfBytes(target: number): string | null {
        const t = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8')) as any;
        const unit = (h: string) => h.replace(/U\+/g, '').split('-')
            .map((x: string) => String.fromCodePoint(parseInt(x, 16))).join('');
        const bySize = new Map<number, string>();
        for (const c of [...t.codepoints, ...t.sequences]) {
            const n = normalizeEmojiName(unit(c));
            if (!n.ok) continue;
            const b = Buffer.byteLength(n.canonical, 'utf8');
            if (!bySize.has(b)) bySize.set(b, n.canonical);
        }
        const sizes = [...bySize.keys()].sort((a, b) => a - b);
        // breadth-first over <=7 units
        let cur: Map<number, number[]> = new Map([[0, []]]);
        for (let k = 1; k <= 7; k++) {
            const nxt = new Map<number, number[]>();
            for (const [b, comp] of cur) for (const sz of sizes) {
                const nb = b + sz;
                if (nb > 110) continue;
                if (!nxt.has(nb)) nxt.set(nb, [...comp, sz]);
            }
            if (nxt.has(target)) return nxt.get(target)!.map(x => bySize.get(x)!).join('');
            cur = nxt;
        }
        return null;
    }

    it('label lengths 33 and 37 are reachable with TWO emoji and the chain accepts them', () => {
        expect([...TONAPI_BANNED_BYTE_LENGTHS]).toEqual([48, 52]);
        for (const [labelBytes, banned] of [[33, 48], [37, 52]] as const) {
            const name = nameOfBytes(labelBytes)!;
            const n = normalizeEmojiName(name);
            const canonical = `${n.canonical}.emojiverse.ton`;
            console.log(`  label ${labelBytes}B "${name}" units=${n.emojiCount} chain=${n.ok ? 'ACCEPTS' : n.reason}`
                + `  canonical=${Buffer.byteLength(canonical, 'utf8')}B  -> tonapi HTTP 400 (banned ${banned})`);
            expect(n.ok).toBe(true);                                     // the chain will sell it
            expect(Buffer.byteLength(canonical, 'utf8')).toBe(banned);   // tonapi refuses it
            // our own kit refuses it locally, with a typed error
            const p = parseEmojiName(name);
            expect(() => assertTonapiSafe(p)).toThrow(/tonapi/);
        }
    });

    it('the registrar MINTS a 48-byte-canonical name and it resolves on chain', async () => {
        const name = nameOfBytes(33)!;
        const units = normalizeEmojiName(name).emojiCount;
        const { item, r } = await register(alice, name, units);
        const minted = (await s.bc.getContract(item)).accountState?.type;
        await alice.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        const a = await ask(s.collection, Buffer.concat([Z, enc(name), Z]));
        const b = await ask(nextOf(a.cell)!, Z);
        console.log(`  minted=${minted}  hop1 bits=${a.bits}  hop2 bits=${b.bits} record=${b.cell ? 'wallet' : 'none'}`);
        console.log(`  => resolves on chain, 400s at tonapi/Tonkeeper. Registered by an ordinary buyer.`);
        expect(minted).toBe('active');
        expect(b.cell).not.toBeNull();
        expect(r).toBeDefined();
    });

    it('`#️⃣` names need encodeURIComponent or the request never reaches the handler', () => {
        const p = parseEmojiName('#\u{FE0F}\u{20E3}.emj');
        const seg = toPathSegment(p.canonical);
        const raw = new URL(`https://tonapi.io/v2/dns/${p.canonical}/resolve`);
        const safe = new URL(`https://tonapi.io/v2/dns/${seg}/resolve`);
        console.log(`  raw  pathname="${raw.pathname}"  hash="${raw.hash.slice(0, 20)}…"`);
        console.log(`  safe pathname="${safe.pathname.slice(0, 40)}…"`);
        expect(raw.pathname).toBe('/v2/dns/');            // everything became the fragment
        expect(safe.pathname).toContain('%23');
    });
});

// ===========================================================================
// C3 · SHAPES A CLIENT MIS-HANDLES
// ===========================================================================
describe('C3 · answer shapes across every state a name can be in', () => {
    it('no reachable state returns (bits>0, EMPTY CELL) — the shape tongo 500s on', async () => {
        const { item } = await register(alice, NAME, 2);
        const probe = async (label: string, cat: bigint) => {
            const r = await ask(item, Z, cat);
            const empty = r.cell !== null && r.cell.bits.length === 0 && r.cell.refs.length === 0;
            console.log(`  ${label.padEnd(28)} bits=${r.bits} cell=${r.cell ? (empty ? 'EMPTY!!' : 'cell') : 'null'}`);
            expect(empty, label).toBe(false);
            return r;
        };
        await probe('no records, cat=wallet', CATEGORY_WALLET);
        await probe('no records, cat=0 (all)', 0n);
        await alice.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        await probe('1 record,  cat=wallet', CATEGORY_WALLET);
        await probe('1 record,  cat=0 (all)', 0n);
        await probe('1 record,  cat=site (miss)', sha256s('site'));
        await probe('1 record,  cat=next_resolver', CAT_NEXT);
        // and the collection
        const c = await ask(s.collection, Buffer.concat([Z, enc(NAME), Z]), 0n);
        console.log(`  collection cat=0            bits=${c.bits} cell=${c.cell ? 'cell' : 'null'}`);
    });

    it('a LAPSED name: the item is still deployed but stops resolving cleanly (bits=0)', async () => {
        const { item } = await register(alice, NAME, 2);
        await alice.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        const live = await ask(item, Z);
        s.bc.now! += YEAR + GRACE + 10;
        const dead = await ask(item, Z);
        console.log(`  in term:   bits=${live.bits} record=${live.cell ? 'wallet' : 'none'}`);
        console.log(`  post-grace bits=${dead.bits} record=${dead.cell ? 'wallet' : 'none'}   (account still active)`);
        expect(live.bits).toBe(8);
        expect(dead.bits).toBe(0);                 // clean NOT FOUND, not a stale address
        expect(dead.cell).toBeNull();
        // through the walker
        await installMainnet();
        await s.bc.sendMessage(internal({ from: OWNER, to: MAINNET_FOUNDATION_ITEM.address,
            value: GRAM('0.05'), body: delegateBody(s.collection) }));
        const res = await walk(client, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);
        console.log(`  walker: ${res.reason}`);
        expect(res.reason).toBe('resolved_bits = 0 (name not found)');
    });

    it('the LONGEST legal name (110 bytes) resolves from the mainnet root', async () => {
        const t = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8')) as any;
        const unit = (h: string) => h.replace(/U\+/g, '').split('-')
            .map((x: string) => String.fromCodePoint(parseInt(x, 16))).join('');
        const bySize = new Map<number, string>();
        for (const c of [...t.codepoints, ...t.sequences]) {
            const n = normalizeEmojiName(unit(c));
            if (!n.ok) continue;
            const b = Buffer.byteLength(n.canonical, 'utf8');
            if (!bySize.has(b)) bySize.set(b, n.canonical);
        }
        const sizes = [...bySize.keys()].sort((a, b) => a - b);
        let best: { name: string; bytes: number } | null = null;
        let cur: Map<number, number[]> = new Map([[0, []]]);
        for (let k = 1; k <= 7; k++) {
            const nxt = new Map<number, number[]>();
            for (const [b, comp] of cur) for (const sz of sizes) {
                const nb = b + sz;
                if (nb > 110) continue;
                if (!nxt.has(nb)) nxt.set(nb, [...comp, sz]);
            }
            for (const [b, comp] of nxt) {
                if (!best || b > best.bytes) best = { name: comp.map(x => bySize.get(x)!).join(''), bytes: b };
            }
            cur = nxt;
        }
        const name = best!.name;
        const units = normalizeEmojiName(name).emojiCount;
        console.log(`  longest reachable name: ${best!.bytes}B, ${units} units`);
        const { item } = await register(alice, name, units);
        expect((await s.bc.getContract(item)).accountState?.type).toBe('active');
        await alice.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });

        await installMainnet();
        await s.bc.sendMessage(internal({ from: OWNER, to: MAINNET_FOUNDATION_ITEM.address,
            value: GRAM('0.05'), body: delegateBody(s.collection) }));
        const fqdn = `${name}.foundation.ton`;
        const internalLen = toInternalName(fqdn).length;
        const res = await walk(client, MAINNET_ROOT.address.toString(), fqdn);
        console.log(`  internal name ${internalLen}B; query with self byte ${internalLen + 1}B`
            + `  -> ok=${res.ok} hops=${res.hops.length} ${res.reason ?? ''}`);
        expect(res.ok, res.reason).toBe(true);
        expect(res.address!.toString()).toBe(alice.address.toString());
        // and the .emojiverse.ton suffix is 1 byte longer than .foundation.ton
        const real = `${name}.emojiverse.ton`;
        console.log(`  real FQDN "${real.slice(0, 20)}…" internal ${toInternalName(real).length}B`
            + ` + self byte = ${toInternalName(real).length + 1}B  (cell limit 127B)`);
        expect(toInternalName(real).length + 1).toBeLessThanOrEqual(127);
    });
});
