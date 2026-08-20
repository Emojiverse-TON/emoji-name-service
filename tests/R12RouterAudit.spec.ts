// R12RouterAudit.spec.ts — ADVERSARIAL AUDIT OF THE R12 dnsresolve ROUTER.
//
// R12 turned `emoji_nft_collection.tolk`'s `dnsresolve` from a constant-time stub
// (consume 8 or 48 bits, point at ONE shared resolver) into a ROUTER that parses
// the label out of the query, hashes it, and points at THAT NAME'S OWN ITEM. The
// parser is new code on the one surface an untrusted party calls directly, so it
// is audited here against an INDEPENDENT MODEL of the intended behaviour rather
// than against itself.
//
// The four classes hunted:
//   1. resolved_bits OVER-CLAIM   — a zone that claims more bits than it was
//      given corrupts or crashes a TEP-81 walk (the client-crashing class).
//   2. WRONG ADDRESS DERIVATION   — a separator byte leaking into (or a label
//      byte falling out of) the hash points every name at the wrong item.
//   3. LABEL BUILDER OVERFLOW     — the builder caps at 1023 bits; an input that
//      overflows it aborts with exit 8 instead of answering.
//   4. ZONE-SHORTCUT MIS-SPLIT    — "\0emoji\0" is compared before the label is
//      read; a crafted name must not be mis-split, mis-routed or looped.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { createHash } from 'crypto';
import { createShardAccount, internal, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, Stack, ITEM_CODE, regNameHash, uriSuffixCell, sigUntil } from './_fixture';
import {
    commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody,
} from '../wrappers/EmojiRegistrarV4';
import { itemAddress, itemSetRecordBody, setResolverBody , announceMinterBody } from '../wrappers/EmojiNft';
import { CATEGORY_WALLET, walletRecordCell } from '../wrappers/EmojiResolverV2';
import {
    MAINNET_DNS_ACCOUNTS, MAINNET_ROOT, MAINNET_TON_COLLECTION, MAINNET_FOUNDATION_ITEM, cells,
} from './fixtures/mainnetDns';
import { resolve } from '../wrappers/tonDnsClient';

const TAG_NEXT_RESOLVER = 0xba93;
const TAG_SMC_ADDRESS = 0x9fd3;
const Z = Buffer.from([0]);
const B = (x: string) => Buffer.from(x, 'utf8');
const L = (x: string) => Buffer.from(x, 'latin1');
const ZONE = L('\0emoji\0');
/** R23-EMJ: the second zone label, co-equal with the first. `.emj` is an ALIAS —
 *  same item, same owner, same records — because the zone label is consumed
 *  before the name label is read, so both suffixes converge on one sha256(label). */
const ZONE_ALT = L('\0emj\0');
/** The two zone labels BARE, as an item-style parent delivers them. */
const ZONE_LABELS = [B('emoji'), B('emj')];

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

const sha256 = (b: Buffer) => BigInt('0x' + createHash('sha256').update(b).digest('hex'));
const itemFor = (label: Buffer) => itemAddress(ITEM_CODE(), sha256(label), s.collection).toString();

// ---------------------------------------------------------------------------
// THE HARNESS
// ---------------------------------------------------------------------------
interface Ans { bits: number; tag: number; addr: string | null; threw?: number; gas?: number }

/** Ask the collection with an ARBITRARY cell, so ragged/ref-bearing slices are expressible. */
async function askCell(c: Cell, category: bigint = CATEGORY_WALLET, at?: Address): Promise<Ans> {
    try {
        const r = await s.bc.runGetMethod(at ?? s.collection, 'dnsresolve', [
            { type: 'slice', cell: c } as any, { type: 'int', value: category } as any]);
        if (r.exitCode !== 0) return { bits: -1, tag: 0, addr: null, threw: r.exitCode };
        const e: any = r.stack[1];
        const rec: Cell | null = e?.type === 'cell' ? e.cell : null;
        let tag = 0; let addr: string | null = null;
        if (rec) {
            const p = rec.beginParse();
            if (p.remainingBits >= 16) tag = p.loadUint(16);
            if (p.remainingBits >= 267) addr = p.loadAddress().toString();
        }
        return { bits: Number((r.stack[0] as any).value), tag, addr, gas: Number((r as any).gasUsed ?? 0) };
    } catch (e: any) {
        return { bits: -1, tag: 0, addr: null, threw: e.exitCode ?? -1 };
    }
}

const ask = (q: Buffer, category: bigint = CATEGORY_WALLET, at?: Address) =>
    askCell(beginCell().storeBuffer(q).endCell(), category, at);

/**
 * THE INDEPENDENT MODEL — the router's contract, written from the spec, not from
 * the Tolk. Every divergence between this and the chain is a finding.
 *
 *   A  "\0<label>\0"          -> consume "\0<label>",        leave "\0"
 *   B  "\0emoji\0<label>\0"   -> consume "\0emoji\0<label>",  leave "\0"
 *   B' "\0emj\0<label>\0"     -> consume "\0emj\0<label>",    leave "\0"   (R23-EMJ)
 *   C  "<label>\0"            -> consume "<label>",          leave "\0"
 *
 * R23-2: a query that CONTINUES IN A REF is not a query we read in full, so it is
 * NOT FOUND — see the `refs` parameter.
 * R23-EMJ: a label equal to a zone label is the ZONE in every shape, never a name.
 */
