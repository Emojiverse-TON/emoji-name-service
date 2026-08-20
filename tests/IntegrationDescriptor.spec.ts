// IntegrationDescriptor.spec.ts — PINS THE PUBLISHED ZONE DESCRIPTOR.
//
// integration/emojiZone.ts is the file we hand to a wallet or indexer team. The
// regex in it is the one thing they copy into their own config and then never
// look at again. If it stops covering the namespace — because the emoji table
// was regenerated, or because someone "tidied" the character class — a user's
// name silently stops resolving in that wallet, and nothing else in this repo
// would notice.
//
// So: the descriptor is checked against the FROZEN TABLE on every CI run.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { BASE_FORMAT, EMOJI_ZONE, PARENTS, CATEGORIES, matchEmojiZone, TONAPI_MAX_DOMAIN_BYTES } from '../integration/emojiZone';
import { normalizeEmojiName, MAX_EMOJI_COUNT, MAX_NAME_BYTES } from '../wrappers/normalization';
import { CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';

const table = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
const fromCps = (s: string) =>
    s.split('-').map(h => String.fromCodePoint(parseInt(h, 16))).join('');
const SEQUENCES: string[] = table.sequences.map(fromCps);
const CODEPOINTS: string[] = table.codepoints.map((c: string) =>
    String.fromCodePoint(parseInt(c.replace(/^U\+/, ''), 16)));

describe('the published baseFormat covers the whole namespace', () => {
    it('accepts every canonical sequence in the frozen table', () => {
        const missed = SEQUENCES.filter(s => !BASE_FORMAT.test(s));
        expect(missed.map(m => [...m].map(c => 'U+' + c.codePointAt(0)!.toString(16)).join('+')))
            .toEqual([]);
        expect(SEQUENCES.length).toBeGreaterThan(700);
    });

    it('accepts every allowed code point in the frozen table', () => {
        const missed = CODEPOINTS.filter(c => !BASE_FORMAT.test(c));
        expect(missed).toEqual([]);
        expect(CODEPOINTS.length).toBeGreaterThan(1300);
    });

    it('accepts real multi-emoji names up to the emoji cap', () => {
        const names = ['\u{1F680}\u{1F319}', '❤️❤️❤️',
            '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}',
            '\u{1F1EC}\u{1F1E7}\u{1F1EC}\u{1F1E7}', '#️⃣#️⃣'];
        for (const n of names) {
            expect(BASE_FORMAT.test(n), `${n} must pass the pre-filter`).toBe(true);
            expect((normalizeEmojiName(n) as any).ok, `${n} must also be a real name`).toBe(true);
        }
        // the longest thing the chain will accept still passes the pre-filter
        const longest = '\u{1F680}'.repeat(MAX_EMOJI_COUNT);
        expect(BASE_FORMAT.test(longest)).toBe(true);
    });

    it('rejects things that cannot be names, so a wallet does not waste a round-trip', () => {
        const reject = ['', 'alice', 'foo.ton', 'durov', 'a b', 'test123', 'xxxxx',
            'a\u{1F680}', '\u{1F680}.\u{1F319}', ' ', 'ПРИ', '日本',
            '\u{1F680}\u{1F3FD}'];           // skin tone — not registrable
        for (const r of reject) expect(BASE_FORMAT.test(r), `${JSON.stringify(r)}`).toBe(false);
    });

    it('bounds the label above the chain cap, so the chain stays the authority', () => {
        // With the /u flag the quantifier counts CODE POINTS, not UTF-16 units.
        // The widest legal cluster is a subdivision flag: 7 code points.
        const widest = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
        expect([...widest]).toHaveLength(7);
        // 7 clusters is the chain's cap, so the pre-filter must not be the thing
        // that rejects it — even where the chain will, for byte length.
        expect(BASE_FORMAT.test(widest.repeat(7))).toBe(true);
        expect([...widest.repeat(7)].length).toBeLessThanOrEqual(80);
        // but it does stop obvious garbage before an RPC is spent
        expect(BASE_FORMAT.test('\u{1F680}'.repeat(100))).toBe(false);
    });

    it('is permissive rather than strict where the two disagree', () => {
        // A pre-filter that rejects a real name is a silent outage; one that
        // accepts a non-name costs one RPC. This asserts we chose the cheap
        // failure: everything the chain accepts, the regex accepts.
        let chainOk = 0, regexOk = 0;
        for (const s of SEQUENCES.slice(0, 200)) {
            if ((normalizeEmojiName(s) as any).ok) { chainOk++; if (BASE_FORMAT.test(s)) regexOk++; }
        }
        expect(chainOk).toBeGreaterThan(0);
        expect(regexOk).toBe(chainOk);
    });
});

describe('the descriptor itself', () => {
    it('names the wallet category the same way the resolver does', () => {
        expect(BigInt('0x' + CATEGORIES.wallet)).toBe(CATEGORY_WALLET);
    });

    it('lists emoji.ton as a PLANNED parent, not a live one', () => {
        const planned = PARENTS.filter(p => p.status === 'planned').map(p => p.fqdnSuffix);
        const live = PARENTS.filter(p => p.status === 'launch').map(p => p.fqdnSuffix);
        expect(live).toContain('emojiverse.ton');
        expect(planned).toContain('emoji.ton');
    });

    it('matches typed names under every parent, live or planned', () => {
        // R25-10 added `label`. For a name whose codepoints are all
        // Emoji_Presentation — 🚀🌙 — it equals `base`, which is why this
        // fixture could never have caught the divergence. The next test uses
        // one that can.
        const P = { base: '\u{1F680}\u{1F319}', label: '\u{1F680}\u{1F319}' };
        expect(matchEmojiZone('\u{1F680}\u{1F319}.emoji'))
            .toEqual({ ...P, suffix: 'emoji' });
        expect(matchEmojiZone('\u{1F680}\u{1F319}.emojiverse.ton'))
            .toEqual({ ...P, suffix: 'emojiverse.ton' });
        // R26-I4. WAS `.toEqual({ ...P, suffix: 'emoji.ton' })`.
        //
        // `emoji.ton` is a PLANNED parent a third party owns. It is in none of the
        // three published suffix lists, and `emojiNames.parseEmojiName` has always
        // answered `foreign_zone` for it — so the kit shipped two files that gave
        // different answers for the same user input, which is the exact class
        // R25-10 was about. `matchEmojiZone` no longer splices PARENTS into its
        // candidate set: PARENTS is on-chain wiring, not a parser input.
        expect(matchEmojiZone('\u{1F680}\u{1F319}.emoji.ton')).toBeUndefined();
        expect(matchEmojiZone('alice.ton')).toBeUndefined();
        expect(matchEmojiZone('\u{1F680}\u{1F319}')).toBeUndefined();   // no suffix
    });

    it('R26-I1: the suffix match is case-insensitive; the label is not case-folded', () => {
        // TEP-81: "TON apps and services convert all domains to lowercase before
        // performing a TON DNS lookup in order to obtain case-insensitivity."
        // `emojiNames.ts` did (asciiLower); `emojiZone.ts` did not — its local was
        // NAMED `lower` and only trimmed. iOS auto-capitalises and address-bar/QR
        // paths upper-case, so `🚀🌙.EMJ` was an ordinary user path that the
        // drop-in refused and the tonapi path resolved. Folding is ASCII-only on
        // purpose: `toLowerCase()` over the whole string can alter the label.
        for (const s of ['emj', 'emoji', 'emojiverse.ton']) {
            for (const v of [s, s.toUpperCase(), s[0].toUpperCase() + s.slice(1)]) {
                expect(matchEmojiZone(`\u{1F680}\u{1F319}.${v}`), v).toEqual({
                    base: '\u{1F680}\u{1F319}', label: '\u{1F680}\u{1F319}', suffix: s,
                });
            }
        }
    });

    it('R26-I3: a label that folds to empty is refused, not handed back to be hashed', () => {
        // BASE_FORMAT admits a bare U+FE0F; canonicalLabel strips it; the result
        // was `label: ''`, which a client hashes to sha256("") = e3b0c442… and
        // turns into a well-formed item address for the empty name.
        for (const i of ['\u{FE0F}.emj', '\u{FE0F}\u{FE0F}.emoji', '\u{FE0F}.emojiverse.ton']) {
            expect(matchEmojiZone(i), JSON.stringify(i)).toBeUndefined();
        }
    });

    // R25-10. THE DESCRIPTOR MUST AGREE WITH THE NORMALIZER ON THE LABEL.
    //
    // `matchEmojiZone` used to return only the TYPED base, while
    // integration/tonapi/emojiNames.ts folded VS-16 — two helpers in one kit,
    // two different labels, two different nameHashes, two different item
    // addresses. And because the collection router resolves ANY label, the
    // wrong one yields a well-formed address that is not a wallet rather than
    // an honest "not found".
    //
    // This file is where the descriptor is pinned to the frozen table, so this
    // is where the agreement belongs. audit/round25/L10 runs the same
    // comparison across all 2,055 units; this is the fast guard in the main
    // suite.
    it('R25-10: label is the CANONICAL form and matches normalizeEmojiName', () => {
        const hex = (s: string) => [...s].map(c => c.codePointAt(0)!.toString(16)).join(' ');
        // ❤ typed WITHOUT the variation selector — the whole population that broke.
        const m = matchEmojiZone('\u{2764}.emoji')!;
        expect(hex(m.base)).toBe('2764');          // what the user typed, echoed back
        expect(hex(m.label)).toBe('2764 fe0f');    // what the chain stores, and what you hash
        expect(m.label).toBe(normalizeEmojiName('\u{2764}').canonical);

        // and it is idempotent, so an already-canonical input survives
        const already = matchEmojiZone('\u{2764}\u{FE0F}.emoji')!;
        expect(already.label).toBe(m.label);
    });

    it('flags itself as unofficial while the root does not serve .emoji', () => {
        // Flipping this to false is a claim that config #4 answers for `emoji`.
        // MainnetDnsChain.spec.ts asserts it does not.
        expect(EMOJI_ZONE.isUnofficial).toBe(true);
        expect(EMOJI_ZONE.isTelemint).toBe(false);
    });

    it('every parent suffix keeps the longest legal name inside tonapi\'s 127-byte cap', () => {
        // opentonapi: `if len(params.DomainName) > 127` — Go len() is BYTES.
        // A parent suffix one character too long silently 400s the longest names
        // at tonapi, which is Tonkeeper on every platform.
        for (const p of PARENTS) {
            const worst = MAX_NAME_BYTES + 1 + Buffer.byteLength(p.fqdnSuffix, 'utf8');
            expect(worst, `${p.fqdnSuffix}: longest name would be ${worst} bytes`)
                .toBeLessThanOrEqual(TONAPI_MAX_DOMAIN_BYTES);
        }
        // and the bare zone form, for when .emoji is served natively
        for (const s of EMOJI_ZONE.suffixes) {
            expect(MAX_NAME_BYTES + 1 + Buffer.byteLength(s, 'utf8'))
                .toBeLessThanOrEqual(TONAPI_MAX_DOMAIN_BYTES);
        }
    });

    it('ships isLinkable=true, now that the item accepts change_dns_record (R20-3)', () => {
        // MyTonWallet's "link this domain" sends op 0x4eb1f0f9 to the NFT ITEM.
        // This asserted `false` and called itself "the reminder to flip both
        // together, never one" — so here is the flip, and here is why.
        //
        // R19/T3 measured what `false` was actually buying. With no
        // `change_dns_record` arm the op fell through to the item's unknown-op
        // handler, which REFUNDS AT EXIT 0 — so a link attempt from any TEP-81
        // client was silently accepted and wrote nothing. `false` removed one
        // button in one wallet and left the silent no-op reachable everywhere
        // else. R20-3 put the alias on the SAME write path as `SetRecord` and
        // R20-5 moved the record rent to the mint so it lands at MyTonWallet's
        // hardcoded 0.015. Measured in audit/round20/wallets/W1_acceptance.
        expect(EMOJI_ZONE.isLinkable).toBe(true);
        // the contract half of the pair, so the two still cannot move apart
        expect(readFileSync('contracts/emoji_nft_item.tolk', 'utf-8')).toContain('0x4eb1f0f9');
    });
});
