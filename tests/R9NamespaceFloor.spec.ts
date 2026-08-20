import { announceMinterBody } from '../wrappers/EmojiNft';
// R9NamespaceFloor.spec.ts — R9-2. THE CHAIN NOW REQUIRES EMOJI.
//
// ============================================================================
// THE FINDING
// ============================================================================
// `assertCanonicalName` proved the raw bytes against `nameHash`, validated UTF-8,
// refused skin tones, refused 38 confusable variants and segmented the tier — and
// never once asked whether a codepoint was an emoji. Any codepoint below 0x80
// decoded cleanly, opened a unit and was counted. Measured on the pre-fix build
// (scripts/_asciiname.ts), with a valid attestation over each:
//
//     "emoji"    exit 0, minted, RESOLVED   <- this project's own zone label
//     "paypal"   exit 0, minted, RESOLVED
//     "binance"  exit 0, minted, RESOLVED
//     "wallet"   exit 0, minted, RESOLVED
//     "аррӏе"    exit 0, minted, RESOLVED   <- Cyrillic homograph of "apple"
//     "ΑΒΓ"      exit 0, minted, RESOLVED
//     "abcdefg"  exit 0, minted, RESOLVED   <- 7 units, so the CHEAPEST tier
//
// Only the 1-character cases were stopped, and by ERR_SINGLE_LOCKED (427) — a
// pricing rule, not a namespace one.
//
// ============================================================================
// WHY IT MATTERS EVEN THOUGH THE SIGNER WOULD REFUSE
// ============================================================================
// `normalizeEmojiName` returns `not_emoji` for every string above, so nothing
// mints while the signer behaves. That is precisely the dependency this function
// documents itself as having removed:
//
//     "Both are enforced HERE, in TVM, after the raw bytes have been proven
//      against nameHash — so neither depends on the off-chain signer. A
//      compromised signer can no more mint 🙁 than it can mint 👍🏽."
//
// True of 🙁. False of `paypal`. The project blocked 38 emoji over sub-0.15
// perceptual distance while `paypal.emoji` was mintable outright — and a Latin
// phishing name in an emoji namespace does not need to resemble anything.
// V7-4 established the standing principle: the namespace must not be whatever
// the signer's ICU build happens to accept. This is the same principle with a
// much larger hole behind it.
//
// ============================================================================
// THE FIX, AND WHAT THIS SUITE HAS TO PROVE ABOUT IT
// ============================================================================
// A 41-range whitelist derived by scripts/_cpranges.ts from the frozen table, plus
// a companion rule making the ASCII keycap bases illegal without U+20E3.
//
// A whitelist has exactly one dangerous failure mode: rejecting something legal.
// It is applied on every issuance path, and a name it wrongly refuses is
// unregistrable FOREVER — `assertCanonicalName` runs on Reveal, AdminMint,
// StartAuction and AdminImport alike, so there is no correction path. So the
// first describe() below is the one that matters: all 2055 frozen units, then
// generated multi-unit names, driven through the shipped bytecode via
// `checkName`. Zero rejections is the requirement.

import { describe, it, expect, beforeAll } from 'vitest';
import { Cell } from '@ton/core';
import { internal } from '@ton/sandbox';
import { deployStack, GRAM, Stack, sigUntil, exitOrRefusal, totalReceived } from './_fixture';
import { nameCell, regNameHash, uriSuffixCell, commitBody, commitmentHash,
         revealBody, signAttestationV2, setNftCollectionBody, addResolverBody } from '../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName } from '../wrappers/normalization';
import { readFileSync } from 'fs';

const ERR_NOT_EMOJI_CODEPOINT = 462;
const ERR_BARE_KEYCAP_BASE = 463;
const ERR_EMOJI_COUNT_MISMATCH = 456;

let s: Stack;

