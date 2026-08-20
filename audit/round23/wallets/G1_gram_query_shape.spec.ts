// G1 — THE EXACT QUERY GRAM WALLET WILL SEND, PINNED AT THE COLLECTION.
//
// =============================================================================
// WHY THIS FILE EXISTS
// =============================================================================
// Gram Wallet launched as Telegram's official non-custodial wallet, and it is a
// MyTonWallet white-label: the same `mytonwallet-org/mytonwallet` tree behind an
// `IS_GRAM_WALLET` build flag, the same `src/util/dns.ts`, the same
// `ALL_TON_DNS_ZONES`, the same TonConnect bridge host. So the client-side DNS
// path we have been writing a PR against is now ALSO the path Telegram's own
// wallet takes, and the bytes it puts on the wire are the bytes tested here.
//
// Two things were true when this file was written and neither was pinned:
//
//   1. `tests/TypedFormResolution.spec.ts` models MyTonWallet's encoder exactly
//      (`asMyTonWalletSends`) but drives the LEGACY SHARED RESOLVER
//      (`s.resolver`). Post-R12 that contract holds no records for any name and
//      is not what any zone table will point at. The model was right; the target
//      was the pre-R12 one.
//
//   2. `tests/R12ExtensionPaths.spec.ts` drives the COLLECTION, and its "MODEL A"
//      case happens to build the same byte shape — but it builds it by hand
//      (`Buffer.concat([Z, LBL, Z])`) rather than from the wallet's encoder, for
//      one name, and it never asserts the thing an integrator actually needs to
//      know: that `.emj`, `.emoji` and `.emojiverse.ton` collapse to a
//      BYTE-IDENTICAL query, because they are three suffixes on ONE zone entry.
//
// So: the encoder model was pointed at the wrong contract, and the right contract
// was driven with a hand-rolled buffer. This file joins them — the wallet's own
// encoder, against the collection, for every suffix form.
//
// =============================================================================
// WHAT IS VERIFIED vs WHAT IS MODELLED
// =============================================================================
// VERIFIED AT SOURCE (MyTonWallet / Gram Wallet, read 2026-08-13):
//   · `dnsResolve()` builds `encodeDomain(base)` -> `"<label>\0"`, then prepends
//     a self-reference `\0` when the result is under 126 UTF-16 units, then
//     `Buffer.from(raw)` — which emits proper UTF-8 for emoji. Their encoder is
//     NOT the blocker; the ASCII `baseFormat` pre-filter is.
//   · For base `🚀🌙` those bytes are `00 f09f9a80 f09f8c99 00` — 10 bytes.
//   · Every shipped `baseFormat` is `[-\da-z]`-classed, so an emoji base is
//     rejected BEFORE any RPC. The user sees "invalid address format", not
//     "domain not found" — a different bug report and a different fix.
//   · `getDnsDomainZone` iterates zones/suffixes in reverse so the longest
//     matching suffix wins, which is why one entry serves all three of our
//     suffixes — `.emj` and `.emoji` are aliases of `.emojiverse.ton`, not
//     separate zones, and all three strip to the same base.
//
// MODELLED HERE (a faithful re-implementation, not their code): the two
// functions above, ~15 lines, so this suite has no dependency on a checkout of
// theirs. If they change, this model is what has to be re-read — that is the
// cost of the approach and it is stated rather than hidden.
//
// PINNED ON CHAIN (the point of the file): what OUR collection does with those
// exact bytes. That half is not a model.
import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, Stack, sigUntil } from '../../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    signAttestationV2, setNftCollectionBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { walletRecordCell, CATEGORY_WALLET } from '../../../wrappers/EmojiResolverV2';
import { itemSetRecordBody , announceMinterBody } from '../../../wrappers/EmojiNft';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import { EMOJI_BASE_FORMAT, EMOJI_DNS_ZONE } from '../../../integration/tonapi/zoneDescriptor';

// ---------------------------------------------------------------------------
// The wallet side, modelled
// ---------------------------------------------------------------------------

/** Their shipped ASCII pre-filter — identical in all four zone entries. */
const SHIPPED_ASCII_BASE_FORMAT = /^([-\da-z]+\.){0,2}[-\da-z]{4,126}$/i;