function model(q: Buffer, refs = 0): Ans {
    const no: Ans = { bits: 0, tag: 0, addr: null };
    // R23-2. THE ROUTER MEASURES `remainingBitsCount()`, WHICH CANNOT SEE REFS, so
    // "nothing may follow the separator" used to pass for a query whose root cell
    // ended at the terminator and continued in a reference — and `evil.🚀.emoji`
    // was answered with 🚀's delegation, a deeper name silently resolving to its
    // parent. TEP-81's wire form is a flat byte string and no conformant builder
    // splits one across cells, so refusing costs nothing.
    if (refs !== 0) return no;
    if (q.length === 0) return no;
    if (q.length === 1 && q[0] === 0) return { bits: 8, tag: 0, addr: null };
    let i = 0; let consumed = 0;
    if (q.length >= 7 && q.subarray(0, 7).equals(ZONE)) {
        i = 6; consumed = 48;                                  // ate "\0emoji"
        if (q.length - i === 1) return { bits: q.length * 8, tag: 0, addr: null };
    } else if (q.length >= 5 && q.subarray(0, 5).equals(ZONE_ALT)) {
        // R23-EMJ: byte-for-byte the same shape one label shorter. `else if`
        // because the two prefixes agree on 00 65 6d and diverge on byte 4
        // ('o' vs 'j'), so at most one can ever match.
        i = 4; consumed = 32;                                  // ate "\0emj"
        if (q.length - i === 1) return { bits: q.length * 8, tag: 0, addr: null };
    }
    if (q[i] === 0) { i += 1; consumed += 8; }                 // leading separator, if present
    const start = i;
    while (i < q.length && q[i] !== 0) i += 1;
    const terminated = i < q.length;
    const labelLen = i - start;
    consumed += labelLen * 8;
    if (!terminated || labelLen === 0 || q.length - i !== 1) return no;
    const label = q.subarray(start, i);
    // R23-EMJ / R23-3. A ZONE LABEL IS NEVER A NAME, WHICHEVER SHAPE DELIVERS IT.
    // The prefix branches above only fire on the SEPARATOR-LED shape, so an
    // item-style parent handing the label BARE ("emoji\0") fell through to the
    // name path and delegated to item(sha256("emoji")) — the same zone label
    // resolving as the ZONE under one parent and as a NAME under another, which
    // is the one input where this router's root-agnostic equivalence did not
    // hold. Both spellings now answer as the zone in both shapes.
    if (ZONE_LABELS.some((z) => z.equals(label))) {
        return { bits: q.length * 8, tag: 0, addr: null };
    }
    return { bits: consumed, tag: TAG_NEXT_RESOLVER, addr: itemFor(label) };
}

/** Every invariant that must hold for EVERY input, plus model agreement. */
function assertMatchesModel(q: Buffer, got: Ans, why = '', refs = 0) {
    const tag = `${why} q=${q.toString('hex')} (${q.length}B)`;
    expect(got.threw, `${tag}: must not throw on a byte-aligned query`).toBeUndefined();
    expect(got.bits, `${tag}: bits >= 0`).toBeGreaterThanOrEqual(0);
    expect(got.bits % 8, `${tag}: bits must be byte-aligned`).toBe(0);
    expect(got.bits, `${tag}: OVER-CLAIM`).toBeLessThanOrEqual(q.length * 8);
    const want = model(q, refs);
    expect({ bits: got.bits, tag: got.tag, addr: got.addr }, `${tag}: model divergence`)
        .toEqual({ bits: want.bits, tag: want.tag, addr: want.addr });
    // THE HAND-OFF CONTRACT, asserted directly rather than via the model: when we
    // delegate, the remainder handed to the item must be EXACTLY the one "\0" it
    // takes as its self-reference byte. Anything else strands the walk one hop on.
    if (got.tag === TAG_NEXT_RESOLVER) {
        expect(q.subarray(got.bits / 8), `${tag}: remainder handed to the item`).toEqual(Z);
    }
}

async function register(buyer: SandboxContract<TreasuryContract>, name: string, emojiCount: number) {
    const nameHash = regNameHash(name);
    const salt = 0xa11cen;
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    await buyer.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount, numYears: 1, newOwner: buyer.address, name, content,
            signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
    const owner = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: nameHash } as any]);
    expect(owner.exitCode, `registration failed for ${name}`).toBe(0);
    return nameHash;
}

beforeAll(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.resolver) });
});

