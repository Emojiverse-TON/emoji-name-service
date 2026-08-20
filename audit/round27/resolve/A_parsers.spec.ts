// R27/resolve · A — THE THREE PARSERS, ON REALISTIC USER INPUT.
//
// Question: a user types `🚀🌙.emj` (or a variant of it a phone / QR / Telegram
// hands them). Do the two shipped kit parsers and the on-chain normaliser agree
// about (a) is this our name, (b) which label do we hash?
//
// Not fuzz. Every input below is a shape a real user produces.
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { matchEmojiZone, canonicalLabel, BASE_FORMAT, EMOJI_ZONE } from '../../../integration/emojiZone';
import { tryParseEmojiName, ZONE_SUFFIXES, foldVs16 } from '../../../integration/tonapi/emojiNames';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import { toInternalName } from '../../../wrappers/tonDnsClient';

const hex = (s: string) => Buffer.from(s, 'utf8').toString('hex');
const h256 = (s: string) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex').slice(0, 16);

/** The name used everywhere in the brief. 🚀 and 🌙 are both Emoji_Presentation,
 *  so the canonical form carries no VS-16 and the typed form is already canonical. */
const N = '\u{1F680}\u{1F319}';          // 🚀🌙
/** A name whose canonical form REQUIRES VS-16: ❤ U+2764 is Emoji, not
 *  Emoji_Presentation, so the chain stores [2764 FE0F] and a phone keyboard may
 *  emit either spelling. */
const HEART = '\u{2764}';                 // ❤   (typed, no VS-16)
const HEART_C = '\u{2764}\u{FE0F}';       // ❤️  (canonical)

interface Row {
    input: string;
    zone: ReturnType<typeof matchEmojiZone>;
    kit: ReturnType<typeof tryParseEmojiName>;
}

function both(input: string): Row {
    return { input, zone: matchEmojiZone(input), kit: tryParseEmojiName(input) };
}

function show(r: Row) {
    const z = r.zone ? `label=${hex(r.zone.label)} sfx=${r.zone.suffix}` : 'undefined';
    const k = r.kit.ok ? `label=${hex(r.kit.value.label)}` : `ERR ${r.kit.error.code}`;
    return `emojiZone[${z}]  emojiNames[${k}]`;
}

/** Do the two kit parsers land on the SAME hashed label? */
function agree(r: Row): boolean {
    if (!r.zone && !r.kit.ok) return true;
    if (!r.zone || !r.kit.ok) return false;
    return r.zone.label === r.kit.value.label;
}

describe('A1 · the plain case, all three suffixes', () => {
    it('🚀🌙 with each published suffix: both parsers, same label, same hash', () => {
        for (const sfx of ZONE_SUFFIXES) {
            const r = both(`${N}.${sfx}`);
            console.log(`  ${(N + '.' + sfx).padEnd(24)} ${show(r)}`);
            expect(agree(r), `${N}.${sfx}`).toBe(true);
            expect(r.zone!.label).toBe(N);
            expect(h256(r.zone!.label)).toBe(h256(normalizeEmojiName(N).canonical));
        }
    });

    it('the three published suffix lists are identical', () => {
        expect([...EMOJI_ZONE.suffixes]).toEqual([...ZONE_SUFFIXES]);
    });
});

describe('A2 · what a phone, a QR and a paste actually deliver', () => {
    /** Every one of these is an ordinary user path, not an attack. */
    const CASES: { why: string; input: string }[] = [
        { why: 'as typed',                       input: `${N}.emj` },
        { why: 'iOS auto-capitalised suffix',    input: `${N}.Emj` },
        { why: 'address bar upper-cases host',   input: `${N}.EMJ` },
        { why: 'upper-cased canonical',          input: `${N}.EMOJIVERSE.TON` },
        { why: 'leading space (paste)',          input: ` ${N}.emj` },
        { why: 'trailing space (paste)',         input: `${N}.emj ` },
        { why: 'newline (paste from Telegram)',  input: `${N}.emj\n` },
        { why: 'NBSP either side (Telegram)',    input: ` ${N}.emj ` },
        { why: 'FQDN trailing dot',              input: `${N}.emj.` },
        { why: 'scheme-prefixed (browser)',      input: `https://${N}.emj` },
        { why: 'bare label, no suffix',          input: N },
        { why: 'typed ❤ (no VS-16)',             input: `${HEART}.emj` },
        { why: 'canonical ❤️ (VS-16)',            input: `${HEART_C}.emj` },
        { why: 'zero-width joiner name 👨‍👩‍👧',      input: '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}.emj' },
        { why: 'keycap 1️⃣',                      input: '1\u{FE0F}\u{20E3}.emj' },
        { why: 'flag 🇺🇸',                        input: '\u{1F1FA}\u{1F1F8}.emj' },
        { why: 'skin tone 👍🏽',                    input: '\u{1F44D}\u{1F3FD}.emj' },
        { why: 'sub-label',                      input: `a.${N}.emj` },
        { why: 'foreign zone',                   input: `${N}.ton` },
    ];

    it('DIFFERENTIAL: emojiZone.matchEmojiZone vs emojiNames.parseEmojiName', () => {
        const disagree: string[] = [];
        for (const c of CASES) {
            const r = both(c.input);
            const ok = agree(r);
            if (!ok) disagree.push(c.why);
            console.log(`  ${ok ? ' ' : '!'} ${c.why.padEnd(30)} ${show(r)}`);
        }
        console.log(`  --- disagreements: ${disagree.length ? disagree.join(', ') : 'none'}`);
        // recorded, not asserted — the report ranks them
        expect(CASES.length).toBeGreaterThan(0);
    });

    it('WHITESPACE: which flavours of space actually survive', () => {
        // `.trim()` in both parsers strips the Unicode WhiteSpace set, which
        // includes U+00A0. Measure rather than assume.
        for (const [name, pad] of [['SPACE', ' '], ['NBSP', ' '], ['NL', '\n'],
                                   ['TAB', '\t'], ['NARROW NBSP', ' '],
                                   ['ZWSP', '​']] as const) {
            const r = both(`${pad}${N}.emj${pad}`);
            console.log(`  ${name.padEnd(12)} ${show(r)}`);
        }
    });
});