/** `src/util/dns.ts` — `encodeDomain(domain)`: labels joined by \0, \0-terminated. */
function encodeDomain(domain: string): string {
    return domain.split('.').reverse().join('\0') + '\0';
}

/** `dnsResolve()`: encode, prepend the self-reference byte, then UTF-8 it. */
function asWalletSends(base: string): Buffer {
    let raw = encodeDomain(base);
    if (raw.length < 126) raw = '\0' + raw;
    return Buffer.from(raw, 'utf8');
}

interface ZoneEntry { suffixes: readonly string[]; baseFormat: RegExp }

/**
 * `getDnsDomainZone(domain)` — reverse iteration so the LONGEST suffix wins,
 * then the `baseFormat` pre-filter. Returns undefined when the base fails, and
 * undefined is what surfaces to the user as "invalid address format": no RPC is
 * attempted, so the wallet cannot say "not found" because it never looked.
 */
function getDnsDomainZone(domain: string, zones: readonly ZoneEntry[]) {
    const d = domain.trim().toLowerCase();      // their ENTIRE input normalisation
    for (let i = zones.length - 1; i >= 0; i--) {
        const zone = zones[i];
        for (let j = zone.suffixes.length - 1; j >= 0; j--) {
            const suffix = zone.suffixes[j];
            if (!d.endsWith(`.${suffix}`)) continue;
            const base = d.slice(0, -(suffix.length + 1));
            if (!zone.baseFormat.test(base)) return undefined;
            return { base, zone, suffix };
        }
    }
    return undefined;
}

/** What they ship today (shape only — the four regexes are all ASCII-classed). */
const SHIPPED_ZONES: readonly ZoneEntry[] = [
    { suffixes: ['ton'], baseFormat: SHIPPED_ASCII_BASE_FORMAT },
    { suffixes: ['t.me'], baseFormat: SHIPPED_ASCII_BASE_FORMAT },
    { suffixes: ['vip', 'ton.vip', 'vip.ton'], baseFormat: SHIPPED_ASCII_BASE_FORMAT },
    { suffixes: ['grm'], baseFormat: SHIPPED_ASCII_BASE_FORMAT },
];

/**
 * The one entry we are asking for, appended. Shortest suffix first, as they
 * order — `getDnsDomainZone` iterates in reverse so the longest suffix wins.
 *
 * Three suffixes, ONE zone: `.emj` and `.emoji` are co-equal aliases of
 * `.emojiverse.ton` (same NFT, same owner, same records), and all three strip to
 * the same base, so the entry still needs no aliasing code and still points at
 * one resolver. Kept as a LITERAL rather than imported from the descriptor on
 * purpose: this array is a model of THEIR file, and the point of the test is to
 * drive our suffix list through their algorithm. It is asserted equal to the
 * shipped descriptor in the first test below, so the model cannot quietly stop
 * modelling what we actually publish.
 */
const PATCHED_ZONES: readonly ZoneEntry[] = [
    ...SHIPPED_ZONES,
    { suffixes: ['emj', 'emoji', 'emojiverse.ton'], baseFormat: EMOJI_BASE_FORMAT },
];

// ---------------------------------------------------------------------------
// The chain side
// ---------------------------------------------------------------------------

const TAG_NEXT_RESOLVER = 0xba93;
const TAG_SMC_ADDRESS = 0x9fd3;
const hex = (b: Buffer) => b.toString('hex');

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

async function ask(at: Address, bytes: Buffer, category = CATEGORY_WALLET) {
    const r = await s.bc.runGetMethod(at, 'dnsresolve', [
        { type: 'slice', cell: beginCell().storeBuffer(bytes).endCell() } as any,
        { type: 'int', value: category } as any,
    ]);
    const e: any = r.stack?.[1];
    return {
        exit: r.exitCode,
        bits: r.exitCode === 0 ? Number((r.stack[0] as any).value) : -1,
        cell: (e?.type === 'cell' ? e.cell : null) as Cell | null,
    };
}

