// R18 · tonapi — THE OFF-CHAIN HALF.
//
// `integration/tonapi/` is a self-contained module by design: it carries its own
// UTF-8 encoder, its own SHA-256 and its own VS-16 fold so that it loads in a
// browser, in a bot and under `npm ci --omit=dev`, where
// `wrappers/normalization.ts` does not (R17-15). "Self-contained" is only safe
// if it is also PROVABLY IDENTICAL, so every one of those three is pinned here
// against the authority it duplicates:
//
//     sha256()      vs  node:crypto, over the whole frozen table
//     foldVs16()    vs  normalizeEmojiName().canonical, over the whole table
//     labelHashHex  vs  regNameHash(), the registrar's own hash
//
// Plus the three hazards that were MEASURED in @ton-api/client@0.4.0 offline —
// `Address.parse('')`, raw `#` in the URL path, and `NftItem.index` as a JS
// number — and a cross-check that the ABI schema's opcodes and field counts
// match `contracts/*.tolk` rather than a memory of them.
//
// NOTHING HERE TOUCHES THE NETWORK. tonapi.io is blocked by this session's
// egress policy (the proxy answers 403 to CONNECT), so the client is exercised
// against an injected `fetch` that replays the documented response shapes. That
// proves the client's own logic, NOT that tonapi behaves as transcribed.
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { domainToASCII, domainToUnicode } from 'node:url';
import { Address } from '@ton/core';

import {
    sha256, bytesToHex, foldVs16, labelHashHex, labelHashBigInt, parseEmojiName,
    tryParseEmojiName, toCanonical, toAlias, toAliasShort, toLabel, toPathSegment, utf8Bytes,
    hostnamePipelineRisk, survivesHostnamePipeline, NFKC_FOLDED_EMOJI,
    EmojiNameError, CANONICAL_ZONE, ALIAS_ZONE, ALIAS_ZONE_SHORT, ALIAS_ZONES, ZONE_SUFFIXES,
    TONAPI_VISIBLE_CATEGORIES, MAX_LABEL_BYTES, TONAPI_MAX_DOMAIN_BYTES,
} from '../../../integration/tonapi/emojiNames';
import { EMOJI_ZONE } from '../../../integration/emojiZone';
import {
    TonapiClient, normaliseAddrNone, FREE_TIER_INTERVAL_MS,
} from '../../../integration/tonapi/tonapiClient';
import {
    EMOJI_DNS_ZONE, EMOJI_BASE_FORMAT, renderMyTonWalletEntry, isZoneDeployed,
} from '../../../integration/tonapi/zoneDescriptor';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import { regNameHash } from '../../../wrappers/EmojiRegistrarV4';

const repo = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));

/** Every sequence in the frozen table, as a real string. */
function frozenNames(): string[] {
    const t = JSON.parse(readFileSync(repo('wrappers/emoji-table.json'), 'utf-8'));
    const out: string[] = [];
    for (const cp of t.codepoints as string[]) out.push(String.fromCodePoint(parseInt(cp.slice(2), 16)));
    for (const s of t.sequences as string[]) {
        out.push(s.split('-').map((x) => String.fromCodePoint(parseInt(x, 16))).join(''));
    }
    return out;
}

const NAMES = frozenNames();

/**
 * This repo compiles with `strict: false`, under which TypeScript will not
 * narrow `{ok:true,…} | {ok:false,…}` from an `if (!r.ok)` — the same limitation
 * `audit/round18/item/_r18.ts` documents for its own Outcome type. The module's
 * public `tryParseEmojiName` keeps the correct discriminated union for consumers
 * that compile strictly; the tests reach for the thrown error directly.
 */
function refusal(input: string): EmojiNameError | null {
    try { parseEmojiName(input); return null; } catch (e) { return e as EmojiNameError; }
}

// ===========================================================================
describe('O1 — the self-contained primitives are byte-identical to their authorities', () => {

    it('sha256() matches node:crypto on the whole frozen table and on the padding edges', async () => {
        const enc = new TextEncoder();
        let n = 0;
        for (const name of NAMES) {
            const mine = bytesToHex(sha256(enc.encode(name)));
            const node = createHash('sha256').update(Buffer.from(name, 'utf8')).digest('hex');
            if (mine !== node) throw new Error(`sha256 mismatch on ${JSON.stringify(name)}`);
            n++;
        }
        // the block-boundary cases a hand-rolled padding gets wrong
        for (const len of [0, 1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1000]) {
            const b = Buffer.alloc(len, 0x61);
            expect(bytesToHex(sha256(new Uint8Array(b))))
                .toBe(createHash('sha256').update(b).digest('hex'));
            n++;
        }
        console.log(`\n  sha256: ${n} vectors, all identical to node:crypto`);
    });

    it('foldVs16() equals normalizeEmojiName().canonical everywhere the namespace accepts', async () => {
        let compared = 0, rejected = 0;
        const diffs: string[] = [];
        for (const name of NAMES) {
            const r = normalizeEmojiName(name);
            if (!r.ok) { rejected++; continue; }
            compared++;
            if (foldVs16(name) !== r.canonical) {
                diffs.push(`${[...name].map((c) => c.codePointAt(0)!.toString(16)).join(' ')}: ` +
                    `fold=${JSON.stringify(foldVs16(name))} norm=${JSON.stringify(r.canonical)}`);
            }
        }
        console.log(`  foldVs16: ${compared} accepted names compared, ${rejected} rejected by policy, ` +
            `${diffs.length} divergences`);
        if (diffs.length) console.log(diffs.slice(0, 10).join('\n'));
        expect(diffs).toEqual([]);
        expect(compared).toBeGreaterThan(1500);
    });

    it('foldVs16() is idempotent and spelling-independent', async () => {
        for (const name of NAMES) {
            const once = foldVs16(name);
            expect(foldVs16(once)).toBe(once);
            // the same rendered name spelled WITHOUT any selector must fold to
            // the same bytes, which is the whole point of doing it at all
            expect(foldVs16(name.replace(/️/gu, ''))).toBe(once);
        }
        console.log(`  foldVs16: idempotent and selector-independent over ${NAMES.length} sequences`);
    });

    it('labelHashHex() equals the registrar\'s own regNameHash() for every accepted name', async () => {
        let n = 0;
        for (const name of NAMES) {
            const r = normalizeEmojiName(name);
            if (!r.ok) continue;
            const hex = labelHashHex(name);
            expect(hex).toMatch(/^[0-9a-f]{64}$/);
            expect(BigInt(`0x${hex}`)).toBe(regNameHash(r.canonical));
            expect(labelHashBigInt(name)).toBe(regNameHash(r.canonical));
            n++;
        }
        console.log(`  labelHashHex: ${n} names agree with regNameHash(), as a 64-char hex string`);
    });

    it('the hash is NEVER offered as a JS number, because that would silently collide', async () => {
        // 256 bits into a 53-bit mantissa. Two names one apart in hash space are
        // indistinguishable once anyone writes Number(...) — and NftItem.index
        // is exactly that road.
        const h = labelHashBigInt('\u{1F680}\u{1F319}');
        expect(typeof labelHashHex('\u{1F680}\u{1F319}')).toBe('string');
        // DEMONSTRATED, not asserted away: two hashes one apart are the SAME
        // JS number, and the round trip through Number() does not come back.
        expect(Number(h)).toBe(Number(h + 1n));
        expect(BigInt(Number(h))).not.toBe(h);
        console.log(`  256-bit hash -> Number() keeps 53 of ${h.toString(2).length} bits; ` +
            `h and h+1 are indistinguishable as numbers. The module never exposes one.`);
    });

    it('the five tonapi-visible category hashes are the real sha256 of their names', async () => {
        for (const [name, hex] of Object.entries(TONAPI_VISIBLE_CATEGORIES)) {
            expect(hex).toBe(createHash('sha256').update(name).digest('hex'));
        }
        console.log(`  categories: ${Object.keys(TONAPI_VISIBLE_CATEGORIES).join(', ')} all verified`);
    });
});

