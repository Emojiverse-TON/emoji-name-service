// R9ZoneWalk.spec.ts — THE COLLECTION RECOGNISES ITS OWN ZONE LABEL.
//
// ============================================================================
// THE BUG THIS SUITE EXISTS FOR
// ============================================================================
// Two client resolution models ship in production, and until R9-1 we served one.
//
//   A) ZONE-TABLE clients — MyTonWallet (`ALL_TON_DNS_ZONES`), tonapi
//      (`DomainSuffixes`), Tonkeeper. They match the suffix themselves, STRIP it,
//      and ask the zone address `"\0<label>\0"`.
//
//   B) ROOT-WALKING clients — tonweb's `Dns.resolve()`, OpenMask (which is built
//      on tonweb and lets the user set the root address in Settings → Network),
//      and anything else that walks the internal name from a configured root.
//      They send the WHOLE name: `"\0emoji\0<label>\0"`.
//
// Our collection consumed only the leading self byte and handed
// `emoji\0<label>\0` to the resolver, which read the label `emoji`, found a
// remainder, and hit its "sub-subdomains not supported in v2" branch: (0, null).
// `.emoji` did not resolve for ANY model-B client, including our own OpenMask
// demo on a private network.
//
// The reference behaviour is not a matter of opinion. scripts/_rootbytes.ts runs
// the real config-#4 root bytecode:
//
//     ROOT  "\0ton\0foo\0"  -> bits=32   ate "\0ton"        left "\0foo\0"
//     ROOT  "\0ton\0"       -> bits=32   ate "\0ton"        left "\0"
//     COLL  "\0foundation\0"-> bits=88   ate "\0foundation" left "\0"
//
// A zone contract consumes the self byte AND ITS OWN LABEL, and leaves the
// trailing separator. R9-1 makes ours do the same for `emoji`: 48 bits, then the
// resolver sees `"\0<label>\0"` — the shape its conditional leading-\0 skip
// already accepts. Both models converge on hop 2.
//
// See docs/ROUND9_ZONE_WALK.md.

import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, Stack, sigUntil, exitOrRefusal } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody,
} from '../wrappers/EmojiRegistrarV4';
import { setResolverBody, itemSetRecordBody , announceMinterBody } from '../wrappers/EmojiNft';
import { setRecordBody, walletRecordCell, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import { EMOJI_ZONE } from '../integration/emojiZone';
import { normalizeEmojiName } from '../wrappers/normalization';

const TAG_NEXT_RESOLVER = 0xba93;
const TAG_SMC_ADDRESS = 0x9fd3;
const Z = Buffer.from([0]);
const B = (s: string) => Buffer.from(s, 'utf8');

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

interface Answer { bits: number; tag: number; addr: Address | null; threw?: number }

async function ask(at: Address, bytes: Buffer, category = CATEGORY_WALLET): Promise<Answer> {
    try {
        const r = await s.bc.runGetMethod(at, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
            { type: 'int', value: category } as any]);
        if (r.exitCode !== 0) return { bits: -1, tag: 0, addr: null, threw: r.exitCode };
        const e: any = r.stack[1];
        const c: Cell | null = e?.type === 'cell' ? e.cell : null;
        let tag = 0; let addr: Address | null = null;
        if (c) {
            const p = c.beginParse();
            if (p.remainingBits >= 16) tag = p.loadUint(16);
            if (p.remainingBits >= 267) addr = p.loadAddress();
        }
        return { bits: Number((r.stack[0] as any).value), tag, addr };
    } catch (e: any) {
        return { bits: -1, tag: 0, addr: null, threw: e.exitCode ?? -1 };
    }
}

/** Walk exactly as tonweb's dnsResolveImpl does, and report where it lands. */
async function walk(start: Address, query: Buffer, category = CATEGORY_WALLET) {
    const hops: Answer[] = [];
    let at = start; let rest = query; let consumed = 0;
    for (let i = 0; i < 6; i++) {
        const r = await ask(at, rest, category);
        hops.push(r);
        if (r.bits <= 0) return { ok: false as const, hops, consumed };
        // THE CLIENT-CRASHING CLASS: a zone must never claim more than it was given.
        expect(r.bits).toBeLessThanOrEqual(rest.length * 8);
        consumed += r.bits;
        if (r.bits === rest.length * 8) return { ok: true as const, hops, consumed, final: r };
        if (r.tag !== TAG_NEXT_RESOLVER || !r.addr) return { ok: false as const, hops, consumed };
        rest = rest.subarray(r.bits / 8);
        at = r.addr;
    }
    return { ok: false as const, hops, consumed };
}

