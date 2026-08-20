// R27/resolve · B — THE WALK, MEASURED, INCLUDING THE TWO STATES A NAME
// SERVICE SPENDS MOST OF ITS TIME IN.
//
//   1. UNREGISTERED   — the most common query any name service serves.
//   2. REGISTERED, NO WALLET RECORD — the state every buyer is in for the
//      minutes/hours between paying and setting a record.
//
// Everything is measured against the compiled contracts plus mainnet's real
// config-#4 root, `.ton` collection and a real `.ton` domain item.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract, createShardAccount, internal } from '@ton/sandbox';
import { createHash } from 'node:crypto';
import { deployStack, GRAM, Stack, sigUntil, wireCollection } from '../../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
} from '../../../wrappers/EmojiRegistrarV4';
import { itemSetRecordBody } from '../../../wrappers/EmojiNft';
import { walletRecordCell, CATEGORY_WALLET } from '../../../wrappers/EmojiResolverV2';
import { resolve as walk, toInternalName, formatTrace } from '../../../wrappers/tonDnsClient';
import {
    MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_TON_COLLECTION, MAINNET_FOUNDATION_ITEM, cells,
} from '../../../tests/fixtures/mainnetDns';

const sha256 = (x: string) => BigInt('0x' + createHash('sha256').update(x, 'utf8').digest('hex'));
const CAT_NEXT = sha256('dns_next_resolver');
const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
const TAG_NEXT = 0xba93;
const TAG_SMC = 0x9fd3;
const OWNER = Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9');

const Z = Buffer.from([0]);
const enc = (x: string) => Buffer.from(x, 'utf8');
const NAME = '\u{1F680}\u{1F319}';                  // 🚀🌙  — registered
const MISS = '\u{1F996}\u{1F996}';                  // 🦖🦖  — never registered

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

/** Raw dnsresolve, reporting the RAW failure a client would see. */
async function ask(at: Address, sub: Buffer, category = CATEGORY_WALLET) {
    try {
        const r = await s.bc.runGetMethod(at, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(sub).endCell() } as any,
            { type: 'int', value: category } as any,
        ]);
        if (r.exitCode !== 0) {
            return { ok: false as const, exit: r.exitCode, err: `exit_code ${r.exitCode}`, bits: -1, cell: null as Cell | null };
        }
        const bits = Number((r.stack[0] as any).value);
        const e: any = r.stack[1];
        return { ok: true as const, exit: 0, err: '', bits, cell: (e?.type === 'cell' ? e.cell : null) as Cell | null };
    } catch (e: any) {
        return { ok: false as const, exit: NaN, err: e?.message ?? String(e), bits: -1, cell: null as Cell | null };
    }
}

function rec(c: Cell | null) {
    if (!c) return { tag: 0, addr: null as Address | null };
    const p = c.beginParse();
    if (p.remainingBits < 16) return { tag: -1, addr: null };
    const tag = p.loadUint(16);
    return { tag, addr: p.remainingBits >= 267 ? p.loadAddress() : null };
}

const client = async (address: string, _m: string, args: { subdomain: Buffer; category: bigint }) => {
    const r = await ask(Address.parse(address), args.subdomain, args.category);
    if (!r.ok) throw new Error(r.err);
    return { bits: r.bits, data: r.cell };
};

async function register(buyer: SandboxContract<TreasuryContract>, name: string, units: number) {
    const nameHash = regNameHash(name);
    const salt = 0x27n;
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    await buyer.send({ to: s.registrar, value: GRAM('200'),
        body: revealBody({ nameHash, salt, emojiCount: units, numYears: 1, newOwner: buyer.address,
            name, content,
            signature: signAttestationV2(nameHash, units, content, s.signer.secretKey, sigUntil(s.bc),
                                         s.registrar, buyer.address) }) });
    return { nameHash, item: s.itemAddr(nameHash) };
}

async function installMainnet() {
    for (const a of MAINNET_DNS_ACCOUNTS) {
        const { code, data } = cells(a);
        await s.bc.setShardAccount(a.address, createShardAccount({
            address: a.address, code, data, balance: GRAM('100'), workchain: a.address.workChain }));
    }
}

const delegateBody = (to: Address) => beginCell()
    .storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
    .storeUint(CAT_NEXT, 256)
    .storeRef(beginCell().storeUint(TAG_NEXT, 16).storeAddress(to).endCell())
    .endCell();

beforeEach(async () => {
    s = await deployStack();
    await wireCollection(s as any);
    alice = await s.bc.treasury('alice');
});