// ===========================================================================
describe('O2 — name forms: canonicalisation, suffixes, and what is refused', () => {

    it('all accepted spellings collapse to one canonical form and one hash', async () => {
        // R23-EMJ added `.emj` as a co-equal alias of `.emoji`, so the two
        // short forms are listed here on identical terms. The property under
        // test is unchanged and is the whole point of the alias design: every
        // spelling a user can type produces ONE canonical name and therefore
        // ONE hash, ONE item address and ONE owner. If `.emj` ever produced a
        // second hash it would be a second namespace, which is exactly what it
        // is not.
        const forms = ['\u{1F680}\u{1F319}', '\u{1F680}\u{1F319}.emoji',
            '\u{1F680}\u{1F319}.emj', '\u{1F680}\u{1F319}.EMJ',
            '\u{1F680}\u{1F319}.emojiverse.ton', '\u{1F680}\u{1F319}.EMOJIVERSE.TON',
            '  \u{1F680}\u{1F319}.EmOjI  '];
        const canon = new Set(forms.map(toCanonical));
        const alias = new Set(forms.map(toAlias));
        const aliasShort = new Set(forms.map(toAliasShort));
        const hash = new Set(forms.map(labelHashHex));
        console.log(`\n  ${forms.length} spellings -> ${canon.size} canonical, ${alias.size} alias, ` +
            `${aliasShort.size} short alias, ${hash.size} hash`);
        expect(canon.size).toBe(1);
        expect(alias.size).toBe(1);
        expect(aliasShort.size).toBe(1);
        expect(hash.size).toBe(1);
        expect([...canon][0]).toBe(`\u{1F680}\u{1F319}.${CANONICAL_ZONE}`);
        expect([...alias][0]).toBe(`\u{1F680}\u{1F319}.${ALIAS_ZONE}`);
        expect([...aliasShort][0]).toBe(`\u{1F680}\u{1F319}.${ALIAS_ZONE_SHORT}`);
        // BOTH alias forms are exposed on the parse result. A parser that picked
        // one would hide the other from every UI built on this type.
        const p = parseEmojiName('\u{1F680}\u{1F319}.emj');
        expect(p.alias).toBe(`\u{1F680}\u{1F319}.${ALIAS_ZONE}`);
        expect(p.aliasShort).toBe(`\u{1F680}\u{1F319}.${ALIAS_ZONE_SHORT}`);
        expect(p.aliasShortBytes).toBe(utf8Bytes(p.aliasShort));
        // and nothing downstream may branch on which suffix was typed
        expect(parseEmojiName('\u{1F680}\u{1F319}.emj'))
            .toEqual(parseEmojiName('\u{1F680}\u{1F319}.emoji'));
    });

    it('the SUFFIX is case-folded and the LABEL is never touched', async () => {
        // `toLowerCase()` on the whole string would rewrite these two labels and
        // change both their length and their hash. The parser ASCII-folds only
        // the suffix, using a length-preserving replace.
        for (const label of ['\u{2122}\u{FE0F}', '\u{24C2}\u{FE0F}', '\u{1F170}\u{FE0F}']) {
            const viaUpper = toLabel(`${label}.EMOJI`);
            const viaLower = toLabel(`${label}.emoji`);
            expect(viaUpper).toBe(viaLower);
            expect(viaUpper).toBe(foldVs16(label));
            expect(labelHashHex(`${label}.EMOJI`)).toBe(labelHashHex(label));
        }
        console.log('  ™️ Ⓜ️ 🅰️ survive an uppercase suffix untouched');
    });

    it('every refusal carries a typed code a UI can switch on', async () => {
        const cases: Array<[string, string]> = [
            ['', 'empty'],
            ['   ', 'empty'],
            ['foundation.ton', 'foreign_zone'],
            ['durov.t.me', 'foreign_zone'],
            ['a.\u{1F680}.emoji', 'sub_label'],
            ['.emoji', 'label_empty'],
            ['abc', 'label_not_emoji'],
            ['ab.emoji', 'label_not_emoji'],
            ['\u{1F680} \u{1F319}', 'label_not_emoji'],
            ['\u{1F680}\u{1F3FD}', 'skin_tone'],
            ['\u{260E}\u{FE0E}', 'text_presentation'],
            ['\u{1F680}\u{200B}', 'invisible_char'],
            ['\u{1F680}'.repeat(30), 'label_too_long'],
        ];
        for (const [input, code] of cases) {
            expect(tryParseEmojiName(input).ok).toBe(false);
            const e = refusal(input);
            expect(e).toBeInstanceOf(EmojiNameError);
            expect(e!.code).toBe(code);
            expect(e!.message.length).toBeGreaterThan(10);            // it explains itself
            expect(e!.input).toBe(input);
        }
        console.log(`  ${cases.length} refusals, each with a distinct code and human copy`);
    });

    it('the whole frozen namespace parses, and its byte budgets are inside the chain\'s', async () => {
        let ok = 0, tooLong = 0, policyRejected = 0;
        let maxCanonical = 0;
        for (const name of NAMES) {
            const e = refusal(name);
            if (e) {
                if (e.code === 'label_too_long') tooLong++;
                else policyRejected++;
                continue;
            }
            const r = tryParseEmojiName(name) as { ok: true; value: any };
            ok++;
            maxCanonical = Math.max(maxCanonical, r.value.canonicalBytes);
            expect(r.value.labelBytes).toBeLessThanOrEqual(MAX_LABEL_BYTES);
        }
        console.log(`  ${ok}/${NAMES.length} single-emoji names parse; ` +
            `${policyRejected} refused on form, ${tooLong} on length; ` +
            `longest canonical form ${maxCanonical} bytes`);
        expect(ok).toBeGreaterThan(1700);
        // one emoji + ".emojiverse.ton" can never approach 127
        expect(maxCanonical).toBeLessThan(TONAPI_MAX_DOMAIN_BYTES);
    });

    it('a 7-emoji name of the widest legal cluster still fits inside tonapi\'s 127 bytes', async () => {
        // R25-9: MAX_LABEL_BYTES is 110, not 111 — the integrator module was a byte
        // over the chain's own MAX_NAME_BYTES until this round. So the arithmetic is
        // 110 + "." + "emojiverse.ton"(14) = 125, and the margin against tonapi's
        // 127 is now TWO bytes rather than one. The margin still belongs to the
        // SUFFIX: a parent two characters longer silently 400s the longest names.
        const wide = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';  // 🏴󠁧󠁢󠁥󠁮󠁧, 28 bytes
        expect(utf8Bytes(wide)).toBe(28);
        const three = wide.repeat(3);                                    // 84 bytes
        const p = parseEmojiName(three);
        console.log(`  3x subdivision flag: label ${p.labelBytes}B, canonical ${p.canonicalBytes}B, ` +
            `alias ${p.aliasBytes}B`);
        expect(p.labelBytes).toBeLessThanOrEqual(MAX_LABEL_BYTES);
        expect(p.canonicalBytes).toBeLessThanOrEqual(TONAPI_MAX_DOMAIN_BYTES);
        expect(MAX_LABEL_BYTES).toBe(110);                                   // R25-9
        expect(MAX_LABEL_BYTES + 1 + CANONICAL_ZONE.length).toBe(125);
        expect(MAX_LABEL_BYTES + 1 + CANONICAL_ZONE.length)
            .toBeLessThanOrEqual(TONAPI_MAX_DOMAIN_BYTES);
    });
});