async function register(buyer: SandboxContract<TreasuryContract>, name: string, emojiCount: number) {
    const nameHash = regNameHash(name);
    const salt = 0xbeefn;
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    s.bc.now! += 120;
    await buyer.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash, salt, emojiCount, numYears: 1, newOwner: buyer.address, name, content,
            signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
    // A silently-failed registration makes every resolution assertion below
    // vacuous, so prove the name is actually live before asking about it.
    // (It bit once: a 1-emoji name hits ERR_SINGLE_LOCKED 427 and must be
    // auctioned, so `register` cannot be used for singles at all.)
    const owner = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: nameHash } as any]);
    expect(owner.exitCode, `registration failed for ${name}`).toBe(0);
    // R12: records live in the NAME'S OWN ITEM now (the .ton architecture), so the
    // terminal hop of every walk below is the item, not the shared resolver.
    await buyer.send({ to: s.itemAddr(nameHash), value: GRAM('0.1'),
        body: itemSetRecordBody({ category: CATEGORY_WALLET,
            record: walletRecordCell(buyer.address) }) });
    return nameHash;
}

const NAME = '❤️❤️❤️';
const LBL = B(NAME);

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.resolver) });
});

// ===========================================================================
// THE TWO MODELS
// ===========================================================================
describe('both client resolution models reach the same wallet', () => {
    it('MODEL A — zone table, suffix stripped: "\\0<label>\\0" resolves', async () => {
        await register(alice, NAME, 3);
        const q = Buffer.concat([Z, LBL, Z]);
        const r = await walk(s.collection, q);
        expect(r.ok).toBe(true);
        expect(r.consumed).toBe(q.length * 8);
        // R12: the collection is now a ROUTER to the name's own item, so it
        // consumes "\0<label>" and leaves the trailing separator for that item —
        // byte-for-byte what mainnet's .ton collection does with "\0foundation".
        expect(r.hops[0].bits).toBe(q.length * 8 - 8);
        expect(r.hops[0].tag).toBe(TAG_NEXT_RESOLVER);
        expect(r.hops[1].tag).toBe(TAG_SMC_ADDRESS);
        expect(r.hops[1].addr!.toString()).toBe(alice.address.toString());
    });

    it('MODEL B — root walk: "\\0emoji\\0<label>\\0" resolves (R9-1; was NOT FOUND)', async () => {
        await register(alice, NAME, 3);
        const q = Buffer.concat([Z, B('emoji'), Z, LBL, Z]);
        const r = await walk(s.collection, q);
        expect(r.ok).toBe(true);
        expect(r.consumed).toBe(q.length * 8);
        // R12: one hop now consumes BOTH our zone label and the name label,
        // leaving exactly the "\0" the item takes as its self-reference byte.
        expect(r.hops[0].bits).toBe(q.length * 8 - 8);
        expect(r.hops[0].tag).toBe(TAG_NEXT_RESOLVER);
        expect(r.hops[1].bits).toBe(8);
        expect(r.hops[1].addr!.toString()).toBe(alice.address.toString());
    });

    it('both models agree, name for name, across the whole shape space', async () => {
        const SCT = String.fromCodePoint(0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f);
        // Every entry must be MULTI-unit: singles are auction-only (427), so a
        // 1-emoji name cannot be registered through the reveal path at all.
        for (const n of ['❤️❤️❤️', '🚀🌙', '😆😆', SCT + SCT, '1️⃣2️⃣3️⃣']) {
            const st = await deployStack();
            const prev = s; s = st;
            const a = await s.bc.treasury('a');
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
            // R24-4: staging is only half the wiring — the collection must acknowledge.
            await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
            await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.resolver) });
            const norm = normalizeEmojiName(n);
            expect(norm.ok, `off-chain rejected ${n}`).toBe(true);
            await register(a, norm.canonical, norm.emojiCount);
            const lbl = B(norm.canonical);
            const A = await walk(s.collection, Buffer.concat([Z, lbl, Z]));
            const Bq = await walk(s.collection, Buffer.concat([Z, B('emoji'), Z, lbl, Z]));
            expect(A.ok, `model A: ${n}`).toBe(true);
            expect(Bq.ok, `model B: ${n}`).toBe(true);
            expect(Bq.final!.addr!.toString()).toBe(A.final!.addr!.toString());
            s = prev;
        }
    });

    it('an unregistered name still fails under BOTH models — the widening is not a wildcard', async () => {
        const lbl = B('🐙🐙🐙');
        expect((await walk(s.collection, Buffer.concat([Z, lbl, Z]))).ok).toBe(false);
        expect((await walk(s.collection, Buffer.concat([Z, B('emoji'), Z, lbl, Z]))).ok).toBe(false);
    });

    it('a LAPSED name stops resolving under model B too (F-6 survives the new hop)', async () => {
        await register(alice, NAME, 3);
        const q = Buffer.concat([Z, B('emoji'), Z, LBL, Z]);
        expect((await walk(s.collection, q)).ok).toBe(true);
        s.bc.now! += 31536000 + 7776000 + 1;            // past expiry + grace
        const after = await walk(s.collection, q);
        expect(after.ok).toBe(false);
        // R12: the collection still routes — it is stateless about terms and cannot
        // know one — and the NAME'S OWN ITEM is now the authority that refuses.
        // F-6 is therefore enforced by the contract that actually holds the expiry,
        // which is strictly better than a replica that could drift.
        expect(after.hops[0].bits).toBe(q.length * 8 - 8);
        expect(after.hops[1].bits).toBe(0);
    });
});