// ===========================================================================
// 1. THE PARSER, AGAINST AN INDEPENDENT MODEL
// ===========================================================================
describe('R12-A · the router agrees with the spec on every shape we can name', () => {
    it('the three documented shapes, for labels 1..127 bytes, exactly', async () => {
        // 127 bytes is the whole slice; the label is bounded by what still fits.
        for (const n of [1, 2, 3, 4, 7, 8, 31, 32, 63, 64, 111, 119, 124, 125, 126, 127]) {
            const lbl = Buffer.alloc(n, 0x41 + (n % 26));
            const A = Buffer.concat([Z, lbl, Z]);
            const C = Buffer.concat([lbl, Z]);
            const Bq = Buffer.concat([ZONE, lbl, Z]);
            if (A.length <= 127) assertMatchesModel(A, await ask(A), 'A');
            if (C.length <= 127) assertMatchesModel(C, await ask(C), 'C');
            if (Bq.length <= 127) assertMatchesModel(Bq, await ask(Bq), 'B');
        }
    });

    it('every truncation of a valid query of each shape (ragged excluded)', async () => {
        const lbl = B('❤️❤️❤️');
        const fulls = [
            Buffer.concat([Z, lbl, Z]),
            Buffer.concat([ZONE, lbl, Z]),
            Buffer.concat([lbl, Z]),
            Buffer.concat([Z, B('emoji'), Z, B('emoji'), Z]),
            Buffer.concat([ZONE]),
        ];
        for (const full of fulls) {
            for (let n = 0; n <= full.length; n++) {
                const q = full.subarray(0, n);
                assertMatchesModel(q, await ask(q), 'trunc');
            }
        }
    });

    it('hand-picked adversarial shapes: empty labels, embedded NULs, 0xff runs, sub-zones', async () => {
        const cases: [string, Buffer][] = [
            ['empty query', Buffer.alloc(0)],
            ['bare \\0', Z],
            ['\\0\\0 (empty label)', L('\0\0')],
            ['\\0\\0\\0', L('\0\0\0')],
            ['\\0\\0\\0\\0', L('\0\0\0\0')],
            ['unterminated 1B', L('a')],
            ['unterminated \\0a', L('\0a')],
            ['bare a\\0', L('a\0')],
            ['a\\0\\0 trailing', L('a\0\0')],
            ['\\0a\\0\\0 trailing', L('\0a\0\0')],
            ['sub-subdomain A', L('\0a\0b\0')],
            ['sub-subdomain C', L('a\0b\0')],
            ['3 labels', L('\0a\0b\0c\0')],
            ['\\0emoji (no term)', L('\0emoji')],
            ['\\0emoji\\0 alone', ZONE],
            ['\\0emoji\\0\\0', L('\0emoji\0\0')],
            ['\\0emoji\\0a\\0', L('\0emoji\0a\0')],
            ['\\0emoji\\0emoji\\0', L('\0emoji\0emoji\0')],
            ['doubled zone + name', L('\0emoji\0emoji\0x\0')],
            ['\\0emojiX\\0', L('\0emojiX\0')],
            ['\\0emoj\\0', L('\0emoj\0')],
            ['\\0EMOJI\\0', L('\0EMOJI\0')],
            ['emoji\\0 (bare)', L('emoji\0')],
            ['emoji\\0x\\0 (bare sub)', L('emoji\0x\0')],
            ['\\0emoji\\0 + unterminated', L('\0emoji\0\xff\xff')],
            ['0xff run terminated', Buffer.concat([Z, Buffer.alloc(20, 0xff), Z])],
            ['0xff run unterminated', Buffer.alloc(40, 0xff)],
            ['0xff run bare', Buffer.concat([Buffer.alloc(20, 0xff), Z])],
            ['label with 0x80 high bytes', Buffer.concat([Z, Buffer.alloc(9, 0x80), Z])],
            ['zone prefix then \\0-only', L('\0emoji\0\0\0')],
            ['zone-ish 6 bytes', L('\0emoj\0')],
            ['zone prefix in the MIDDLE', L('\0a\0emoji\0')],
            ['zone label as a bare 2nd', L('x\0emoji\0')],
            // R23-EMJ: the same table for the second zone label, plus the two
            // labels crossed, since `.emj` and `.emoji` are one namespace.
            ['\\0emj (no term)', L('\0emj')],
            ['\\0emj\\0 alone', ZONE_ALT],
            ['\\0emj\\0\\0', L('\0emj\0\0')],
            ['\\0emj\\0a\\0', L('\0emj\0a\0')],
            ['\\0emj\\0emj\\0', L('\0emj\0emj\0')],
            ['\\0emj\\0emoji\\0', L('\0emj\0emoji\0')],
            ['\\0emoji\\0emj\\0', L('\0emoji\0emj\0')],
            ['emj\\0 (bare)', L('emj\0')],
            ['emj\\0x\\0 (bare sub)', L('emj\0x\0')],
            ['\\0emjX\\0', L('\0emjX\0')],
            ['\\0em\\0', L('\0em\0')],
            ['\\0EMJ\\0', L('\0EMJ\0')],
            ['\\0emj\\0 + unterminated', L('\0emj\0\xff\xff')],
            ['emj prefix in the MIDDLE', L('\0a\0emj\0')],
            ['\\0emjo\\0 (near miss both ways)', L('\0emjo\0')],
        ];
        for (const [why, q] of cases) assertMatchesModel(q, await ask(q), why);
    });

    it('4000 structured-random queries: model agreement, no exit 8/9, no over-claim', async () => {
        // Alphabet biased HARD toward the bytes that can confuse the parser.
        const alpha = [0, 0, 0, 0x65, 0x6d, 0x6f, 0x6a, 0x69, 0xff, 0x80, 0x41, 0x7f];
        let seed = 0xC0FFEE;
        const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) >>> 0; return seed % n; };
        const outcomes = new Set<string>();
        for (let i = 0; i < 4000; i++) {
            const len = i % 7 === 0 ? rnd(128) : rnd(24);
            const q = Buffer.alloc(len);
            for (let j = 0; j < len; j++) {
                q[j] = rnd(4) === 0 ? rnd(256) : alpha[rnd(alpha.length)];
            }
            if (i % 3 === 0 && len >= 7) ZONE.copy(q, 0);          // force the zone branch
            if (i % 5 === 0 && len >= 2) q[len - 1] = 0;           // force a terminator
            const got = await ask(q, i % 4 === 0 ? 0n : CATEGORY_WALLET);
            outcomes.add(got.threw === undefined ? 'exit0' : 'throw' + got.threw);
            assertMatchesModel(q, got, 'fuzz#' + i);
        }
        expect([...outcomes]).toEqual(['exit0']);
    }, 300000);
});