// ===========================================================================
describe('O3 — the 48/52-byte trap, enumerated rather than described', () => {

    /**
     * A bounded search for a REGISTRABLE label of exactly `target` UTF-8 bytes.
     * "Registrable" is the whole point: the byte arithmetic allows any length,
     * but the chain caps a name at 7 emoji, so a bucket is only a real hazard if
     * something inside that cap lands in it.
     */
    function labelOfBytes(target: number, maxEmoji = 7): string | null {
        // one representative accepted emoji per distinct byte length
        const byLen = new Map<number, string>();
        for (const n of NAMES) {
            const r = tryParseEmojiName(n);
            if (!r.ok) continue;
            const b = r.value.labelBytes;
            if (!byLen.has(b)) byLen.set(b, r.value.label);
        }
        const lens = [...byLen.keys()].sort((a, b) => b - a);
        const acc: number[] = [];
        const dfs = (remaining: number, depth: number, from: number): boolean => {
            if (remaining === 0) return true;
            if (depth === maxEmoji || remaining < 0) return false;
            for (let i = from; i < lens.length; i++) {
                acc.push(lens[i]);
                if (dfs(remaining - lens[i], depth + 1, i)) return true;
                acc.pop();
            }
            return false;
        };
        if (!dfs(target, 0, 0)) return null;
        const label = acc.map((l) => byLen.get(l)!).join('');
        // the concatenation must survive parsing unchanged, or it is not a name
        const r = tryParseEmojiName(label);
        return r.ok && r.value.labelBytes === target ? r.value.label : null;
    }

    it('the six fatal label lengths, and which of them a 7-emoji name can reach', async () => {
        //   canonical   = label + 15    48 -> label 33    52 -> label 37
        //   alias       = label +  6    48 -> label 42    52 -> label 46
        //   alias_short = label +  4    48 -> label 44    52 -> label 48
        //
        // R23-EMJ added the third row-pair. `.emj` is two bytes shorter than
        // `.emoji`, and two bytes is the whole distance between passing and
        // 400ing here, so it lands on the trap at DIFFERENT label lengths — a
        // gate that checked only the first two forms would let a `.emj` spelling
        // through to an unexplained 400 on any client that sends the typed
        // string (which is what tonapi receives once the alias patch lands).
        const bytesOf: Record<string, (p: ReturnType<typeof parseEmojiName>) => number> = {
            canonical: (p) => p.canonicalBytes,
            alias: (p) => p.aliasBytes,
            alias_short: (p) => p.aliasShortBytes,
        };
        const table: Array<[string, number, number]> = [
            ['canonical', 48, 33], ['canonical', 52, 37],
            ['alias', 48, 42], ['alias', 52, 46],
            ['alias_short', 48, 44], ['alias_short', 52, 48],
        ];
        console.log('\n  form        banned  label bytes  reachable in <=7 emoji?  example');
        const reachable: Record<string, string | null> = {};
        for (const [form, banned, labelBytes] of table) {
            const label = labelOfBytes(labelBytes);
            reachable[`${form}_${banned}`] = label;
            console.log(`  ${form.padEnd(11)} ${String(banned).padStart(6)}  ${String(labelBytes).padStart(11)}` +
                `  ${(label ? 'YES' : 'no ').padStart(23)}  ${label ?? ''}`);
            if (label) {
                const p = parseEmojiName(label);
                expect(bytesOf[form](p)).toBe(banned);
            }
        }
        // At least the canonical buckets must be reachable — those are the ones
        // the client sends on every single call, so a gate that could never fire
        // would be theatre.
        expect(reachable['canonical_48']).toBeTruthy();
        expect(reachable['canonical_52']).toBeTruthy();
    });

    it('a name landing on a banned length is refused CLIENT-SIDE, with the tonapi reason', async () => {
        const cases: Array<[number, string]> = [[33, 'tonapi_length_48'], [37, 'tonapi_length_52']];
        for (const [labelBytes, code] of cases) {
            const label = labelOfBytes(labelBytes);
            expect(label, `no registrable label of ${labelBytes} bytes`).toBeTruthy();
            const c = new TonapiClient({
                minIntervalMs: 0,
                fetchImpl: async () => { throw new Error('the client must not reach the network'); },
            });
            const res = await c.resolveWallet(label!);
            console.log(`  ${label}  label ${labelBytes}B -> canonical ${labelBytes + 15}B -> ` +
                `${res.status} / ${(res as any).code}`);
            expect(res.status).toBe('rejected');
            expect((res as any).code).toBe(code);
            // and the message tells the user what to DO
            expect((res as any).reason).toMatch(/Add or remove one emoji/);
        }
    });

    it('the ALIAS form is gated too, even when the canonical form is fine', async () => {
        // This is the case a client that only checked the canonical form would
        // miss: after the opentonapi alias patch lands, Tonkeeper sends the
        // string the USER typed, and the guards run on that string.
        const label = labelOfBytes(42);
        if (!label) {
            console.log('  no registrable 42-byte label exists inside the 7-emoji cap — ' +
                'the alias_48 bucket is unreachable for a real name, recorded as such');
            return;
        }
        const p = parseEmojiName(label);
        expect(p.aliasBytes).toBe(48);
        expect(p.canonicalBytes).not.toBe(48);
        const c = new TonapiClient({ minIntervalMs: 0, fetchImpl: async () => { throw new Error('x'); } });
        const res = await c.resolveWallet(label);
        console.log(`  ${label}  alias ${p.aliasBytes}B / canonical ${p.canonicalBytes}B -> ` +
            `${res.status} / ${(res as any).code}`);
        expect(res.status).toBe('rejected');
        expect((res as any).code).toBe('tonapi_length_48');
    });

    it('the SHORT alias form is gated on its own bucket, which the other two miss', async () => {
        // R23-EMJ. A 44-byte label is fine as `.emojiverse.ton` (59) and fine as
        // `.emoji` (50) and lands exactly on the banned 48 as `.emj`. It is the
        // proof that `.emj` needed its own gate rather than inheriting one:
        // neither of the other two forms fires here.
        const label = labelOfBytes(44);
        if (!label) {
            console.log('  no registrable 44-byte label exists inside the 7-emoji cap — ' +
                'the alias_short_48 bucket is unreachable for a real name, recorded as such');
            return;
        }
        const p = parseEmojiName(label);
        expect(p.aliasShortBytes).toBe(48);
        expect(p.canonicalBytes).not.toBe(48);
        expect(p.aliasBytes).not.toBe(48);
        const c = new TonapiClient({ minIntervalMs: 0, fetchImpl: async () => { throw new Error('x'); } });
        const res = await c.resolveWallet(label);
        console.log(`  ${label}  .emj ${p.aliasShortBytes}B / .emoji ${p.aliasBytes}B / ` +
            `canonical ${p.canonicalBytes}B -> ${res.status} / ${(res as any).code}`);
        expect(res.status).toBe('rejected');
        expect((res as any).code).toBe('tonapi_length_48');
        // and typing either short spelling gets the same answer, which is the
        // property the alias design owes the user
        expect(await c.resolveWallet(`${label}.emj`)).toEqual(res);
        expect(await c.resolveWallet(`${label}.emoji`)).toEqual(res);
    });

    it('a >127-byte or over-cap name is refused before the request is built', async () => {
        const huge = '\u{1F680}'.repeat(29);        // 116 bytes, 29 emoji
        expect(tryParseEmojiName(huge).ok).toBe(false);
        expect(refusal(huge)!.code).toBe('label_too_long');
        // and the chain's cap is what makes >127 unreachable for a real name:
        expect(MAX_LABEL_BYTES + 1 + CANONICAL_ZONE.length).toBeLessThanOrEqual(TONAPI_MAX_DOMAIN_BYTES);
    });
});