/** The shipped rule, asked of the shipped bytecode. Returns the exit code. */
async function check(name: string | Cell, emojiCount: number): Promise<number> {
    const c = typeof name === 'string' ? nameCell(name) : name;
    try {
        const r = await s.bc.runGetMethod(s.registrar, 'checkName', [
            { type: 'cell', cell: c } as any,
            { type: 'int', value: BigInt(emojiCount) } as any]);
        return r.exitCode;
    } catch (e: any) {
        const m = /exit_code: (-?\d+)/.exec(e.message ?? '');
        return e.exitCode ?? (m ? +m[1] : -999);
    }
}

const toStr = (e: string) =>
    String.fromCodePoint(...e.replace(/U\+/gi, '').split('-').map(h => parseInt(h, 16)));

// Built from codepoints, never from a literal: the TAG characters are invisible
// and do not survive a copy-paste, so a literal here silently becomes a DIFFERENT
// string and the test stops testing subdivision flags. (It did, once.)
const SCT = toStr('1f3f4-e0067-e0062-e0073-e0063-e0074-e007f');   // 🏴 gb-sct
const ENG = toStr('1f3f4-e0067-e0062-e0065-e006e-e0067-e007f');   // 🏴 gb-eng
const WLS = toStr('1f3f4-e0067-e0062-e0077-e006c-e0073-e007f');   // 🏴 gb-wls

let UNITS: string[] = [];
beforeAll(async () => {
    s = await deployStack();
    const raw = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
    UNITS = [...raw.codepoints, ...raw.sequences].map(toStr);
});

// ===========================================================================
// THE REQUIREMENT: THE FLOOR REJECTS NOTHING LEGAL
// ===========================================================================
describe('every legal name still passes the chain', () => {
    it('all 2055 frozen units are accepted as 1-emoji names', async () => {
        const rejected: { unit: string; exit: number }[] = [];
        for (const u of UNITS) {
            const norm = normalizeEmojiName(u);
            expect(norm.ok, `frozen table entry not accepted off-chain: ${escape(u)}`).toBe(true);
            const exit = await check(norm.canonical, norm.emojiCount);
            if (exit !== 0) rejected.push({ unit: escape(u), exit });
        }
        expect(rejected, `${rejected.length} legal units refused by the floor`).toEqual([]);
    }, 240_000);

    it('generated multi-unit names across the whole table are accepted', async () => {
        // Deterministic spread: stride through the table so every block is hit.
        const rejected: { name: string; exit: number }[] = [];
        for (let len = 2; len <= 7; len++) {
            for (let start = 0; start < UNITS.length; start += 97) {
                const parts: string[] = [];
                for (let k = 0; k < len; k++) parts.push(UNITS[(start + k * 313) % UNITS.length]);
                const norm = normalizeEmojiName(parts.join(''));
                if (!norm.ok) continue;          // e.g. too many bytes — not this suite's subject
                const exit = await check(norm.canonical, norm.emojiCount);
                if (exit !== 0) rejected.push({ name: escape(norm.canonical), exit });
            }
        }
        expect(rejected, `${rejected.length} legal names refused by the floor`).toEqual([]);
    }, 240_000);

    it('the hard cases survive: flags, keycaps, ZWJ families, subdivision tags, VS-16', async () => {
        for (const n of ['🇺🇸', '🇬🇧🇯🇵', '5️⃣', '#️⃣', '*️⃣', '1️⃣2️⃣3️⃣',
                         '👨‍👩‍👧‍👦', '👩‍💻', '🏳️‍🌈', SCT, ENG, WLS,
                         '❤️', '✔️', '©️', '®️', '™️', 'ℹ️', '⏏️', 'Ⓜ️', '〰️', '㊗️', '🀄', '🃏']) {
            const norm = normalizeEmojiName(n);
            expect(norm.ok, `off-chain rejected ${escape(n)}`).toBe(true);
            expect(await check(norm.canonical, norm.emojiCount), `on-chain rejected ${escape(n)}`).toBe(0);
        }
    });
});