function nextResolverOf(c: Cell | null): Address | null {
    if (!c) return null;
    const sl = c.beginParse();
    if (sl.remainingBits < 16 || sl.loadUint(16) !== TAG_NEXT_RESOLVER) return null;
    return sl.loadAddress();
}
function walletOf(c: Cell | null): Address | null {
    if (!c) return null;
    const sl = c.beginParse();
    if (sl.remainingBits < 16 || sl.loadUint(16) !== TAG_SMC_ADDRESS) return null;
    return sl.loadAddress();
}

/** Register a canonical name and put the holder's wallet record on its ITEM (R12). */
async function register(name: string, emojiCount: number) {
    const nameHash = regNameHash(name);
    const salt = 0x6a3fn;
    const content = uriSuffixCell(name);
    await alice.send({
        to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, alice.address)),
    });
    s.bc.now! += 120;
    await alice.send({
        to: s.registrar, value: GRAM('120'),
        body: revealBody({
            nameHash, salt, emojiCount, numYears: 1, newOwner: alice.address, name, content,
            signature: signAttestationV2(
                nameHash, emojiCount, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address),
        }),
    });
    const owner = await s.bc.runGetMethod(
        s.registrar, 'ownerOf', [{ type: 'int', value: nameHash } as any]);
    expect(owner.exitCode, `registration failed for ${name}`).toBe(0);
    await alice.send({
        to: s.itemAddr(nameHash), value: GRAM('0.1'),
        body: itemSetRecordBody({
            category: CATEGORY_WALLET, record: walletRecordCell(alice.address),
        }),
    });
    return nameHash;
}

beforeEach(async () => {
    s = await deployStack({ fund: '200' });
    alice = await s.bc.treasury('alice');
    // SHIPPING CONFIG: NFT layer wired, and deliberately no AddResolver.
    await s.admin.send({
        to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection),
    });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
});

// ===========================================================================
describe('G1-a · the wallet side: what Gram Wallet does today, and after the entry', () => {
    it('the modelled entry carries exactly the suffixes the descriptor publishes', () => {
        // The literal above is a model of THEIR config file, so it is written
        // out rather than imported — but a model that has drifted from the
        // artifact we hand them proves nothing about the artifact.
        expect(PATCHED_ZONES[PATCHED_ZONES.length - 1].suffixes)
            .toEqual([...EMOJI_DNS_ZONE.suffixes]);
    });

    it('the shipped ASCII baseFormat rejects an emoji base with NO RPC — every suffix', () => {
        // Finding 2, pinned. This is the whole reason `🚀🌙.emojiverse.ton` does
        // not work in Gram Wallet even though `🧪🧪.emojiverse.ton` works in
        // Telegram Wallet, Tonkeeper web and Tonkeeper mobile: the pre-filter,
        // not the resolver. The `.emojiverse.ton` form is caught by their
        // EXISTING `ton` row, which is why the failure is "invalid format".
        expect(getDnsDomainZone('🚀🌙.emojiverse.ton', SHIPPED_ZONES)).toBeUndefined();
        expect(getDnsDomainZone('🚀🌙.emoji', SHIPPED_ZONES)).toBeUndefined();
        expect(getDnsDomainZone('🚀🌙.emj', SHIPPED_ZONES)).toBeUndefined();
        // and an ordinary ASCII name is unaffected — the row still works
        expect(getDnsDomainZone('durov.ton', SHIPPED_ZONES)?.base).toBe('durov');
    });

    it('one entry, three suffixes, ONE base — longest suffix wins over the `ton` row', () => {
        const short = getDnsDomainZone('🚀🌙.emoji', PATCHED_ZONES);
        const shorter = getDnsDomainZone('🚀🌙.emj', PATCHED_ZONES);
        const long = getDnsDomainZone('🚀🌙.emojiverse.ton', PATCHED_ZONES);
        expect(short?.base).toBe('🚀🌙');
        expect(shorter?.base).toBe('🚀🌙');
        expect(long?.base).toBe('🚀🌙');
        expect(short?.suffix).toBe('emoji');
        expect(shorter?.suffix).toBe('emj');
        expect(long?.suffix, 'the longer suffix must beat the existing `ton` row')
            .toBe('emojiverse.ton');
        // no regression: the four shipped zones keep their own names
        expect(getDnsDomainZone('durov.ton', PATCHED_ZONES)?.suffix).toBe('ton');
        expect(getDnsDomainZone('durov.t.me', PATCHED_ZONES)?.suffix).toBe('t.me');
        expect(getDnsDomainZone('abcd.grm', PATCHED_ZONES)?.suffix).toBe('grm');
        expect(getDnsDomainZone('abcd.vip.ton', PATCHED_ZONES)?.suffix).toBe('vip.ton');
    });

    it('their encoder is already correct: base `🚀🌙` -> 00 f09f9a80 f09f8c99 00, 10 bytes', () => {
        const q = asWalletSends('🚀🌙');
        expect(hex(q)).toBe('00' + 'f09f9a80' + 'f09f8c99' + '00');
        expect(q.length).toBe(10);
        expect(q[0], 'the leading self-reference byte').toBe(0);
        expect(q[q.length - 1], 'the trailing separator, left for the item').toBe(0);
    });

    it('THE BYTE-IDENTITY THAT MAKES ONE ENTRY ENOUGH: all three suffixes send the same query', () => {
        const short = getDnsDomainZone('🚀🌙.emoji', PATCHED_ZONES)!;
        const shorter = getDnsDomainZone('🚀🌙.emj', PATCHED_ZONES)!;
        const long = getDnsDomainZone('🚀🌙.emojiverse.ton', PATCHED_ZONES)!;
        expect(hex(asWalletSends(short.base))).toBe(hex(asWalletSends(long.base)));
        expect(hex(asWalletSends(shorter.base))).toBe(hex(asWalletSends(long.base)));
        // Not a coincidence to be relied on loosely — it is why the zone entry
        // needs no aliasing code and why the collection needs no second route.
    });
});