// ===========================================================================
describe('O4 — the three @ton-api/client hazards, measured offline', () => {

    it('HAZARD 1 — Address.parse("") throws, and normaliseAddrNone("") does not', async () => {
        // opentonapi emits next_resolver: "" for addr_none; the SDK routes every
        // `format: address` field through Address.parse (dist/client.js:2556)
        // with no hook in between, so the whole dnsResolve call throws.
        let threw = '';
        try { Address.parse(''); } catch (e: any) { threw = e.message; }
        console.log(`\n  Address.parse("")     -> throws: ${threw}`);
        expect(threw).toContain('Unknown address type');
        expect(normaliseAddrNone('')).toBe(null);
        expect(normaliseAddrNone(undefined)).toBe(null);
        expect(normaliseAddrNone(null)).toBe(null);
        expect(normaliseAddrNone('0:abc')).toBe('0:abc');
    });

    it('HAZARD 2 — a raw `#` name is silently sent to the WRONG path; encoding fixes it', async () => {
        // `#` U+0023 is a legal keycap base. The SDK interpolates the name into
        // the path unencoded (dist/client.js:3757).
        const name = `\u{0023}\u{FE0F}\u{20E3}.${CANONICAL_ZONE}`;      // #️⃣.emojiverse.ton
        const raw = new URL(`https://tonapi.io/v2/dns/${name}/resolve`);
        console.log(`  raw   pathname -> ${JSON.stringify(raw.pathname)}`);
        console.log(`  raw   hash     -> ${JSON.stringify(raw.hash)}`);
        expect(raw.pathname).toBe('/v2/dns/');           // the name became a fragment
        expect(raw.hash).not.toBe('');

        const fixed = new URL(`https://tonapi.io/v2/dns/${toPathSegment(name)}/resolve`);
        console.log(`  enc   pathname -> ${JSON.stringify(fixed.pathname)}`);
        expect(fixed.pathname).toBe(`/v2/dns/${encodeURIComponent(name)}/resolve`);
        expect(decodeURIComponent(fixed.pathname)).toBe(`/v2/dns/${name}/resolve`);
    });

    it('HAZARD 2b — the client actually encodes, on a real (mocked) request', async () => {
        let seen = '';
        const c = new TonapiClient({
            minIntervalMs: 0,
            fetchImpl: async (u: any) => {
                seen = String(u);
                return new Response(JSON.stringify({ sites: [] }), { status: 200 });
            },
        });
        await c.resolveWallet('\u{0023}\u{FE0F}\u{20E3}');
        console.log(`  client requested -> ${seen}`);
        expect(seen).toContain('%23');
        expect(new URL(seen).hash).toBe('');
    });

    it('HAZARD 3 — the surfaced item carries a hex label hash, never an index', async () => {
        const item = {
            address: '0:aa', index: 12345, verified: true, trust: 'graylist',
            collection: { address: '0:cc' },
        };
        const c = new TonapiClient({
            minIntervalMs: 0, collection: '0:cc',
            itemAddressOf: () => '0:aa',
            fetchImpl: async () => new Response(JSON.stringify(item), { status: 200 }),
        });
        const r = await c.getItem('\u{1F680}\u{1F319}');
        expect(r.status).toBe('ok');
        if (r.status === 'ok') {
            expect((r.value as any).index).toBeUndefined();
            expect(r.value.labelHashHex).toBe(labelHashHex('\u{1F680}\u{1F319}'));
            expect(r.value.indexIsLossyUseLabelHash).toBe(true);
        }
        console.log(`  EmojiNftItem exposes labelHashHex and no index field`);
    });
});