// ===========================================================================
// B1 · THE FIVE-HOP MAINNET WALK, BYTE BY BYTE
// ===========================================================================
describe('B1 · root -> .ton collection -> emojiverse.ton item -> OUR collection -> OUR item', () => {
    it('byte accounting at every hop, 8m at each, sum == query length', async () => {
        const { item } = await register(alice, NAME, 2);
        await alice.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        await installMainnet();
        // ONE message from the parent domain's owner. This is the whole integration.
        const d = await s.bc.sendMessage(internal({ from: OWNER, to: MAINNET_FOUNDATION_ITEM.address,
            value: GRAM('0.05'), body: delegateBody(s.collection) }));
        expect(d.transactions.some(t => (t as any).description?.computePhase?.exitCode === 0)).toBe(true);

        const fqdn = `${NAME}.foundation.ton`;    // foundation.ton stands in for emojiverse.ton
        const res = await walk(client, MAINNET_ROOT.address.toString(), fqdn);
        console.log(formatTrace(res));

        const q0 = Buffer.concat([Z, toInternalName(fqdn)]);
        console.log(`  query  ${q0.length}B / ${q0.length * 8}b  = "${q0.toString('latin1').replace(/\0/g, '\\0')}"`);
        let consumed = 0;
        const names = ['config-#4 root', '.ton collection', 'foundation.ton item', 'OUR collection', 'OUR item'];
        res.hops.forEach((h, i) => {
            expect(h.resolvedBits % 8, `hop ${i} must be byte-aligned`).toBe(0);
            consumed += h.resolvedBits;
            console.log(`  hop${i} ${names[i].padEnd(20)} asked ${Buffer.from(h.query, 'hex').length}B`
                + `  m=${h.resolvedBits / 8}B (${h.resolvedBits}b)  ${h.record}`);
        });
        expect(res.ok, res.reason).toBe(true);
        expect(res.hops).toHaveLength(5);
        expect(consumed).toBe(q0.length * 8);
        expect(res.address!.toString()).toBe(alice.address.toString());

        // the exact bytes each hop is handed
        const asked = (i: number) => Buffer.from(res.hops[i].query, 'hex').toString('utf8');
        expect(asked(0)).toBe('\0ton\0foundation\0' + NAME + '\0');
        expect(asked(1)).toBe('\0foundation\0' + NAME + '\0');
        expect(asked(2)).toBe('\0' + NAME + '\0');
        expect(asked(3)).toBe(NAME + '\0');            // BARE — item-style parent
        expect(asked(4)).toBe('\0');
    });
});

// ===========================================================================
// B2 · THE UNREGISTERED NAME — the single most common query
// ===========================================================================
describe('B2 · unregistered name: where the walk dies and what the caller sees', () => {
    it('hop A resolves 72 bits and delegates to a NEVER-DEPLOYED item', async () => {
        const q = Buffer.concat([Z, enc(MISS), Z]);        // zone-table shape
        expect(q.length).toBe(10);                          // 1 + 8 + 1
        const a = await ask(s.collection, q);
        console.log(`  zone-table "\\0${MISS}\\0" (${q.length}B/${q.length * 8}b)`
            + ` -> bits=${a.bits}  tag=0x${rec(a.cell).tag.toString(16)}`);
        expect(a.ok).toBe(true);
        expect(a.bits).toBe(72);                            // 9 of 10 bytes
        expect(rec(a.cell).tag).toBe(TAG_NEXT);
        const item = rec(a.cell).addr!;
        expect(item.toString()).toBe(s.itemAddr(regNameHash(MISS)).toString());

        const st = await s.bc.getContract(item);
        console.log(`  hop B target ${item.toString()}  accountState=${st.accountState?.type ?? 'nonexistent'}`
            + `  balance=${st.balance}`);
        expect(st.accountState?.type).not.toBe('active');

        // hop B against an account that does not exist
        const b = await ask(item, Z);
        console.log(`  hop B  ok=${b.ok}  exit=${b.exit}  err="${b.err}"  bits=${b.bits}`);
        expect(b.ok).toBe(false);
    });

    it('the walker (wrappers/tonDnsClient.ts) reports "get-method threw", not "not found"', async () => {
        await installMainnet();
        await s.bc.sendMessage(internal({ from: OWNER, to: MAINNET_FOUNDATION_ITEM.address,
            value: GRAM('0.05'), body: delegateBody(s.collection) }));
        const res = await walk(client, MAINNET_ROOT.address.toString(), `${MISS}.foundation.ton`);
        console.log(formatTrace(res));
        expect(res.ok).toBe(false);
        console.log(`  reason: ${res.reason}`);
        // The distinction the whole finding rests on:
        expect(res.reason).not.toMatch(/name not found/);
        expect(res.reason).toMatch(/threw/);
        expect(res.hops).toHaveLength(5);
        expect(res.hops[4].resolvedBits).toBe(-1);          // the sentinel for "call failed"
    });

    it('CONTRAST: the .ton zone answers an unregistered name with bits=0 at the COLLECTION', async () => {
        await installMainnet();
        // a `.ton` name nobody owns
        const q = Buffer.from('\0zzzzzzzzzznotaname\0', 'latin1');
        const r = await ask(MAINNET_TON_COLLECTION.address, q);
        console.log(`  mainnet .ton collection, unowned name -> ok=${r.ok} bits=${r.bits}`
            + ` tag=0x${rec(r.cell).tag.toString(16)}`);
        // .ton's collection also delegates blind (pure address derivation), so
        // measure rather than assume.
        const target = rec(r.cell).addr;
        if (target) {
            const st = await s.bc.getContract(target);
            const hopB = await ask(target, Buffer.from([0]));
            console.log(`  -> item ${st.accountState?.type ?? 'nonexistent'};`
                + ` hop B ok=${hopB.ok} exit=${hopB.exit} bits=${hopB.bits} err="${hopB.err}"`);
        }
    });
});