// ===========================================================================
// THE HOLE, CLOSED
// ===========================================================================
describe('the namespace floor', () => {
    it('refuses the exact strings that minted and resolved before R9-2', async () => {
        for (const n of ['emoji', 'paypal', 'binance', 'wallet', 'ton', 'abcdefg',
                         'аррӏе', 'ΑΒΓ', 'tonkeeper', 'admin']) {
            expect(await check(n, [...n].length), n).toBe(ERR_NOT_EMOJI_CODEPOINT);
        }
    });

    it('refuses every writing system, not just Latin', async () => {
        const scripts: [string, string][] = [
            ['Cyrillic', 'абв'], ['Greek', 'αβγ'], ['Hebrew', 'אבג'], ['Arabic', 'ابج'],
            ['Hiragana', 'あいう'], ['Katakana', 'アイウ'], ['CJK', '漢字語'],
            ['Hangul', '가나다'], ['Devanagari', 'अआइ'], ['Thai', 'กขค'],
            ['fullwidth', 'ＡＢＣ'], ['Armenian', 'աբգ'], ['Georgian', 'აბგ'],
        ];
        for (const [label, n] of scripts) {
            expect(await check(n, [...n].length), label).toBe(ERR_NOT_EMOJI_CODEPOINT);
        }
    });

    it('refuses invisible and direction-control codepoints', async () => {
        // Each of these renders as nothing, so a name containing one is a perfect
        // homograph of the same name without it.
        const invisible: [string, string][] = [
            ['ZWSP', '​'], ['ZWNJ', '‌'], ['word joiner', '⁠'],
            ['BOM', '﻿'], ['soft hyphen', '­'], ['Mongolian sep', '᠎'],
            ['LRM', '‎'], ['RLM', '‏'], ['LRO', '‭'], ['RLO', '‮'],
            ['LRE', '‪'], ['invisible times', '⁢'],
            ['combining enclose', '⃠'], ['combining keycap-alt', '⃤'],
        ];
        for (const [label, ch] of invisible) {
            const n = '🚀' + ch + '🌙';
            expect(await check(n, 2), label).toBe(ERR_NOT_EMOJI_CODEPOINT);
        }
    });

    it('refuses tag characters outside the ten RGI subdivision flags use', async () => {
        // 🏴 + arbitrary tags renders as a bare 🏴 — unlimited invisible variants
        // of the same visible name. RGI uses only b c e g l n s t w and the
        // terminator; the wider E0020..E007F block is not admitted.
        const tag = (cp: number) => '🏴' + String.fromCodePoint(cp) + String.fromCodePoint(0xE007F);
        for (const cp of [0xE0041, 0xE007A, 0xE0030, 0xE0061, 0xE0066, 0xE0020]) {
            expect(await check(tag(cp), 1), 'U+' + cp.toString(16)).toBe(ERR_NOT_EMOJI_CODEPOINT);
        }
        // the legal ones still work
        for (const f of [SCT, ENG, WLS]) expect(await check(f, 1)).toBe(0);
    });

    it('the whitelist admits only symbols above what is strictly legal', async () => {
        // The merge over-accepts 693 codepoints. Spot-check that the extras are
        // dingbats and symbols, never letters — a symbol is a bad name, a letter
        // is a phishing primitive.
        expect(await check('✁✂✃', 3)).toBe(0);            // dingbats, in range, not RGI
        expect(await check('abc', 3)).toBe(ERR_NOT_EMOJI_CODEPOINT);
    });
});