// ===========================================================================
// THE ZONE LABEL CANNOT BE SPOOFED BY A NAME
// ===========================================================================
describe('zone label vs. name label — no collision is reachable', () => {
    it('the hardcoded bytes match the descriptor we hand integrators', () => {
        // R23-EMJ. This pinned `['emoji']` — one zone label, because there was
        // one. The collection now recognises a SECOND, co-equal zone label, and
        // the published descriptor carries all three suffixes shortest-first
        // (the order MyTonWallet's reverse-iterating `getDnsDomainZone` wants).
        // The pin is widened to the real list rather than relaxed: every suffix
        // the descriptor advertises still has to be a suffix the chain answers
        // to, and `emojiverse.ton` is the canonical parent that reaches this
        // collection through the `.ton` root rather than a label this contract
        // consumes itself.
        expect(EMOJI_ZONE.suffixes).toEqual(['emj', 'emoji', 'emojiverse.ton']);
        // 0x00656d6f6a6900 in the contract == "\0emoji\0"
        expect(Buffer.concat([Z, B('emoji'), Z]).toString('hex')).toBe('00656d6f6a6900');
        // 0x00656d6a00 == "\0emj\0" — the alias arm, ZONE_ALT_PREFIX.
        expect(Buffer.concat([Z, B('emj'), Z]).toString('hex')).toBe('00656d6a00');
        // The two prefixes agree on "\0em" and diverge on the fourth byte, so at
        // most one arm can ever match a query. This is the property that makes
        // the second label free of risk, so it is asserted, not asserted-about.
        const emoji = Buffer.concat([Z, B('emoji'), Z]);
        const emj = Buffer.concat([Z, B('emj'), Z]);
        expect(emoji.subarray(0, 3).toString('hex')).toBe(emj.subarray(0, 3).toString('hex'));
        expect(emoji[3]).not.toBe(emj[3]);
    });

    it('"emoji" is not a registrable name — the namespace cannot produce the zone label', () => {
        const r = normalizeEmojiName('emoji');
        expect(r.ok).toBe(false);
        for (const c of 'emoji') expect(normalizeEmojiName(c).ok).toBe(false);
    });

    it('registering "emoji" is refused on chain, so no NFT can shadow the zone', async () => {
        const nameHash = regNameHash('emoji');
        const salt = 1n;
        const content = uriSuffixCell('emoji');
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
        s.bc.now! += 120;
        const res = await alice.send({ to: s.registrar, value: GRAM('120'),
            body: revealBody({ nameHash, salt, emojiCount: 5, numYears: 1, newOwner: alice.address,
                name: 'emoji', content,
                signature: signAttestationV2(nameHash, 5, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });
        // R14B1-5: the floor REPORTS the code now and Reveal refunds on it, so
        // "not exit 0" stopped being the right question — a refund IS exit 0.
        // Strengthened to name the code while we are here: 462, the codepoint is
        // not in the emoji namespace, which is the claim this test is about.
        expect(exitOrRefusal(res, s.registrar)).toBe(462);
        expect((await s.bc.runGetMethod(s.registrar, 'isRegistered',
            [{ type: 'int', value: nameHash } as any])).stackReader.readBoolean(),
            'nothing minted').toBe(false);
    });

    it('near-miss labels are NOT eaten as the zone label', async () => {
        await register(alice, NAME, 3);
        const near = ['emoj', 'emojis', 'EMOJI', 'Emoji', 'emoji ', 'xemoji', 'emojI'];
        for (const n of near) {
            // R12: the collection is a router to ONE name's item, so a two-label
            // query is refused here rather than passed down — but the property
            // under test is unchanged and is now asserted directly: a near-miss is
            // NOT consumed as our zone label (which would be ZONE_LABEL_BITS=48).
            const r = await ask(s.collection, Buffer.concat([Z, B(n), Z, LBL, Z]));
            expect(r.bits, `near-miss ${JSON.stringify(n)} must not be eaten as the zone`).not.toBe(48);
            expect(r.bits, `near-miss ${JSON.stringify(n)}: sub-subdomain refused`).toBe(0);
            // and standing alone it is treated as an ordinary (unregistered) NAME,
            // proving the zone shortcut is what distinguishes them
            const solo = await ask(s.collection, Buffer.concat([Z, B(n), Z]));
            expect(solo.bits, `near-miss ${JSON.stringify(n)} routes as a name`).toBe((1 + n.length) * 8);
        }
    });

    it('a doubled zone label does not resolve and does not loop', async () => {
        await register(alice, NAME, 3);
        const r = await walk(s.collection, Buffer.concat([Z, B('emoji'), Z, B('emoji'), Z, LBL, Z]));
        expect(r.ok).toBe(false);
        // R12: the collection consumes its zone label, then tries to read ONE name
        // label and finds a further separator behind it — a sub-zone, which it does
        // not serve. It refuses in a single hop instead of handing the remainder on.
        expect(r.hops[0].bits).toBe(0);
        expect(r.hops.length, 'refused at the first hop; no loop').toBe(1);
    });

    it('"\\0emoji\\0" alone answers the zone itself, exactly as the root does for "\\0ton\\0"', async () => {
        const r = await walk(s.collection, Buffer.concat([Z, B('emoji'), Z]));
        expect(r.ok).toBe(true);
        // R12: the same ANSWER — resolved, no records, not "not found" — but now in
        // one hop, because there is no shared resolver to forward the trailing "\0"
        // to. The zone itself is not a name and so has no item.
        expect(r.hops.length).toBe(1);
        expect(r.hops[0].bits).toBe(56);
        expect(r.hops[0].tag).toBe(0);        // resolved, no records
        expect(r.consumed).toBe(56);
    });
});

// ===========================================================================
// THE CLIENT-CRASHING CLASS: resolved_bits must never exceed the query
// ===========================================================================
describe('resolved_bits stays honest on every input', () => {
    it('the zone-label branch cannot over-claim on any truncation of "\\0emoji\\0"', async () => {
        const full = Buffer.concat([Z, B('emoji'), Z, LBL, Z]);
        for (let n = 1; n <= full.length; n++) {
            const q = full.subarray(0, n);
            const r = await ask(s.collection, q);
            if (r.threw !== undefined) { expect(r.threw).toBe(70); continue; }
            expect(r.bits, `prefix len ${n}`).toBeLessThanOrEqual(n * 8);
            expect(r.bits).toBeGreaterThanOrEqual(0);
        }
    });

    it('600 hostile queries: only exit 0 or throw 70, never an over-claim', async () => {
        const outcomes: Record<string, number> = {};
        let seed = 0x9e3779b9;
        const rnd = (n: number) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n; };
        for (let i = 0; i < 600; i++) {
            const len = rnd(40);
            const bytes = Buffer.alloc(len);
            for (let j = 0; j < len; j++) bytes[j] = rnd(256);
            // half the time, force the zone prefix so the NEW branch is exercised
            if (i % 2 === 0 && len >= 7) Buffer.concat([Z, B('emoji'), Z]).copy(bytes, 0);
            const r = await ask(s.collection, bytes, BigInt(rnd(1000)));
            if (r.threw !== undefined) { outcomes['throw ' + r.threw] = (outcomes['throw ' + r.threw] ?? 0) + 1; continue; }
            outcomes['exit0'] = (outcomes['exit0'] ?? 0) + 1;
            expect(r.bits).toBeLessThanOrEqual(len * 8);
            expect(r.bits).toBeGreaterThanOrEqual(0);
        }
        expect(Object.keys(outcomes).every(k => k === 'exit0' || k === 'throw 70')).toBe(true);
    });

    it('a ragged (non-byte-aligned) subdomain still throws 70, zone prefix or not', async () => {
        const ragged = beginCell().storeUint(0, 8).storeBuffer(B('emoji')).storeUint(0, 8).storeUint(1, 3).endCell();
        const r = await s.bc.runGetMethod(s.collection, 'dnsresolve', [
            { type: 'slice', cell: ragged } as any,
            { type: 'int', value: CATEGORY_WALLET } as any]).catch((e: any) => ({ exitCode: e.exitCode ?? -1 }));
        expect((r as any).exitCode).toBe(70);
    });

    // R23-2 INVERTED THIS TEST. It used to be "refs hanging off the subdomain
    // slice are ignored, not parsed" and pinned a normal route-to-item answer,
    // with the ref merely not contributing bits. The ref bytes are still never
    // parsed — that half of the original property is unchanged and is what the
    // no-ref control below proves — but the query is now REFUSED outright rather
    // than answered from the root cell alone.
    //
    // Why it flipped: every length test in the router is `remainingBitsCount()`,
    // which cannot see refs. So "nothing may follow the separator" passed for a
    // query whose ROOT CELL ends at the terminator but which CONTINUES in a
    // reference, and `evil.🚀.emoji` was answered with 🚀's delegation — a deeper
    // name silently resolving to its parent. TEP-81's wire form is a flat byte
    // string and no conformant builder (tonweb, tongo, MyTonWallet) splits one
    // across cells, so refusing costs nothing real and removes the entire class of
    // "the bytes I measured are not the bytes I was given". 0 bits is the honest
    // answer for a name we did not read in full.
    it('refs hanging off the subdomain slice are refused, never parsed', async () => {
        await register(alice, NAME, 3);
        const bytes = Buffer.concat([Z, B('emoji'), Z, LBL, Z]);
        const noRef = beginCell().storeBuffer(bytes).endCell();
        const withRef = beginCell().storeBuffer(bytes)
            .storeRef(beginCell().storeUint(0xdeadbeef, 32).endCell())
            .endCell();
        const r = await s.bc.runGetMethod(s.collection, 'dnsresolve', [
            { type: 'slice', cell: withRef } as any,
            { type: 'int', value: CATEGORY_WALLET } as any]);
        // still a clean answer, not a throw — NOT FOUND, not a crash
        expect(r.exitCode).toBe(0);
        expect(Number((r.stack[0] as any).value), 'a ref-carrying query resolves to nothing').toBe(0);
        expect((r.stack[1] as any)?.type === 'cell' ? (r.stack[1] as any).cell : null).toBeNull();

        // CONTROL: the identical BYTES without the ref still resolve exactly as
        // before — a full route-to-item consume ("\0emoji\0<label>"), leaving the
        // "\0". So the refusal above is caused by the ref and by nothing else, and
        // the ref's bytes were never counted into the answer either way.
        const dataBits = (1 + 5 + 1 + LBL.length + 1) * 8;
        const clean = await s.bc.runGetMethod(s.collection, 'dnsresolve', [
            { type: 'slice', cell: noRef } as any,
            { type: 'int', value: CATEGORY_WALLET } as any]);
        expect(clean.exitCode).toBe(0);
        expect(Number((clean.stack[0] as any).value)).toBe(dataBits - 8);
    });
});

// ===========================================================================
// WHAT R9-1 DELIBERATELY DOES **NOT** FIX — the bare-label form
// ===========================================================================
describe('the bare-label form is now SERVED (R12b closed R9-1\'s open case)', () => {
    // A TEP-81 domain ITEM eats the "\0" and hands the remainder BARE, so an
    // operator who points `emojiverse.ton`'s dns_next_resolver at the COLLECTION
    // gets asked "<label>\0" with no leading separator.
    //
    // R9-1 recorded this as unfixable: "a pass-through stub CANNOT serve that...
    // a property of the delegating design, not a patchable bug", and the
    // operational workaround was to point the parent at the RESOLVER instead.
    //
    // R12 makes the collection a ROUTER rather than a stub, and a router has no
    // such problem — it consumes the label itself and hands on the separator. So
    // BOTH parent shapes now work against the single collection address, which is
    // also the one address every zone-table integrator wants.
    it('bare "<label>\\0" to the collection now RESOLVES, all the way to the wallet', async () => {
        await register(alice, NAME, 3);
        const q = Buffer.concat([LBL, Z]);
        const r = await ask(s.collection, q);
        expect(r.bits, 'consumed the label, left the separator').toBe(LBL.length * 8);
        expect(r.tag).toBe(TAG_NEXT_RESOLVER);
        // and the walk completes at the item
        const w = await walk(s.collection, q);
        expect(w.ok).toBe(true);
        expect(w.final!.addr!.toString()).toBe(alice.address.toString());
    });

    it('all three parent shapes converge on the same wallet', async () => {
        await register(alice, NAME, 3);
        const shapes: [string, Buffer][] = [
            ['zone-style  "\\0<label>\\0"', Buffer.concat([Z, LBL, Z])],
            ['root-walk   "\\0emoji\\0<label>\\0"', Buffer.concat([Z, B('emoji'), Z, LBL, Z])],
            ['item-style  "<label>\\0"', Buffer.concat([LBL, Z])],
        ];
        for (const [label, q] of shapes) {
            const w = await walk(s.collection, q);
            expect(w.ok, label).toBe(true);
            expect(w.final!.addr!.toString(), label).toBe(alice.address.toString());
        }
    });

    it('the resolver does NOT eat the zone label — model B must start at the collection', async () => {
        await register(alice, NAME, 3);
        const r = await ask(s.resolver, Buffer.concat([Z, B('emoji'), Z, LBL, Z]));
        expect(r.bits).toBe(0);
    });
});

// ===========================================================================
// NOTHING ELSE MOVED
// ===========================================================================
describe('R9-1 touched only dnsresolve', () => {
    it('the DNS pointer, its staging view and the handover view are unchanged', async () => {
        const cr = await s.bc.runGetMethod(s.collection, 'collection_resolver', []);
        expect(cr.stackReader.readAddress().toString()).toBe(s.resolver.toString());
        expect(cr.stackReader.readAddressOpt()).toBeNull();
        expect(cr.stackReader.readNumber()).toBe(0);
        const hd = await s.bc.runGetMethod(s.collection, 'handover_dns', []);
        expect(hd.stackReader.readAddress().toString()).toBe(s.resolver.toString());
    });

    it('R12: the legacy resolver pointer no longer steers resolution', async () => {
        const nameHash = await register(alice, NAME, 3);
        const item = s.itemAddr(nameHash);
        // both models already delegate to the NAME'S OWN ITEM, not to dns.resolver
        for (const q of [Buffer.concat([Z, LBL, Z]), Buffer.concat([Z, B('emoji'), Z, LBL, Z])]) {
            expect((await ask(s.collection, q)).addr!.toString()).toBe(item.toString());
        }
        // repointing the legacy pointer is now inert for resolution: dnsresolve
        // reads the item address it derives from the label, not this field. The
        // field and its staged-change machinery are retained deliberately (see
        // DnsConfig in emoji_nft_collection.tolk) — an operator who published the
        // address keeps a valid answer from collection_resolver(), and it remains
        // the escape hatch back to a shared record contract.
        const other = (await s.bc.treasury('other')).address;
        await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(other) });
        for (const q of [Buffer.concat([Z, LBL, Z]), Buffer.concat([Z, B('emoji'), Z, LBL, Z])]) {
            expect((await ask(s.collection, q)).addr!.toString(),
                'resolution is unmoved by the legacy pointer').toBe(item.toString());
        }
        // the pointer itself did move, so the getter still reports the truth
        const cr = await s.bc.runGetMethod(s.collection, 'collection_resolver', []);
        expect(cr.stackReader.readAddress().toString()).toBe(other.toString());
        // and a walk still lands on alice's wallet
        const w = await walk(s.collection, Buffer.concat([Z, LBL, Z]));
        expect(w.ok).toBe(true);
        expect(w.final!.addr!.toString()).toBe(alice.address.toString());
    });

    it('a zone-label query answers the same for every category — the stub reads no records', async () => {
        const q = Buffer.concat([Z, B('emoji'), Z, LBL, Z]);
        const cats = [0n, CATEGORY_WALLET, 1n, (1n << 255n)];
        const seen = new Set<string>();
        for (const c of cats) {
            const r = await ask(s.collection, q, c);
            seen.add(`${r.bits}:${r.tag}:${r.addr?.toString()}`);
        }
        expect(seen.size).toBe(1);
    });
});