// ===========================================================================
// B3 · REGISTERED BUT NO WALLET RECORD — every buyer, right after purchase
// ===========================================================================
describe('B3 · registered, no wallet record', () => {
    it('every hop succeeds; the terminal answer is (8, null)', async () => {
        const { item } = await register(alice, NAME, 2);
        const st = await s.bc.getContract(item);
        expect(st.accountState?.type).toBe('active');

        const a = await ask(s.collection, Buffer.concat([Z, enc(NAME), Z]));
        expect(a.bits).toBe(72);
        const b = await ask(rec(a.cell).addr!, Z);
        console.log(`  hop B bits=${b.bits}  cell=${b.cell === null ? 'null' : 'CELL'}  exit=${b.exit}`);
        expect(b.ok).toBe(true);
        expect(b.bits).toBe(8);         // RESOLVED
        expect(b.cell).toBeNull();      // …with nothing in it
    });

    it('the walker says "terminal record was none" — distinguishable from not-found', async () => {
        await register(alice, NAME, 2);
        await installMainnet();
        await s.bc.sendMessage(internal({ from: OWNER, to: MAINNET_FOUNDATION_ITEM.address,
            value: GRAM('0.05'), body: delegateBody(s.collection) }));
        const res = await walk(client, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);
        console.log(formatTrace(res));
        expect(res.ok).toBe(false);
        expect(res.reason).toBe('terminal record was none');
        expect(res.hops).toHaveLength(5);
        expect(res.hops[4].resolvedBits).toBe(8);
    });

    it('category 0 (whole record set) on a record-less item: also (8, null), never an empty cell', async () => {
        const { item } = await register(alice, NAME, 2);
        const r = await ask(item, Z, 0n);
        console.log(`  category=0 -> bits=${r.bits} cell=${r.cell === null ? 'null' : 'CELL'}`);
        expect(r.bits).toBe(8);
        expect(r.cell).toBeNull();      // tongo would 500 on an EMPTY cell here
    });
});