// ===========================================================================
describe('O5 — the client models "not indexed" separately from "does not exist"', () => {

    const mk = (handler: (url: string, init?: any) => Response) => new TonapiClient({
        minIntervalMs: 0, collection: '0:cc', itemAddressOf: () => '0:aa',
        fetchImpl: async (u: any, i?: any) => handler(String(u), i),
    });

    it('.emoji is transparently rewritten, so the short form works with NO patch anywhere', async () => {
        let seen = '';
        const c = mk((u) => { seen = u; return new Response(JSON.stringify({ sites: [] }), { status: 200 }); });
        await c.resolveWallet('\u{1F680}\u{1F319}.emoji');
        console.log(`\n  asked for ".emoji", sent -> ${decodeURIComponent(new URL(seen).pathname)}`);
        expect(decodeURIComponent(new URL(seen).pathname))
            .toBe(`/v2/dns/\u{1F680}\u{1F319}.${CANONICAL_ZONE}/resolve`);
        expect(seen).not.toContain('.emoji/');
    });

    it('a DNS 404 is not_resolved; an NFT 404 is not_indexed', async () => {
        const dns404 = mk(() => new Response('not found', { status: 404 }));
        const a = await dns404.resolveWallet('\u{1F680}\u{1F319}');
        expect(a.status).toBe('not_resolved');

        const nft404 = mk(() => new Response('not found', { status: 404 }));
        const b = await nft404.getItem('\u{1F680}\u{1F319}');
        expect(b.status).toBe('not_indexed');
        if (b.status === 'not_indexed') expect(b.detail).toContain('chain is authoritative');
        console.log(`  DNS 404 -> ${a.status}     NFT 404 -> ${b.status}`);
    });

    it('a resolved name with no wallet record is not_resolved, not an empty address', async () => {
        const c = mk(() => new Response(JSON.stringify({ sites: [], next_resolver: '' }), { status: 200 }));
        const r = await c.resolveWallet('\u{1F680}\u{1F319}');
        expect(r.status).toBe('not_resolved');
        // …but resolveRecords keeps the distinction a management screen needs
        const rec = await c.resolveRecords('\u{1F680}\u{1F319}');
        expect(rec.status).toBe('ok');
        if (rec.status === 'ok') {
            expect(rec.value.wallet).toBe(null);
            expect(rec.value.nextResolver).toBe(null);    // "" normalised, not thrown on
        }
        console.log(`  no wallet record: resolveWallet -> not_resolved, resolveRecords -> ok/wallet:null`);
    });

    it('an item from a FOREIGN collection is rejected, not returned under our name', async () => {
        const c = mk(() => new Response(JSON.stringify({
            address: '0:aa', index: 1, verified: true, collection: { address: '0:ff' },
        }), { status: 200 }));
        const r = await c.getItem('\u{1F680}\u{1F319}');
        expect(r.status).toBe('rejected');
        if (r.status === 'rejected') expect(r.code).toBe('foreign_collection');
    });

    it('backresolve reports `unsupported` while the DomainSuffixes patch is unmerged', async () => {
        const c = mk(() => new Response(JSON.stringify({ domains: [] }), { status: 200 }));
        const r = await c.backresolve('0:deadbeef');
        expect(r.status).toBe('unsupported');
        if (r.status === 'unsupported') expect(r.needs).toContain('DomainSuffixes');
        // once it IS merged, an empty list means what it says
        const r2 = await c.backresolve('0:deadbeef', { suffixPatchMerged: true });
        expect(r2.status).toBe('ok');
        console.log(`  backresolve: [] -> ${r.status} (pre-patch) / ${r2.status} (post-patch)`);
    });

    it('a 5xx is upstream_error and retryable; a 400 is not', async () => {
        const five = mk(() => new Response('boom', { status: 503 }));
        const r5 = await five.resolveWallet('\u{1F680}\u{1F319}');
        expect(r5.status).toBe('upstream_error');
        if (r5.status === 'upstream_error') expect(r5.retryable).toBe(true);

        const four = mk(() => new Response('nope', { status: 400 }));
        const r4 = await four.resolveWallet('\u{1F680}\u{1F319}');
        expect(r4.status).toBe('upstream_error');
        if (r4.status === 'upstream_error') {
            expect(r4.retryable).toBe(false);
            expect(r4.detail).toContain('gated client-side');
        }

        // and the 500 message names the one contract shape that causes it
        const five00 = mk(() => new Response('x', { status: 500 }));
        const r0 = await five00.resolveWallet('\u{1F680}\u{1F319}');
        if (r0.status === 'upstream_error') expect(r0.detail).toContain('EMPTY cell');
    });
});