describe('A3 · the VS-16 fold — the one that hands out a wrong address', () => {
    it('typed ❤ and canonical ❤️ must land on the SAME label', () => {
        const typed = both(`${HEART}.emj`);
        const canon = both(`${HEART_C}.emj`);
        console.log(`  typed     ${show(typed)}`);
        console.log(`  canonical ${show(canon)}`);
        expect(typed.zone!.label).toBe(canon.zone!.label);
        expect(typed.kit.value!.label).toBe(canon.kit.value!.label);
        // and both must equal what the CHAIN stores
        const chain = normalizeEmojiName(HEART).canonical;
        expect(typed.zone!.label).toBe(chain);
        expect(typed.kit.value!.label).toBe(chain);
        console.log(`  chain canonical ${hex(chain)}  hash ${h256(chain)}…`);
    });

    it('canonicalLabel and foldVs16 agree on every ambiguous-presentation emoji we ship', () => {
        // The ~206 Emoji-but-not-Emoji_Presentation code points are the whole
        // risk class. Sample the ones a user is most likely to type.
        const SAMPLE = ['\u{2764}', '\u{2600}', '\u{260E}', '\u{2708}', '\u{2665}',
                        '\u{261D}', '\u{2620}', '\u{2622}', '\u{270C}', '\u{2699}',
                        '\u{2757}', '\u{2049}', '\u{203C}', '\u{2122}', '\u{2139}'];
        for (const ch of SAMPLE) {
            expect(canonicalLabel(ch), `canonicalLabel ${hex(ch)}`).toBe(foldVs16(ch));
            const n = normalizeEmojiName(ch);
            if (n.ok) expect(canonicalLabel(ch), `chain ${hex(ch)}`).toBe(n.canonical);
        }
        console.log(`  ${SAMPLE.length} ambiguous-presentation emoji: canonicalLabel == foldVs16 == chain`);
    });
});

describe('A4 · toInternalName — what the walker actually puts on the wire', () => {
    it('does NOT lowercase, does NOT trim, does NOT drop a trailing dot', () => {
        const rows = [
            `${N}.emojiverse.ton`,
            `${N}.EMOJIVERSE.TON`,
            `${N}.emojiverse.ton.`,
            ` ${N}.emojiverse.ton`,
        ];
        for (const f of rows) {
            const b = toInternalName(f);
            console.log(`  ${JSON.stringify(f).padEnd(34)} -> ${b.toString('latin1').replace(/\0/g, '\\0')}`
                + `  (${b.length}B)`);
        }
        // the canonical case
        expect(toInternalName(`${N}.emojiverse.ton`).toString('latin1'))
            .toBe(`ton\0emojiverse\0${Buffer.from(N, 'utf8').toString('latin1')}\0`);
        // upper case is passed through verbatim -> a different zone label
        expect(toInternalName(`${N}.EMOJIVERSE.TON`).subarray(0, 3).toString('latin1')).toBe('TON');
        // a trailing dot prepends an EMPTY label
        expect(toInternalName(`${N}.emojiverse.ton.`)[0]).toBe(0);
    });
});

describe('A5 · BASE_FORMAT as a pre-filter: what does it let through', () => {
    it('the pre-filter accepts inputs the chain refuses (and that is the design)', () => {
        const probes = ['\u{1F44D}\u{1F3FD}', '\u{200D}', '\u{FE0F}', '1\u{20E3}', '#\u{20E3}',
                        '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'];
        for (const p of probes) {
            const chain = normalizeEmojiName(p);
            console.log(`  ${hex(p).padEnd(46)} BASE_FORMAT=${BASE_FORMAT.test(p) ? 'Y' : 'n'}`
                + `  chain=${chain.ok ? 'OK' : chain.reason}`);
        }
    });
});