// ===========================================================================
// 2. RAGGED / REF-BEARING SLICES
// ===========================================================================
describe('R12-B · malformed slices throw 70, refs are ignored', () => {
    it('every non-byte-aligned width throws 70 (never mis-parses, never underflows)', async () => {
        for (const extra of [1, 2, 3, 4, 5, 6, 7]) {
            for (const base of [Buffer.alloc(0), Z, L('\0a'), ZONE, L('\0emoji\0x')]) {
                const c = beginCell().storeBuffer(base).storeUint(1, extra).endCell();
                const r = await askCell(c);
                expect(r.threw, `${base.toString('hex')}+${extra}b`).toBe(70);
            }
        }
    });

    it('a 1023-bit (max) ragged slice throws 70 rather than overflowing anything', async () => {
        const c = beginCell().storeBuffer(Buffer.alloc(127, 0x41)).storeUint(1, 7).endCell();
        expect((await askCell(c)).threw).toBe(70);
    });

    // R23-2 INVERTED THIS TEST. It read "dangling refs on the subdomain are
    // IGNORED, not parsed" and pinned the same answer as the ref-free query. The
    // ref bytes are still never parsed — that half is unchanged, and the ref-free
    // control below proves it — but a ref-bearing query is now NOT FOUND rather
    // than answered from the root cell alone, because "I did not read this name in
    // full" and "here is the delegation for it" cannot both be true. See the note
    // on `model()`.
    it('dangling refs on the subdomain make the query NOT FOUND, in all three shapes', async () => {
        const lbl = B('🚀🌙');
        for (const q of [Buffer.concat([Z, lbl, Z]), Buffer.concat([ZONE, lbl, Z]),
                         Buffer.concat([ZONE_ALT, lbl, Z]), Buffer.concat([lbl, Z])]) {
            const c = beginCell().storeBuffer(q)
                .storeRef(beginCell().storeUint(0xdeadbeef, 32).endCell())
                .storeRef(beginCell().storeBuffer(Buffer.alloc(100, 0xff)).endCell())
                .endCell();
            const got = await askCell(c);
            assertMatchesModel(q, got, 'refs', 2);
            expect(got.bits, 'a ref-bearing query resolves to nothing').toBe(0);
            // CONTROL: identical bytes, no refs -> the ordinary delegation. So the
            // refusal is caused by the ref and by nothing else, and the ref's bytes
            // never entered the answer in either direction.
            assertMatchesModel(q, await ask(q), 'refs-control');
            expect((await ask(q)).addr, 'the same bytes without refs still route').toBe(itemFor(lbl));
        }
    });

    // R23-2: a ref hanging off the query must not be reachable through a SUB-CELL
    // continuation either — the exact shape the fix names, `evil.🚀.emoji` split so
    // the root cell ends at 🚀's terminator and the deeper label lives in the ref.
    it('a name CONTINUED IN A REF never resolves to its parent', async () => {
        const lbl = B('🚀🌙');
        const parent = Buffer.concat([Z, lbl, Z]);          // "\0🚀🌙\0" — resolves alone
        const split = beginCell().storeBuffer(parent)
            .storeRef(beginCell().storeBuffer(Buffer.concat([B('evil'), Z])).endCell())
            .endCell();
        const got = await askCell(split);
        expect(got.threw, 'a clean NOT FOUND, not a throw').toBeUndefined();
        expect(got.bits, 'evil.🚀🌙.emoji must not answer as 🚀🌙.emoji').toBe(0);
        expect(got.addr).toBeNull();
        expect((await ask(parent)).addr, 'the parent alone still resolves').toBe(itemFor(lbl));
    });

    it('800 RANDOM-BIT-WIDTH queries: ragged -> 70, aligned -> the model, nothing else', async () => {
        let seed = 0x5eed1234;
        const rnd = (n: number) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n; };
        const outcomes = new Set<string>();
        for (let i = 0; i < 800; i++) {
            const bits = rnd(1024);
            const b = beginCell();
            const whole = Math.floor(bits / 8);
            const buf = Buffer.alloc(whole);
            for (let j = 0; j < whole; j++) buf[j] = rnd(3) === 0 ? 0 : rnd(256);
            if (i % 4 === 0 && whole >= 7) ZONE.copy(buf, 0);
            b.storeBuffer(buf);
            if (bits % 8) b.storeUint(rnd(1 << (bits % 8)), bits % 8);
            // R23-2: the ref now CHANGES the answer, so the model has to be told
            // about it. It was previously fed the byte buffer alone, which made
            // every ref-bearing draw agree with the model only by accident (a
            // random buffer almost never forms a resolvable shape) — i.e. this arm
            // asserted nothing about refs at all. It does now.
            const refs = rnd(3) === 0 ? 1 : 0;
            if (refs) b.storeRef(beginCell().storeUint(0xbadc0de, 32).endCell());
            const got = await askCell(b.endCell(), rnd(2) ? CATEGORY_WALLET : 0n);
            if (bits % 8 !== 0) {
                outcomes.add('throw' + got.threw);
                expect(got.threw, `ragged ${bits} bits`).toBe(70);
            } else {
                outcomes.add(got.threw === undefined ? 'exit0' : 'throw' + got.threw);
                assertMatchesModel(buf, got, `rag-fuzz#${i}(${bits}b)`, refs);
            }
        }
        expect([...outcomes].sort()).toEqual(['exit0', 'throw70']);
    }, 300000);

    it('exotic stack arguments do not produce exotic behaviour', async () => {
        const q = Buffer.concat([Z, B('ab'), Z]);
        // The full representable range of a TVM integer (257-bit signed). Larger
        // values are unrepresentable on the stack, so no client can send them.
        for (const cat of [-1n, 0n, (1n << 255n), (1n << 256n) - 1n, -(1n << 256n)]) {
            const r = await ask(q, cat);
            expect(r.threw, `category=${cat}`).toBeUndefined();
            expect(r.bits).toBe(q.length * 8 - 8);
            expect(r.addr).toBe(itemFor(B('ab')));
        }
    });

    it('a slice with ZERO data bits but four refs is a clean miss', async () => {
        const c = beginCell()
            .storeRef(beginCell().endCell()).storeRef(beginCell().endCell())
            .storeRef(beginCell().endCell()).storeRef(beginCell().endCell()).endCell();
        const r = await askCell(c);
        expect(r.threw).toBeUndefined();
        expect(r.bits).toBe(0);
    });
});

// ===========================================================================
// 3. LABEL BUILDER OVERFLOW — the exit-8 class
// ===========================================================================
describe('R12-C · the label builder cannot overflow (1023-bit cap)', () => {
    it('structural bound: a slice caps at 1016 aligned bits = 127 bytes < 1023', () => {
        // The builder takes ONE byte per loop iteration and the loop is fed from
        // the query slice, so the builder can never exceed the query's own byte
        // count. 127 * 8 = 1016 <= 1023, with the leading separator and the zone
        // prefix only ever REDUCING the count.
        expect(127 * 8).toBeLessThanOrEqual(1023);
    });

    it('125/126/127-byte unterminated runs (worst case for the builder) answer cleanly', async () => {
        for (const n of [124, 125, 126, 127]) {
            const q = Buffer.alloc(n, 0x41);
            const r = await ask(q);
            expect(r.threw, `${n}B unterminated must not abort`).toBeUndefined();
            expect(r.bits).toBe(0);                       // unterminated -> not found
        }
    });

    it('the longest expressible LABEL in each shape routes, and the next one down does too', async () => {
        for (const [why, mk, max] of [
            ['A', (n: number) => Buffer.concat([Z, Buffer.alloc(n, 0x42), Z]), 125],
            ['C', (n: number) => Buffer.concat([Buffer.alloc(n, 0x42), Z]), 126],
            ['B', (n: number) => Buffer.concat([ZONE, Buffer.alloc(n, 0x42), Z]), 119],
        ] as [string, (n: number) => Buffer, number][]) {
            for (const n of [max - 1, max]) {
                const q = mk(n);
                expect(q.length).toBeLessThanOrEqual(127);
                const got = await ask(q);
                assertMatchesModel(q, got, `${why}@${n}`);
                expect(got.addr, `${why}@${n} must route`).toBe(itemFor(Buffer.alloc(n, 0x42)));
            }
        }
    });

    it('127 bytes of 0xff with the zone prefix forced still answers, never exit 8', async () => {
        const q = Buffer.alloc(127, 0xff); ZONE.copy(q, 0);
        const r = await ask(q);
        expect(r.threw).toBeUndefined();
        assertMatchesModel(q, r, 'maxzone');
    });
});