// ===========================================================================
describe('O6 — bulk: one request, results aligned to the input by index', () => {

    it('POST /v2/nfts/_bulk with account_ids, and every requested name gets an answer', async () => {
        let body: any = null, calls = 0, path = '';
        const names = ['\u{1F680}\u{1F319}', '\u{1F680}\u{1F41B}', 'not-a-name', '\u{2B50}\u{1F680}'];
        const addrFor = (h: bigint) => `0:${h.toString(16).slice(0, 8)}`;
        const c = new TonapiClient({
            minIntervalMs: 0, collection: '0:cc', itemAddressOf: addrFor,
            fetchImpl: async (u: any, init?: any) => {
                calls++; path = new URL(String(u)).pathname; body = JSON.parse(init.body);
                // answer for the FIRST requested address only, so the "absent
                // from the response" branch is exercised too
                return new Response(JSON.stringify({
                    nft_items: [{
                        address: body.account_ids[0], index: 7, verified: true,
                        collection: { address: '0:cc' }, trust: 'graylist',
                    }],
                }), { status: 200 });
            },
        });

        const out = await c.getItemsBulk(names);
        console.log(`\n  ${names.length} names -> ${calls} HTTP call(s) to ${path}`);
        console.log(`  request body key: ${Object.keys(body).join(',')} (must be account_ids, not accountIds)`);
        expect(calls).toBe(1);
        expect(path).toBe('/v2/nfts/_bulk');
        expect(Object.keys(body)).toEqual(['account_ids']);
        expect(body.account_ids.length).toBe(3);          // the bad name never left the process

        expect(out.length).toBe(names.length);
        expect(out[0].status).toBe('ok');
        expect(out[1].status).toBe('not_indexed');
        expect(out[2].status).toBe('rejected');           // 'not-a-name'
        expect(out[3].status).toBe('not_indexed');
        if (out[0].status === 'ok') {
            expect(out[0].value.labelHashHex).toBe(labelHashHex(names[0]));
        }
        console.log(`  statuses: ${out.map((o) => o.status).join(', ')}  (aligned to the input order)`);
    });

    it('the free tier is paced client-side rather than discovered as a 429', async () => {
        const c = new TonapiClient({ fetchImpl: async () => new Response('{}', { status: 200 }) });
        // 1 request / 4 s is the documented free-tier rate; a key raises it.
        expect(FREE_TIER_INTERVAL_MS).toBe(4000);
        const keyed = new TonapiClient({ apiKey: 'x', fetchImpl: async () => new Response('{}', { status: 200 }) });
        const t0 = Date.now();
        await Promise.all([keyed.resolveWallet('\u{1F680}'), keyed.resolveWallet('\u{2B50}')]);
        const dt = Date.now() - t0;
        console.log(`  two paced requests with a key: ${dt} ms (interval 100 ms)`);
        expect(dt).toBeGreaterThanOrEqual(90);
        expect(dt).toBeLessThan(3000);
    });
});