// ===========================================================================
// THE ASCII KEYCAP BASES
// ===========================================================================
describe('keycap bases are illegal without their mark', () => {
    it('bare digits, # and * are refused', async () => {
        for (const n of ['1', '12', '1234567', '#', '*', '#1*', '007'])
            expect(await check(n, [...n].length), n).toBe(ERR_BARE_KEYCAP_BASE);
    });

    it('a base followed by VS-16 but no keycap mark is refused', async () => {
        expect(await check('1️', 1)).toBe(ERR_BARE_KEYCAP_BASE);
        expect(await check('1️🚀', 2)).toBe(ERR_BARE_KEYCAP_BASE);
    });

    it('a name ENDING on an unclosed base is refused', async () => {
        expect(await check('🚀1', 2)).toBe(ERR_BARE_KEYCAP_BASE);
        expect(await check('5️⃣1', 2)).toBe(ERR_BARE_KEYCAP_BASE);
    });

    it('the real keycaps pass, with and without VS-16', async () => {
        expect(await check('5️⃣', 1)).toBe(0);
        expect(await check('5⃣', 1)).toBe(0);        // VS-16 is optional to the segmenter
        expect(await check('#️⃣', 1)).toBe(0);
        expect(await check('1️⃣2️⃣3️⃣', 3)).toBe(0);
    });

    it('V7-3 stays closed on chain: Latin letters cannot wear a keycap', async () => {
        // `A⃣D⃣I⃣D⃣A⃣S⃣` — the original V7-3. The floor refuses the base outright,
        // so this is now blocked in TVM and not only in the normalizer.
        const adidas = [...'ADIDAS'].map(c => c + '⃣').join('');
        expect(await check(adidas, 6)).toBe(ERR_NOT_EMOJI_CODEPOINT);
    });
});

// ===========================================================================
// THE FLOOR IS ON EVERY ISSUANCE PATH, NOT JUST REVEAL
// ===========================================================================
describe('no issuance path can bypass the floor', () => {
    it('Reveal refuses "paypal" end to end, with a real signature over it', async () => {
        const s2 = await deployStack();
        const prev = s; s = s2;
        const alice = await s.bc.treasury('alice');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        const NAME = 'paypal';
        const nameHash = regNameHash(NAME);
        const salt = 7n;
        const content = uriSuffixCell('p');
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
        s.bc.now! += 120;
        // R14B1-5: this used to read the raw compute exit, because the floor
        // THREW. It cannot any more — the buyer here is doing nothing wrong (the
        // SIGNER signed a name the chain refuses, which is the whole event the
        // floor exists for) and a throw keeps the payment whenever the wallet
        // stripped the bounce flag. Measured before the fix on this exact shape:
        // 30.10 of 30.10 GRAM kept. So the refusal now rides in the
        // RejectedRefund body and the 200 GRAM comes home, and this test pins
        // BOTH — the code AND the money — from a bounce-stripped sender.
        const res = await s.bc.sendMessage(internal({
            from: alice.address, to: s.registrar, value: GRAM('200'), bounce: false,
            body: revealBody({ nameHash, salt, emojiCount: 6, numYears: 1, newOwner: alice.address,
                name: NAME, content,
                signature: signAttestationV2(nameHash, 6, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) }));
        expect(exitOrRefusal(res, s.registrar)).toBe(ERR_NOT_EMOJI_CODEPOINT);
        expect(totalReceived(res, alice.address)).toBeGreaterThan(GRAM('199'));
        s = prev;
    });

    it('the R9-1 zone label cannot be minted — the collision claim now holds', async () => {
        expect(await check('emoji', 5)).toBe(ERR_NOT_EMOJI_CODEPOINT);
        expect(await check('emoji', 1)).toBe(ERR_NOT_EMOJI_CODEPOINT);
    });

    it('the tier equality still fires, and the floor runs before it', async () => {
        // ordering matters for diagnosis: a non-emoji name with a wrong count
        // should report the namespace failure, not the tier failure
        expect(await check('paypal', 99)).toBe(ERR_NOT_EMOJI_CODEPOINT);
        expect(await check('🚀🌙', 5)).toBe(ERR_EMOJI_COUNT_MISMATCH);
    });
});

function escape(s: string) {
    return [...s].map(c => c.codePointAt(0)! < 0x20 || c.codePointAt(0)! === 0x7f
        ? 'U+' + c.codePointAt(0)!.toString(16) : c).join('');
}