// ===========================================================================
describe('G1-b · the chain side: the collection consumes the leading 0x00', () => {
    const NAME = '🚀🌙';

    it('hop A — consumed = self byte + label, separator LEFT, delegate = the item', async () => {
        const nameHash = await register(NAME, 2);
        const q = asWalletSends(NAME);
        const labelBytes = Buffer.from(NAME, 'utf8').length;

        const r = await ask(s.collection, q);
        expect(r.exit, 'the collection must answer, not throw').toBe(0);

        // THE PIN: the self-reference byte is consumed, the label is consumed,
        // and exactly the trailing separator is left for the next hop.
        expect(r.bits, 'resolved_bits = 8 * (1 self byte + label bytes)')
            .toBe(8 * (1 + labelBytes));
        expect(q.length * 8 - r.bits, 'exactly one byte — the separator — is left').toBe(8);
        // and never more than it was handed (the tongo slice-panic contract)
        expect(r.bits).toBeLessThanOrEqual(q.length * 8);

        // the delegate is this name's own item, two ways
        const delegate = nextResolverOf(r.cell);
        expect(delegate, 'record must be 0xba93 || address').not.toBeNull();
        expect(delegate!.toString()).toBe(s.itemAddr(nameHash).toString());

        const byIndex = await s.bc.runGetMethod(
            s.collection, 'get_nft_address_by_index', [{ type: 'int', value: nameHash } as any]);
        expect(byIndex.exitCode).toBe(0);
        const slot: any = byIndex.stack[0];
        expect(slot?.cell, 'get_nft_address_by_index must return an address slice').toBeTruthy();
        const fromGetter: Address = slot.cell.beginParse().loadAddress();
        expect(delegate!.toString()).toBe(fromGetter.toString());

        console.log([
            '',
            '    [G1 hop A — the exact query Gram Wallet sends]',
            `      typed            🚀🌙.emj  /  🚀🌙.emoji  /  🚀🌙.emojiverse.ton`,
            `      base             🚀🌙`,
            `      query bytes      ${hex(q)}   (${q.length} bytes)`,
            `      resolved_bits    ${r.bits}   (= 8 x (1 self + ${labelBytes} label))`,
            `      left for item    ${hex(q.subarray(r.bits / 8))}`,
            `      record tag       0x${TAG_NEXT_RESOLVER.toString(16)}`,
            `      delegate         ${delegate!.toString()}`,
            `      by index         ${fromGetter.toString()}`,
        ].join('\n'));
    });

    it('hop B — the item answers the leftover lone "\\0" with the holder wallet', async () => {
        await register(NAME, 2);
        const q = asWalletSends(NAME);
        const a = await ask(s.collection, q);
        const item = nextResolverOf(a.cell)!;
        const rest = q.subarray(a.bits / 8);
        expect(hex(rest), 'the item is asked with exactly one zero byte').toBe('00');

        const b = await ask(item, rest);
        expect(b.exit).toBe(0);
        expect(b.bits, 'terminal hop resolves everything it was given').toBe(8);
        expect(walletOf(b.cell)?.toString()).toBe(alice.address.toString());
    });

    it('EVERY suffix form resolves to the same wallet through the same two hops', async () => {
        // R23-EMJ. `.emj` joins the loop on identical terms — it is an alias, so
        // "the same wallet" is not a coincidence to be re-proved per suffix, it
        // is the definition. The loop is what makes the claim falsifiable.
        const nameHash = await register(NAME, 2);
        const results: string[] = [];
        for (const typed of ['🚀🌙.emj', '🚀🌙.emoji', '🚀🌙.emojiverse.ton']) {
            const z = getDnsDomainZone(typed, PATCHED_ZONES)!;
            const q = asWalletSends(z.base);
            const a = await ask(s.collection, q);
            expect(a.exit, typed).toBe(0);
            const item = nextResolverOf(a.cell)!;
            expect(item.toString(), typed).toBe(s.itemAddr(nameHash).toString());
            const b = await ask(item, q.subarray(a.bits / 8));
            results.push(walletOf(b.cell)!.toString());
        }
        expect(results[0]).toBe(alice.address.toString());
        for (const r of results) expect(r).toBe(results[0]);
        expect(results).toHaveLength(3);
    });

    it('a VS-16-carrying canonical name survives the same path byte for byte', async () => {
        // `❤️` is Emoji_Presentation=No, so the canonical form CARRIES U+FE0F —
        // and Gram Wallet does no Unicode normalisation at all (only .trim() and
        // .toLowerCase()), so the bytes it sends are the bytes the user typed.
        // The canonical form therefore has to be exactly typeable. See
        // tests/TypedFormResolution.spec.ts for the other half of that finding.
        const canonical = (normalizeEmojiName('❤️❤️') as any).canonical as string;
        expect(canonical, 'canonicalisation must keep VS-16 here').toContain('️');
        expect(EMOJI_BASE_FORMAT.test(canonical), 'our pre-filter must accept it').toBe(true);

        const nameHash = await register(canonical, 2);
        const q = asWalletSends(canonical);
        const labelBytes = Buffer.from(canonical, 'utf8').length;
        const a = await ask(s.collection, q);
        expect(a.exit).toBe(0);
        expect(a.bits).toBe(8 * (1 + labelBytes));
        expect(nextResolverOf(a.cell)!.toString()).toBe(s.itemAddr(nameHash).toString());
        const b = await ask(nextResolverOf(a.cell)!, q.subarray(a.bits / 8));
        expect(walletOf(b.cell)?.toString()).toBe(alice.address.toString());
    });

    it('an unregistered name delegates but dies at the item — the honest not-found', async () => {
        // Documented, not a defect: the collection is a pure router and derives
        // the item address whether or not it was ever deployed. A wallet sees the
        // second hop fail rather than a (0, null) from us. Same shape mainnet
        // records for `durov.t.me`.
        const q = asWalletSends('🦖🦖');
        const a = await ask(s.collection, q);
        expect(a.exit).toBe(0);
        expect(a.bits).toBe(8 * (1 + Buffer.from('🦖🦖', 'utf8').length));
        const item = nextResolverOf(a.cell);
        expect(item).not.toBeNull();
        let threwOrEmpty = false;
        try {
            const b = await ask(item!, q.subarray(a.bits / 8));
            threwOrEmpty = b.exit !== 0 || b.bits === 0;
        } catch { threwOrEmpty = true; }
        expect(threwOrEmpty, 'an unminted name must not resolve to anything').toBe(true);
    });
});