// ===========================================================================
describe('O7 — UTS-46: the hostname-pipeline predicate reproduces the measurement', () => {

    it('reproduces R17-14\'s 1,365 survivors, and explains every disagreement', async () => {
        let keep = 0, vsOnly = 0, folded = 0, rejZwj = 0, rejOther = 0;
        const disagree: Array<{ cp: string; icu: string; pred: string }> = [];
        for (const raw of NAMES) {
            const l = foldVs16(raw);
            const ascii = domainToASCII(`${l}.${CANONICAL_ZONE}`);
            let icu: string;
            if (ascii === '') icu = l.includes('‍') ? 'rejZwj' : 'rejOther';
            else {
                const back = domainToUnicode(ascii);
                if (back === `${l}.${CANONICAL_ZONE}`) icu = 'keep';
                else if (back.replace(/️/gu, '') === `${l}.${CANONICAL_ZONE}`.replace(/️/gu, '')) icu = 'vsOnly';
                else icu = 'folded';
            }
            ({ keep: () => keep++, vsOnly: () => vsOnly++, folded: () => folded++,
               rejZwj: () => rejZwj++, rejOther: () => rejOther++ }[icu])();
            const pred = hostnamePipelineRisk(l);
            if ((pred === 'safe') !== (icu === 'keep')) {
                disagree.push({ cp: [...l].map((c) => c.codePointAt(0)!.toString(16)).join(' '), icu, pred });
            }
        }
        console.log(`\n  ICU UTS-46 over ${NAMES.length} frozen sequences:`);
        console.log(`    keep ${keep}  vsOnly ${vsOnly}  folded ${folded}  rejZwj ${rejZwj}  rejOther ${rejOther}`);
        console.log(`  predicate disagreements: ${disagree.length}`);

        // R17-14 measured `keep: 1365` and this reproduces it exactly.
        expect(keep).toBe(1365);
        expect(rejZwj).toBe(248);

        // EVERY disagreement must be an emoji this ICU BUILD does not know yet —
        // a moving target we deliberately do not encode as permanent damage.
        for (const d of disagree) {
            expect(d.icu).toBe('rejOther');
            expect(d.pred).toBe('safe');
        }
        console.log(`  all ${disagree.length} are ICU-version artefacts (unassigned in this build), ` +
            `not properties of UTS-46`);
    });

    it('the thirteen NFKC-folded emoji are exactly the ones the module lists', async () => {
        const found: string[] = [];
        for (const raw of NAMES) {
            const l = foldVs16(raw);
            if (l.includes('️') || l.includes('‍') || /[#*]/.test(l)) continue;
            if (/[\u{E0020}-\u{E007F}]/u.test(l)) continue;
            const ascii = domainToASCII(`${l}.${CANONICAL_ZONE}`);
            if (ascii === '') continue;
            if (domainToUnicode(ascii) !== `${l}.${CANONICAL_ZONE}`) found.push(l);
        }
        console.log(`  NFKC-folded: ${found.join(' ')}`);
        expect(found.sort()).toEqual([...NFKC_FOLDED_EMOJI].sort());
        for (const e of NFKC_FOLDED_EMOJI) expect(hostnamePipelineRisk(e)).toBe('nfkc_folded');
    });

    it('the risk classes are the ones a UI can act on', async () => {
        expect(hostnamePipelineRisk('\u{1F680}\u{1F319}')).toBe('safe');
        expect(hostnamePipelineRisk('\u{260E}\u{FE0F}')).toBe('vs16_stripped');
        expect(hostnamePipelineRisk('\u{1F344}\u{200D}\u{1F7EB}')).toBe('zwj_rejected');
        expect(hostnamePipelineRisk('\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'))
            .toBe('std3_rejected');
        expect(survivesHostnamePipeline('\u{1F680}')).toBe(true);
        // and parseEmojiName surfaces it without refusing the name
        const p = parseEmojiName('\u{260E}\u{FE0F}\u{1F680}');
        expect(p.hostnameSafe).toBe(false);
        expect(p.hostnameRisk).toBe('vs16_stripped');
    });
});

// ===========================================================================
describe('O8 — the artifacts stay in sync with the code and the contracts', () => {

    it('all three published suffix lists are the same list', async () => {
        // THE DRIFT THIS PIN EXISTS TO STOP ALREADY HAPPENED. Before R23-EMJ,
        // `integration/emojiZone.ts` shipped `['emoji']` while
        // `integration/tonapi/zoneDescriptor.ts` shipped
        // `['emoji', 'emojiverse.ton']` — two published descriptors for one
        // zone, disagreeing about which names a wallet will even attempt, and
        // nothing compared them. Whichever file a reviewer copied decided
        // whether `🚀🌙.emojiverse.ton` resolved in their client at all.
        //
        // `ZONE_SUFFIXES` in emojiNames.ts is the source of truth. emojiZone.ts
        // deliberately does not import it (it is the single self-contained file
        // handed to an integrator), so the equality is asserted here instead.
        expect([...ZONE_SUFFIXES]).toEqual([ALIAS_ZONE_SHORT, ALIAS_ZONE, CANONICAL_ZONE]);
        expect([...EMOJI_DNS_ZONE.suffixes]).toEqual([...ZONE_SUFFIXES]);
        expect([...EMOJI_ZONE.suffixes]).toEqual([...ZONE_SUFFIXES]);
        // Shortest-first, because MyTonWallet's `getDnsDomainZone` iterates the
        // array in REVERSE so the longest suffix wins a tie.
        expect([...ZONE_SUFFIXES].sort((a, b) => a.length - b.length)).toEqual([...ZONE_SUFFIXES]);
        console.log(`  one list, three artifacts: [${ZONE_SUFFIXES.join(', ')}]`);
    });

    it('the MyTonWallet paste block matches the runtime descriptor field for field', async () => {
        const text = renderMyTonWalletEntry();
        console.log(`\n${text}`);
        // Derived from the descriptor, not typed out: the block a reviewer
        // pastes and the object CI checks must be the same list by construction.
        expect(text).toContain(
            `suffixes: [${EMOJI_DNS_ZONE.suffixes.map((s) => `'${s}'`).join(', ')}]`);
        expect(text).toContain(`collectionName: '${EMOJI_DNS_ZONE.collectionName}'`);
        expect(text).toContain(`isUnofficial: ${EMOJI_DNS_ZONE.isUnofficial}`);
        expect(text).toContain(`isRenewable: ${EMOJI_DNS_ZONE.isRenewable}`);
        expect(text).toContain(`isLinkable: ${EMOJI_DNS_ZONE.isLinkable}`);
        expect(text).toContain(`isTelemint: ${EMOJI_DNS_ZONE.isTelemint}`);
        expect(text).toContain(`resolver: '${EMOJI_DNS_ZONE.resolver}'`);
        // the template's regex must be the SAME regex, not a lookalike
        const m = /baseFormat: (\/.*\/u),/.exec(text);
        expect(m).toBeTruthy();
        expect(m![1]).toBe(EMOJI_BASE_FORMAT.toString());
    });

    it('isLinkable MUST be true: R20-3 shipped the change_dns_record alias', async () => {
        // INVERTED. This asserted `isLinkable: false` and grepped the contracts
        // for the ABSENCE of 0x4eb1f0f9, on the reasoning that "shipping
        // isLinkable: true would put a button in the wallet that takes the
        // user's gas and fails".
        //
        // R19/T3 then measured what `false` costs and what the alternative was
        // costing already: with no `change_dns_record` arm, a "link this domain
        // to my wallet" from ANY TEP-81 client fell through to the unknown-op
        // arm, which refunds at exit 0 — silently accepted, nothing written, no
        // error the wallet can show. `false` removed the button in MyTonWallet
        // and left the silent no-op reachable from everywhere else.
        //
        // R20-3 shipped the alias onto the SAME write path as `SetRecord` (one
        // function, so the guards and the rent charge cannot diverge), so the
        // button now works. The two artifacts must move together with the
        // contract, which is what this pin is for.
        expect(readFileSync(repo('contracts/emoji_nft_item.tolk'), 'utf-8')).toContain('4eb1f0f9');
        expect(EMOJI_DNS_ZONE.isLinkable).toBe(true);
        console.log(`  0x4eb1f0f9 present in the item -> isLinkable: true`);
    });

    it('baseFormat accepts the whole frozen namespace and rejects the obvious non-names', async () => {
        const rejected = NAMES.filter((n) => !EMOJI_BASE_FORMAT.test(foldVs16(n)));
        console.log(`  baseFormat rejects ${rejected.length}/${NAMES.length} frozen sequences`);
        expect(rejected).toEqual([]);
        for (const bad of ['', 'foo', 'foo.bar', 'a1', '   ', 'EQC123', '../etc/passwd']) {
            expect(EMOJI_BASE_FORMAT.test(bad)).toBe(false);
        }
    });

    it('the zone address is still the deploy placeholder, and the code says so loudly', async () => {
        // Not a failure — a reminder. When this flips, the outreach can start.
        console.log(`  isZoneDeployed() = ${isZoneDeployed()}  (resolver = ${EMOJI_DNS_ZONE.resolver})`);
        expect(typeof isZoneDeployed()).toBe('boolean');
        if (!isZoneDeployed()) {
            const c = new TonapiClient({ minIntervalMs: 0, itemAddressOf: () => '0:aa',
                fetchImpl: async () => { throw new Error('must not be called'); } });
            const r = await c.getItem('\u{1F680}\u{1F319}');
            expect(r.status).toBe('rejected');
            if (r.status === 'rejected') expect(r.code).toBe('not_deployed');
        }
    });

    it('every opcode in the ABI schema exists in contracts/ with a matching field count', async () => {
        const xml = readFileSync(repo('integration/tonapi/patches/tongo-abi-emojiverse.xml'), 'utf-8');
        const sources = ['emoji_registrar_v4', 'emoji_nft_item', 'emoji_nft_collection']
            .map((f) => readFileSync(repo(`contracts/${f}.tolk`), 'utf-8')).join('\n');

        // A line-walker rather than one big regex: the contracts mix single-line
        // (`struct (0x…) X { queryId: uint64 }`) and multi-line declarations, and
        // a lazy `[\s\S]*?^\}` lets a single-line struct swallow the three that
        // follow it. That is exactly how 0x61b4dd35 went missing the first time.
        const onChain = new Map<string, { name: string; fields: number; residue: boolean }[]>();
        const lines = sources.split('\n');
        for (let i = 0; i < lines.length; i++) {
            const open = /^struct \((0x[0-9a-f]{8})\) (\w+) \{(.*)$/.exec(lines[i]);
            if (!open) continue;
            const [, op, name, rest] = open;
            let fields = 0;
            // R27. A `RemainingBitsAndRefs` tail is a ZERO-BIT RESIDUE, not a wire
            // field, and its REF COUNT is a discriminator. `ChangeDnsRecord`
            // (0x4eb1f0f9) is op+queryId+key = 352 bits with the ref's presence
            // deciding set-vs-delete, so the ABI must declare TWO constructors
            // under one tag — `…change_dns_record` with `value:^Cell` and
            // `…delete_dns_record` without. The delete form legitimately carries
            // one field fewer than the struct. Collapsing them into a single
            // `(Maybe ^Cell)` would be 353 bits and would fail to decode every
            // message any real wallet sends, so the ABI is right and this walker
            // was the thing that could not express it.
            let residue = false;
            if (rest.includes('}')) {
                fields = rest.split('}')[0].split(',').filter((t) => /\w+\s*:/.test(t)).length;
                residue = /:\s*RemainingBitsAndRefs\b/.test(rest);
            } else {
                for (let j = i + 1; j < lines.length && !/^\}/.test(lines[j]); j++) {
                    const body = lines[j].split('//')[0].trim();
                    if (/^\w+\s*:/.test(body)) fields++;
                    if (/:\s*RemainingBitsAndRefs\b/.test(body)) residue = true;
                }
            }
            const key = op.toLowerCase();
            onChain.set(key, [...(onChain.get(key) ?? []), { name, fields, residue }]);
        }
        console.log(`\n  contracts declare ${onChain.size} distinct opcodes`);

        const rows: string[] = [];
        let checked = 0;
        for (const m of xml.matchAll(
            /<internal name="(\w+)"[^>]*>\s*(\w+)#([0-9a-f]{8})([\s\S]*?)=\s*InternalMsgBody;/g)) {
            const [, iname, , op, body] = m;
            const fields = (body.match(/\b[a-z_][a-z0-9_]*:/g) ?? []).length;
            const declared = onChain.get(`0x${op}`);
            rows.push(`  ${iname.padEnd(32)} 0x${op}  xml ${String(fields).padStart(2)}  contract ` +
                (declared ? declared.map((d) => `${d.name}(${d.fields})`).join(' / ') : 'MISSING'));
            expect(declared, `${iname} 0x${op} is not declared in contracts/`).toBeTruthy();
            const allowed = declared!.flatMap((d) => (d.residue ? [d.fields, d.fields - 1] : [d.fields]));
            expect(allowed, `${iname} 0x${op} field count`).toContain(fields);
            checked++;
        }
        console.log(rows.join('\n'));
        console.log(`\n  ${checked} ABI messages cross-checked against contracts/*.tolk`);
        expect(checked).toBeGreaterThanOrEqual(25);
    });

    it('the opentonapi patch applies to the upstream files it claims to patch', async () => {
        const patch = readFileSync(repo('integration/tonapi/patches/opentonapi-zone-alias.patch'), 'utf-8');
        expect(patch).toContain('--- a/pkg/references/dns.go');
        expect(patch).toContain('--- a/pkg/api/dns_handlers.go');
        expect(patch).toContain('+++ b/pkg/references/dns_test.go');
        // the security property must be stated, not implied
        expect(patch).toContain('CANNOT POINT THE RESOLVER AT AN ARBITRARY CONTRACT');
        // the rewrite must land AFTER the length guards, or the guards can be bypassed
        const iSei = patch.indexOf('sei1[a-z0-9]{38}');
        const iAlias = patch.indexOf('references.ResolveZoneAlias(params.DomainName)');
        expect(iSei).toBeGreaterThan(-1);
        expect(iAlias).toBeGreaterThan(iSei);
        // EVERY alias this module accepts must be in the Go table, or the two
        // halves of the same claim disagree: we would be telling users `.emj`
        // works and shipping a patch that 404s it. `ZoneAliases` is
        // `map[string]string`, so both fit — unlike `DomainSuffixes`, which is
        // keyed by AccountID and can hold exactly one display suffix.
        for (const alias of ALIAS_ZONES) {
            expect(patch, `ZoneAliases must carry "${alias}"`)
                .toContain(`+\t"${alias}": "${CANONICAL_ZONE}",`);
        }
        console.log(`  patch: alias rewrite is placed after the 48/52/127/sei1 guards; ` +
            `ZoneAliases carries ${ALIAS_ZONES.map((a) => `.${a}`).join(' and ')}`);
    });
});