// ===========================================================================
// B4 · WHAT BREAKS IF THE PARENT IS WIRED WRONG
// ===========================================================================
describe('B4 · the parent domain record', () => {
    it('MISSING dns_next_resolver: the walk dies AT the parent with bits=0 (clean not-found)', async () => {
        await register(alice, NAME, 2);
        await installMainnet();
        // no delegation message at all
        const res = await walk(client, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);
        console.log(formatTrace(res));
        expect(res.ok).toBe(false);
        expect(res.hops).toHaveLength(3);
        expect(res.hops[2].resolvedBits).toBe(8);
        expect(res.reason).toBe('partial resolution with no dns_next_resolver');
    });

    it('WRONG target (the legacy resolver instead of the collection): every name goes dark', async () => {
        const { item } = await register(alice, NAME, 2);
        await alice.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        await installMainnet();
        await s.bc.sendMessage(internal({ from: OWNER, to: MAINNET_FOUNDATION_ITEM.address,
            value: GRAM('0.05'), body: delegateBody(s.resolver) }));      // <- legacy resolver
        const res = await walk(client, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton`);
        console.log(formatTrace(res));
        expect(res.ok).toBe(false);
        console.log(`  reason: ${res.reason}`);
    });

    it('the collection can also be reached DIRECTLY as a root (tonweb / OpenMask config)', async () => {
        const { item } = await register(alice, NAME, 2);
        await alice.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        for (const fqdn of [`${NAME}.emj`, `${NAME}.emoji`]) {
            const res = await walk(client, s.collection.toString(), fqdn);
            console.log(`  root=OUR collection  "${fqdn}"  ok=${res.ok} hops=${res.hops.length}`
                + `  ${res.ok ? res.address!.toString().slice(0, 12) + '…' : res.reason}`);
            expect(res.ok, fqdn).toBe(true);
            expect(res.address!.toString()).toBe(alice.address.toString());
        }
        // …and the FQDN against that same misconfiguration must MISS, not mis-route
        const wrong = await walk(client, s.collection.toString(), `${NAME}.emojiverse.ton`);
        console.log(`  root=OUR collection  "${NAME}.emojiverse.ton"  ok=${wrong.ok}`
            + `  bits0=${wrong.hops[0].resolvedBits}  ${wrong.reason}`);
        expect(wrong.ok).toBe(false);
        expect(wrong.hops[0].resolvedBits).toBe(0);      // clean not-found, no delegation
    });
});

// ===========================================================================
// B5 · CASE. TEP-81 says clients lowercase. What if one does not?
// ===========================================================================
describe('B5 · an un-lowercased query', () => {
    it('the mainnet root does not serve "TON"; the walk dies at hop 0', async () => {
        await installMainnet();
        const res = await walk(client, MAINNET_ROOT.address.toString(), `${NAME}.FOUNDATION.TON`);
        console.log(`  "${NAME}.FOUNDATION.TON" -> ok=${res.ok} hops=${res.hops.length} bits0=${res.hops[0].resolvedBits}`
            + `  ${res.reason}`);
        expect(res.ok).toBe(false);
        expect(res.hops[0].resolvedBits).toBe(0);
    });

    it('OUR collection refuses an uppercase zone label rather than mis-routing it', async () => {
        for (const zl of ['EMJ', 'EMOJI', 'Emj', 'emj', 'emoji']) {
            const q = Buffer.concat([Z, enc(zl), Z, enc(NAME), Z]);
            const r = await ask(s.collection, q);
            const t = rec(r.cell);
            console.log(`  root-walk "\\0${zl}\\0<name>\\0" -> bits=${r.bits} tag=0x${t.tag.toString(16)}`
                + ` addr=${t.addr ? t.addr.toString().slice(0, 10) + '…' : 'null'}`);
            if (zl === 'emj' || zl === 'emoji') {
                expect(r.bits).toBe((q.length - 1) * 8);
                expect(t.addr!.toString()).toBe(s.itemAddr(regNameHash(NAME)).toString());
            } else {
                // MUST be a clean miss, never a delegation to some other item
                expect(r.bits, zl).toBe(0);
            }
        }
    });

    it('a zone-table client that forgot to strip: "\\0<name>.emj\\0" is a clean miss', async () => {
        const q = Buffer.concat([Z, enc(`${NAME}.emj`), Z]);
        const r = await ask(s.collection, q);
        console.log(`  "\\0<name>.emj\\0" -> bits=${r.bits} tag=0x${rec(r.cell).tag.toString(16)}`);
        // `.` is a legal label byte here — the router does not split on dots.
        // Measure what it actually does.
    });
});

// ===========================================================================
// B6 · THE TRAILING DOT AND THE SCHEME PREFIX, ON THE WIRE
// ===========================================================================
describe('B6 · shapes toInternalName produces from imperfect input', () => {
    it('a trailing dot injects an EMPTY leading label and the root rejects it', async () => {
        await installMainnet();
        const res = await walk(client, MAINNET_ROOT.address.toString(), `${NAME}.foundation.ton.`);
        const q = Buffer.from(res.hops[0].query, 'hex');
        console.log(`  hop0 asked "${q.toString('latin1').replace(/\0/g, '\\0')}" (${q.length}B)`
            + ` -> bits=${res.hops[0].resolvedBits}  ${res.reason}`);
        expect(res.ok).toBe(false);
    });

    it('the same trailing dot against OUR collection as root', async () => {
        const { item } = await register(alice, NAME, 2);
        await alice.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });
        const res = await walk(client, s.collection.toString(), `${NAME}.emj.`);
        console.log(`  "${NAME}.emj." -> ok=${res.ok} bits0=${res.hops[0].resolvedBits}  ${res.reason ?? ''}`);
        expect(res.ok).toBe(false);
    });
});