// ===========================================================================
// 4. ADDRESS DERIVATION — the silent-misroute class
// ===========================================================================
describe('R12-D · the address is exactly get_nft_address_by_index(sha256(label))', () => {
    // 'emoji' is deliberately excluded from shape A here: "\0emoji\0" is the zone
    // shortcut, not a name. It is covered on its own in R12-E.
    const labels = ['a', 'ab', '❤️', '❤️❤️❤️', '🚀🌙', '😆😆', '1️⃣2️⃣3️⃣', 'emojix', 'x'.repeat(111)];

    it('router address == wrapper itemAddress == get_nft_address_by_index, for every label', async () => {
        for (const name of labels) {
            const lbl = B(name);
            const idx = sha256(lbl);
            const byIndex = await s.bc.runGetMethod(s.collection, 'get_nft_address_by_index',
                [{ type: 'int', value: idx } as any]);
            const want = byIndex.stackReader.readAddress().toString();
            expect(want, `wrapper drift for ${name}`).toBe(itemFor(lbl));
            for (const q of [Buffer.concat([Z, lbl, Z]), Buffer.concat([lbl, Z]), Buffer.concat([ZONE, lbl, Z])]) {
                if (q.length > 127) continue;
                const got = await ask(q);
                expect(got.tag, name).toBe(TAG_NEXT_RESOLVER);
                expect(got.addr, `${name} routed to the wrong item`).toBe(want);
            }
        }
    });

    // R23-EMJ RENAMED AND INVERTED THIS TEST. It was "the label 'emoji' itself:
    // SHAPE-DEPENDENT, and unreachable as a name", and it PINNED the divergence:
    // shape A answered as the zone, while the bare item-parent shape and the
    // doubled root-walk shape both delegated to item(sha256("emoji")).
    //
    // That shape-dependence was the finding, not the specification. The prefix
    // branch only fires on the separator-led form, so an item-style parent (a .ton
    // DOMAIN item delegating to us) handed "emoji\0" bare and it fell through to
    // the name path — the same zone label resolving as the ZONE under one parent
    // and as a NAME under another, on the one router whose whole design rests on
    // those two parents being equivalent. The collection's admin Mint takes an
    // opaque 256-bit index, so such an item can actually exist to be pointed at.
    // Both spellings now answer as the zone in every shape. The unregistrability
    // check below is unchanged and still the reason nothing is lost.
    it('the zone labels are never names, in any shape (R23-EMJ)', async () => {
        for (const lbl of ZONE_LABELS) {
            const shapes = [
                Buffer.concat([Z, lbl, Z]),      // A  zone-style parent
                Buffer.concat([lbl, Z]),         // C  item-style parent (was a NAME)
                Buffer.concat([ZONE, lbl, Z]),   // B  root walk through .emoji (was a NAME)
                Buffer.concat([ZONE_ALT, lbl, Z]),
            ];
            for (const q of shapes) {
                const got = await ask(q);
                expect(got.bits, `${lbl}: the zone answers for the whole query`).toBe(q.length * 8);
                expect(got.tag, `${lbl}: no record`).toBe(0);
                expect(got.addr, `${lbl} must never route to an item`).toBeNull();
                expect(got.addr).not.toBe(itemFor(lbl));
                assertMatchesModel(q, got, `zone-label ${lbl}`);
            }
            // Harmless because no issuance path can ever mint it: every path routes
            // through assertCanonicalName, which is emoji-only.
            const bad = await s.bc.runGetMethod(s.registrar, 'checkName', [
                { type: 'cell', cell: beginCell().storeBuffer(lbl).endCell() } as any,
                { type: 'int', value: 5n } as any])
                .then(r => r.exitCode).catch((e: any) => e.exitCode ?? -1);
            expect(bad, `"${lbl}" must be unregistrable`).not.toBe(0);
        }
    });

    it('NO separator byte leaks into the hash — every off-by-one variant is a DIFFERENT address', async () => {
        for (const name of ['a', '❤️❤️❤️', 'emojix']) {
            const lbl = B(name);
            const right = itemFor(lbl);
            const wrongs = {
                'leading \\0 included': itemFor(Buffer.concat([Z, lbl])),
                'trailing \\0 included': itemFor(Buffer.concat([lbl, Z])),
                'both \\0 included': itemFor(Buffer.concat([Z, lbl, Z])),
                'zone prefix included': itemFor(Buffer.concat([ZONE, lbl])),
                'first byte dropped': itemFor(lbl.subarray(1)),
                'last byte dropped': itemFor(lbl.subarray(0, lbl.length - 1)),
            };
            for (const [why, w] of Object.entries(wrongs)) {
                expect(w, `${name}: model self-check`).not.toBe(right);
            }
            for (const q of [Buffer.concat([Z, lbl, Z]), Buffer.concat([lbl, Z]), Buffer.concat([ZONE, lbl, Z])]) {
                const got = await ask(q);
                expect(got.addr, `${name}: hash purity`).toBe(right);
                for (const [why, w] of Object.entries(wrongs)) {
                    expect(got.addr, `${name}: ${why}`).not.toBe(w);
                }
            }
        }
    });

    it('against a REALLY MINTED item: the routed address is the live NFT, and the walk ends at its owner', async () => {
        const name = '❤️❤️❤️';
        const nameHash = await register(alice, name, 3);
        const live = s.itemAddr(nameHash);
        // the item is genuinely deployed and owned
        const od = await s.bc.runGetMethod(live, 'get_nft_data', []);
        expect(od.exitCode).toBe(0);
        await alice.send({ to: live, value: GRAM('0.1'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });

        const lbl = B(name);
        for (const q of [Buffer.concat([Z, lbl, Z]), Buffer.concat([ZONE, lbl, Z]), Buffer.concat([lbl, Z])]) {
            const hop0 = await ask(q);
            expect(hop0.addr, q.toString('hex')).toBe(live.toString());
            expect(hop0.bits).toBe(q.length * 8 - 8);            // leaves exactly "\0"
            const rest = q.subarray(hop0.bits / 8);
            expect(rest).toEqual(Z);
            const hop1 = await ask(rest, CATEGORY_WALLET, Address.parse(hop0.addr!));
            expect(hop1.bits, 'the item resolves the trailing separator').toBe(8);
            expect(hop1.tag).toBe(TAG_SMC_ADDRESS);
            expect(hop1.addr).toBe(alice.address.toString());
        }
    });

    it('an UNREGISTERED label still routes (a router, not an oracle) but the walk dies at the item', async () => {
        const lbl = B('🐙🐙🐙');
        const q = Buffer.concat([Z, lbl, Z]);
        const got = await ask(q);
        expect(got.addr).toBe(itemFor(lbl));
        const hop1 = await ask(Z, CATEGORY_WALLET, Address.parse(got.addr!));
        // uninitialised account: either a clean 0 or a get-method failure, never a wrong wallet
        expect(hop1.addr).toBeNull();
    });
});

// ===========================================================================
// 5. ZONE-SHORTCUT INTERACTIONS
// ===========================================================================
describe('R12-E · the "\\0emoji\\0" compare cannot mis-split, mis-route or loop', () => {
    it('near-miss zone labels are treated as ordinary names, byte for byte', async () => {
        for (const n of ['emoj', 'emojis', 'EMOJI', 'Emoji', 'emoji ', 'xemoji', 'emojI', 'emoji\x01']) {
            const lbl = L(n);
            // standing alone it is a NAME: the whole label is consumed and hashed
            const got = await ask(Buffer.concat([Z, lbl, Z]));
            expect(got.bits, `${JSON.stringify(n)}`).toBe((1 + lbl.length) * 8);
            expect(got.addr, `${JSON.stringify(n)} routes as a NAME`).toBe(itemFor(lbl));
            // and it is NOT eaten as a zone label: with a name behind it the query
            // is a sub-zone, which is refused rather than mis-split. (A near-miss
            // eaten as the zone would consume 48 bits and route to the tail label.)
            const deep = await ask(Buffer.concat([Z, lbl, Z, B('x'), Z]));
            expect(deep.bits, `${JSON.stringify(n)} must not be eaten as the zone`).toBe(0);
            expect(deep.addr).toBeNull();
        }
    });

    it('"\\0emoji\\0" alone is the zone itself: all bits, no record, one hop, no loop', async () => {
        const got = await ask(ZONE);
        expect(got.bits).toBe(56);
        expect(got.tag).toBe(0);
        expect(got.addr).toBeNull();
    });

    it('the zone shortcut NEVER over-claims: bits == totalBits only when the query IS the zone', async () => {
        // Enumerate every query that enters the shortcut branch with a short tail.
        for (let tail = 0; tail <= 3; tail++) {
            for (const fill of [0x00, 0x41, 0xff]) {
                const q = Buffer.concat([ZONE, Buffer.alloc(tail, fill)]);
                const got = await ask(q);
                assertMatchesModel(q, got, `zone+${tail}x${fill}`);
                if (got.bits === q.length * 8) expect(q.length).toBe(7);
            }
        }
    });

    // R23-EMJ INVERTED THIS TEST. It pinned "a doubled zone label resolves the
    // NAME 'emoji'" — the router ate the leading "\0emoji" as the zone and then
    // read the second "emoji" as an ordinary label, delegating to
    // item(sha256("emoji")). That is the shape-dependence R23-EMJ removed: a zone
    // label is the zone whichever shape delivers it, so the doubled form now
    // answers as the zone (all bits, no record). The anti-recursion property this
    // test exists for is UNCHANGED and asserted more directly below — there is now
    // no address at all to loop through.
    it('a doubled zone label resolves the ZONE, not a name, and cannot recurse', async () => {
        for (const q of [L('\0emoji\0emoji\0'), L('\0emj\0emj\0'),
                         L('\0emoji\0emj\0'), L('\0emj\0emoji\0')]) {
            const got = await ask(q);
            expect(got.bits, q.toString('hex')).toBe(q.length * 8);
            expect(got.tag).toBe(0);
            expect(got.addr, 'no delegation, so nothing to recurse into').toBeNull();
            // and in particular it is not the collection itself — no self-loop
            expect(got.addr).not.toBe(s.collection.toString());
            expect(got.addr).not.toBe(itemFor(B('emoji')));
            assertMatchesModel(q, got, 'doubled zone');
        }
    });

    it('no query of any shape can make the collection point at ITSELF (walk-loop safety)', async () => {
        const self = s.collection.toString();
        const probes = [
            L('\0emoji\0'), L('\0emoji\0emoji\0'), L('emoji\0'), L('\0a\0'), L('a\0'),
            Buffer.concat([ZONE, ZONE]), Buffer.concat([Z, Buffer.alloc(100, 0xff), Z]),
        ];
        for (const q of probes) {
            const got = await ask(q);
            expect(got.addr === null || got.addr !== self, q.toString('hex')).toBe(true);
        }
    });

    it('the answer is independent of `category` — the router reads no records', async () => {
        const q = Buffer.concat([Z, B('❤️❤️❤️'), Z]);
        const seen = new Set<string>();
        for (const c of [0n, 1n, CATEGORY_WALLET, (1n << 255n), (1n << 256n) - 1n]) {
            const r = await ask(q, c);
            seen.add(`${r.bits}:${r.tag}:${r.addr}`);
        }
        expect(seen.size).toBe(1);
    });
});

// ===========================================================================
// 6. REGRESSION AGAINST THE BYTES MAINNET ACTUALLY SENDS
// ===========================================================================
describe('R12-F · production parents hand us exactly what the router expects', () => {
    beforeAll(async () => {
        for (const a of MAINNET_DNS_ACCOUNTS) {
            const { code, data } = cells(a);
            await s.bc.setShardAccount(a.address, createShardAccount({
                address: a.address, code, data, balance: GRAM('100'), workchain: a.address.workChain,
            }));
        }
    });

    it('the .ton COLLECTION leaves "\\0<label>\\0" — shape A, verbatim from mainnet bytecode', async () => {
        const q = L('\0foundation\0');
        const r = await s.bc.runGetMethod(MAINNET_TON_COLLECTION.address, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(q).endCell() } as any,
            { type: 'int', value: CATEGORY_WALLET } as any]);
        const bits = Number((r.stack[0] as any).value);
        expect(bits).toBe(11 * 8);                       // "\0foundation", separator left
        expect(q.subarray(bits / 8)).toEqual(Z);
        // the same accounting our router performs for the same shape
        const ours = await ask(L('\0foundation\0'));
        expect(ours.bits).toBe(bits);
    });

    it('a .ton domain ITEM hands the remainder BARE — shape C, verbatim from mainnet bytecode', async () => {
        const q = L('\0sub\0');
        const r = await s.bc.runGetMethod(MAINNET_FOUNDATION_ITEM.address, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(q).endCell() } as any,
            { type: 'int', value: CATEGORY_WALLET } as any]);
        expect(Number((r.stack[0] as any).value)).toBe(8);
        expect(q.subarray(1).toString('latin1')).toBe('sub\0');   // no leading separator
    });

    it('DIVERGENCE, MEASURED: mainnet answers a zone-self query by DELEGATING; we answer it ourselves', async () => {
        // The R12 comment at the shortcut says it answers "exactly as mainnet's
        // root answers \0ton\0". It does not, and the difference is measurable
        // here. Harmless (both walks end at "resolved, no records") but the claim
        // is false, and this file is the place that says so.
        const root = await askCell(beginCell().storeBuffer(L('\0ton\0')).endCell(),
            CATEGORY_WALLET, MAINNET_ROOT.address);
        expect(root.bits).toBe(32);                          // ate "\0ton", left "\0"
        expect(root.tag).toBe(TAG_NEXT_RESOLVER);            // ...and DELEGATED
        expect(root.addr).toBe(MAINNET_TON_COLLECTION.address.toString());

        const tonColl = await askCell(beginCell().storeBuffer(L('\0ton\0')).endCell(),
            CATEGORY_WALLET, MAINNET_TON_COLLECTION.address);
        expect(tonColl.bits).toBe(32);                       // the .ton COLLECTION
        expect(tonColl.tag).toBe(TAG_NEXT_RESOLVER);         // treats "ton" as a NAME

        const ours = await ask(ZONE);
        expect(ours.bits).toBe(56);                          // we consume everything
        expect(ours.tag).toBe(0);                            // and answer terminally
    });

    it('UNREGISTERED names now end at an UNINIT account — exactly what mainnet .ton does', async () => {
        const q = L('\0zzqqxxnotaregistereddomain\0');
        const theirs = await askCell(beginCell().storeBuffer(q).endCell(),
            CATEGORY_WALLET, MAINNET_TON_COLLECTION.address);
        expect(theirs.bits).toBe(q.length * 8 - 8);
        expect(theirs.tag).toBe(TAG_NEXT_RESOLVER);
        expect((await s.bc.getContract(Address.parse(theirs.addr!))).accountState?.type ?? 'uninit')
            .toBe('uninit');

        const lbl = B('🐙🐙🐙');
        const mine = await ask(Buffer.concat([Z, lbl, Z]));
        expect(mine.addr).toBe(itemFor(lbl));
        expect((await s.bc.getContract(Address.parse(mine.addr!))).accountState?.type ?? 'uninit')
            .toBe('uninit');
        // The OLD stub pointed every miss at the shared resolver, which was always
        // deployed and answered a clean 0. That is the client-visible change.
        const old = await ask(Buffer.concat([lbl, Z]), CATEGORY_WALLET, s.resolver);
        expect(old.bits).toBe(0);
        expect(old.threw).toBeUndefined();
    });

    it('MULTI-LABEL: mainnet .ton delegates a sub-subdomain to the item; we refuse it at the zone', async () => {
        const theirs = await askCell(beginCell().storeBuffer(L('\0foundation\0sub\0')).endCell(),
            CATEGORY_WALLET, MAINNET_TON_COLLECTION.address);
        expect(theirs.bits).toBe(11 * 8);                    // ate ONE label, handed on "\0sub\0"
        expect(theirs.addr).toBe(MAINNET_FOUNDATION_ITEM.address.toString());
        const mine = await ask(L('\0abc\0sub\0'));
        expect(mine.bits).toBe(0);                           // refused here, one hop earlier
        // consistent end-state: our item refuses anything past its self byte anyway
    });

    it('hostile input parity: .ton THROWS where the R12 router answers cleanly', async () => {
        for (const [q, theirExit] of [[L('\0\0'), 201], [L('\0abc'), 9], [Buffer.alloc(127, 0x41), 9]] as [Buffer, number][]) {
            const theirs = await askCell(beginCell().storeBuffer(q).endCell(),
                CATEGORY_WALLET, MAINNET_TON_COLLECTION.address);
            expect(theirs.threw, `mainnet .ton on ${q.toString('hex').slice(0, 16)}`).toBe(theirExit);
            const mine = await ask(q);
            expect(mine.threw, 'ours must not throw').toBeUndefined();
            expect(mine.bits).toBe(0);
        }
    });

    it('REPRODUCTION: the SHIPPED wiring instruction (parent -> RESOLVER) now breaks every name silently',
       async () => {
        // integration/PR_KIT.md ("The one thing to get right in every conversation")
        // and integration/emojiZone.ts still tell the operator:
        //     `.ton` parent `dns_next_resolver` -> **resolver**, NOT collection
        //     "Pointing a `.ton` parent at the collection breaks every name
        //      silently. Pinned by tests/R9ZoneWalk.spec.ts."
        // R12 inverted both halves of that: R12b made the collection serve the
        // bare form, and records moved OUT of the shared resolver INTO the item.
        // Following the instruction as written is now the thing that breaks.
        const name = '🚀🌙';
        const nameHash = await register(alice, name, 2);
        await alice.send({ to: s.itemAddr(nameHash), value: GRAM('0.1'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });

        const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
        const CAT_NEXT_RESOLVER = BigInt('0x' + createHash('sha256').update('dns_next_resolver').digest('hex'));
        const delegate = async (to: Address) => {
            const r = await s.bc.sendMessage(internal({
                from: Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9'),
                to: MAINNET_FOUNDATION_ITEM.address, value: GRAM('0.05'),
                body: beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
                    .storeUint(CAT_NEXT_RESOLVER, 256)
                    .storeRef(beginCell().storeUint(TAG_NEXT_RESOLVER, 16).storeAddress(to).endCell())
                    .endCell(),
            }));
            const tx = r.transactions.find((t: any) =>
                t.inMessage?.info?.dest?.toString() === MAINNET_FOUNDATION_ITEM.address.toString());
            expect((tx!.description as any).computePhase.exitCode).toBe(0);
        };
        const call = async (address: string, _m: string, args: { subdomain: Buffer; category: bigint }) => {
            const r = await s.bc.runGetMethod(Address.parse(address), 'dnsresolve', [
                { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() } as any,
                { type: 'int', value: args.category } as any]);
            if (r.exitCode !== 0) throw new Error(`exit_code ${r.exitCode}`);
            const e: any = r.stack[1];
            return { bits: Number((r.stack[0] as any).value), data: (e?.type === 'cell' ? e.cell : null) as Cell | null };
        };

        // AS DOCUMENTED: parent -> the shared resolver.
        await delegate(s.resolver);
        const doc = await resolve(call, MAINNET_ROOT.address.toString(), `${name}.foundation.ton`);
        expect(doc.ok, 'the shipped wiring must be shown to FAIL').toBe(false);
        expect(doc.address).toBeNull();
        // ...and it fails in the worst way: the resolver still knows the owner
        // (the registrar syncs it) so it answers "resolved, no records" rather
        // than "not found". Nothing bounces, nothing logs, the name is dead.
        expect(doc.hops[3].resolvedBits, 'resolved-with-no-record, i.e. silent').toBeGreaterThan(0);
        expect(doc.hops[3].record).not.toBe('dns_smc_address');

        // AS R12b INTENDS: parent -> the collection. Same name, same record.
        await delegate(s.collection);
        const fixed = await resolve(call, MAINNET_ROOT.address.toString(), `${name}.foundation.ton`);
        expect(fixed.ok, `${fixed.reason}`).toBe(true);
        expect(fixed.address!.toString()).toBe(alice.address.toString());
    });

    it('END TO END: mainnet root -> .ton collection -> .ton item -> OUR COLLECTION -> the item -> the wallet',
       async () => {
        const name = '❤️❤️❤️';
        const nameHash = regNameHash(name);
        // the name is registered in beforeAll of R12-D; register only if absent
        const known = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: nameHash } as any]);
        if (known.exitCode !== 0) await register(alice, name, 3);
        await alice.send({ to: s.itemAddr(nameHash), value: GRAM('0.1'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(alice.address) }) });

        // The whole integration: ONE message from the .ton domain owner, pointing
        // `foundation.ton` (standing in for `emojiverse.ton`) at THE COLLECTION —
        // the address every zone-table integrator also wants. R12b is what makes
        // this shape servable at all.
        const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
        const CAT_NEXT_RESOLVER = BigInt('0x' + createHash('sha256').update('dns_next_resolver').digest('hex'));
        const body = beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
            .storeUint(CAT_NEXT_RESOLVER, 256)
            .storeRef(beginCell().storeUint(TAG_NEXT_RESOLVER, 16).storeAddress(s.collection).endCell())
            .endCell();
        const sent = await s.bc.sendMessage(internal({
            from: Address.parse('EQCdqXGvONLwOr3zCNX5FjapflorB6ZsOdcdfLrjsDLt3Fy9'),
            to: MAINNET_FOUNDATION_ITEM.address, value: GRAM('0.05'), body,
        }));
        const tx = sent.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === MAINNET_FOUNDATION_ITEM.address.toString());
        expect((tx!.description as any).computePhase.exitCode).toBe(0);

        const call = async (address: string, _m: string, args: { subdomain: Buffer; category: bigint }) => {
            const r = await s.bc.runGetMethod(Address.parse(address), 'dnsresolve', [
                { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() } as any,
                { type: 'int', value: args.category } as any]);
            if (r.exitCode !== 0) throw new Error(`exit_code ${r.exitCode}`);
            const e: any = r.stack[1];
            return { bits: Number((r.stack[0] as any).value), data: (e?.type === 'cell' ? e.cell : null) as Cell | null };
        };

        const res = await resolve(call, MAINNET_ROOT.address.toString(), `${name}.foundation.ton`);
        expect(res.ok, `${res.reason}\n${JSON.stringify(res.hops, null, 2)}`).toBe(true);
        expect(res.address!.toString()).toBe(alice.address.toString());
        expect(res.hops.map(h => h.resolver)).toEqual([
            MAINNET_ROOT.address.toString(),
            MAINNET_TON_COLLECTION.address.toString(),
            MAINNET_FOUNDATION_ITEM.address.toString(),
            s.collection.toString(),
            s.itemAddr(nameHash).toString(),
        ]);
        // the bytes the .ton item actually handed us: BARE, no leading separator
        expect(Buffer.from(res.hops[3].query, 'hex').toString('utf8')).toBe(`${name}\0`);
        // ...and what we handed the item: exactly the trailing separator
        expect(Buffer.from(res.hops[4].query, 'hex')).toEqual(Z);
    });
});

// ===========================================================================
// 7. GAS
// ===========================================================================
describe('R12-G · the router is cheap enough for a get-method at any label length', () => {
    it('measures the router vs the mainnet .ton collection doing the same job', async () => {
        for (const a of MAINNET_DNS_ACCOUNTS) {
            const { code, data } = cells(a);
            await s.bc.setShardAccount(a.address, createShardAccount({
                address: a.address, code, data, balance: GRAM('100'), workchain: a.address.workChain,
            }));
        }
        const rows: string[] = [];
        const gasOf = async (q: Buffer) => (await ask(q)).gas ?? 0;
        const zoneOnly = await gasOf(ZONE);                 // shortcut, no hash, no address
        const bare = await gasOf(Z);                        // earliest return
        rows.push(`bare "\\0"            gas=${bare}`);
        rows.push(`"\\0emoji\\0" shortcut gas=${zoneOnly}`);
        let worst = 0;
        for (const n of [1, 4, 11, 12, 111, 119, 125]) {   // 11 == "foundation" + its \0, for parity
            const A = await gasOf(Buffer.concat([Z, Buffer.alloc(n, 0x42), Z]));
            worst = Math.max(worst, A);
            rows.push(`A label ${String(n).padStart(3)}B      gas=${A}`);
        }
        for (const n of [1, 12, 119]) {
            const Bg = await gasOf(Buffer.concat([ZONE, Buffer.alloc(n, 0x42), Z]));
            worst = Math.max(worst, Bg);
            rows.push(`B label ${String(n).padStart(3)}B      gas=${Bg}`);
        }
        const mainnet = await s.bc.runGetMethod(MAINNET_TON_COLLECTION.address, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(L('\0foundation\0')).endCell() } as any,
            { type: 'int', value: CATEGORY_WALLET } as any]);
        rows.push(`mainnet .ton collection "\\0foundation\\0" gas=${Number((mainnet as any).gasUsed ?? 0)}`);
        console.log('\n[R12 GAS]\n  ' + rows.join('\n  ') + '\n');
        // A liteserver caps get-methods well above this; the point is the loop is
        // linear and small, not that it is free.
        expect(worst).toBeLessThan(200000);
    });
});
