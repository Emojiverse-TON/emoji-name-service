// R27/resolve · D — THE CLIENT-SIDE PRE-FILTERS.
//
// Before any RPC leaves the phone, four independent regexes decide whether a
// name is even attempted, plus one length gate. A FALSE REJECT here is
// indistinguishable from "no such name" to the user, and it happens with no
// network call to debug. This file drives all five against the frozen namespace.
//
//   1. integration/emojiZone.ts        BASE_FORMAT          (TS / web / extension)
//   2. zoneDescriptor.ts               EMOJI_CLASS_JS       (the string the patches share)
//   3. zoneDescriptor.ts               IOS_SWIFT_PATCH      (ICU / NSRegularExpression)
//   4. zoneDescriptor.ts               ANDROID_*            (java.util.regex)
//   5. Tonkeeper                       seeIfInvalidDns: value.length < 8 (UTF-16)
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { BASE_FORMAT, matchEmojiZone } from '../../../integration/emojiZone';
import {
    EMOJI_CLASS_JS, IOS_SWIFT_PATCH, ANDROID_DNSHELPERS_PATCH,
    ANDROID_EXPLICIT_RANGES_FALLBACK, EMOJI_BASE_FORMAT,
} from '../../../integration/tonapi/zoneDescriptor';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import { ZONE_SUFFIXES } from '../../../integration/tonapi/emojiNames';

/** Every canonical single unit the frozen table can produce. */
function frozenUnits(): string[] {
    const t = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8')) as any;
    const unit = (h: string) => h.replace(/U\+/g, '').split('-')
        .map((x: string) => String.fromCodePoint(parseInt(x, 16))).join('');
    const out = new Set<string>();
    for (const c of [...t.codepoints, ...t.sequences]) {
        const n = normalizeEmojiName(unit(c));
        if (n.ok) out.add(n.canonical);
    }
    return [...out];
}

/** Pull a `[...]{1,80}` class out of a native patch and re-spell it for JS. */
function classFromPatch(src: string): string {
    // join the Kotlin/Swift string concatenation first
    const joined = src.replace(/"\s*\+\s*\n?\s*"/g, '');
    const m = joined.match(/"\[([\s\S]*?)\]\{1,80\}"/);
    if (!m) throw new Error('no character class found');
    return m[1].replace(/\\\\x\{/g, '\\u{').replace(/\\x\{/g, '\\u{')
               .replace(/\\\\p\{/g, '\\p{');
}

const UNITS = frozenUnits();

describe('D1 · the four published character classes must agree', () => {
    it('EMOJI_CLASS_JS rebuilds BASE_FORMAT exactly', () => {
        const rebuilt = new RegExp(`^[${EMOJI_CLASS_JS.replace(/\\\\/g, '\\')}]{1,80}$`, 'u');
        expect(rebuilt.source).toBe(BASE_FORMAT.source);
        expect(EMOJI_BASE_FORMAT.source).toBe(BASE_FORMAT.source);   // re-export, not a copy
        console.log(`  BASE_FORMAT === EMOJI_CLASS_JS === EMOJI_BASE_FORMAT`);
    });

    it('BASE_FORMAT accepts every canonical unit in the frozen table', () => {
        const bad = UNITS.filter(u => !BASE_FORMAT.test(u));
        console.log(`  units ${UNITS.length}  rejected ${bad.length}`
            + (bad.length ? `  e.g. ${bad.slice(0, 5).map(x => [...x].map(c => c.codePointAt(0)!.toString(16)).join('-')).join(' ')}` : ''));
        expect(bad).toEqual([]);
    });

    it('the iOS ICU pattern accepts every unit and all three suffixes, case-insensitively', () => {
        const cls = classFromPatch(IOS_SWIFT_PATCH);
        const re = new RegExp(`^[${cls}]{1,80}\\.(emojiverse\\.ton|emoji|emj)$`, 'iu');
        const bad = UNITS.filter(u => !re.test(`${u}.emj`));
        console.log(`  iOS class rejects ${bad.length} of ${UNITS.length} units`);
        expect(bad).toEqual([]);
        for (const sfx of ZONE_SUFFIXES) {
            for (const cased of [sfx, sfx.toUpperCase()]) {
                expect(re.test(`\u{1F680}\u{1F319}.${cased}`), cased).toBe(true);
            }
        }
    });

    it('the Android property-form pattern accepts every unit', () => {
        const cls = classFromPatch(ANDROID_DNSHELPERS_PATCH);
        const re = new RegExp(`^[${cls}]{1,80}$`, 'u');
        const bad = UNITS.filter(u => !re.test(u));
        console.log(`  Android \\p{Extended_Pictographic} form rejects ${bad.length} of ${UNITS.length}`);
        expect(bad).toEqual([]);
    });

    it('THE ANDROID EXPLICIT-RANGES FALLBACK: does it really cover the whole namespace?', () => {
        const cls = classFromPatch(ANDROID_EXPLICIT_RANGES_FALLBACK);
        const re = new RegExp(`^[${cls}]{1,80}$`, 'u');
        const bad = UNITS.filter(u => !re.test(u));
        // per-codepoint, so a failure names the exact character
        const cpRe = new RegExp(`^[${cls}]$`, 'u');
        const badCps = new Set<string>();
        for (const u of UNITS) for (const ch of u) if (!cpRe.test(ch)) badCps.add(ch.codePointAt(0)!.toString(16));
        console.log(`  explicit-range fallback: rejects ${bad.length} of ${UNITS.length} units`);
        console.log(`  uncovered code points (${badCps.size}): ${[...badCps].sort().join(' ')}`);
        if (bad.length) {
            console.log(`  e.g. ${bad.slice(0, 8).map(x => JSON.stringify(x)).join(' ')}`);
        }
        // The doc claims "covers all legal: true". Assert it.
        expect(badCps.size, 'code points the fallback would reject').toBe(0);
        expect(bad.length, 'names the fallback would reject before any RPC').toBe(0);
    });
});

describe('D2 · Tonkeeper seeIfInvalidDns: value.length < 8 UTF-16 units', () => {
    it('how much of the namespace each spelling loses to the length gate', () => {
        const rows: string[] = [];
        for (const sfx of ZONE_SUFFIXES) {
            let dropped = 0;
            const examples: string[] = [];
            for (const u of UNITS) {
                const fqdn = `${u}.${sfx}`;
                if (fqdn.length < 8) { dropped++; if (examples.length < 4) examples.push(fqdn); }
            }
            rows.push(`  .${sfx.padEnd(14)} 1-emoji names dropped: ${String(dropped).padStart(4)} / ${UNITS.length}`
                + (examples.length ? `   e.g. ${examples.join(' ')}` : ''));
        }
        rows.forEach(r => console.log(r));
        // the canonical FQDN must never be dropped
        const canonDropped = UNITS.filter(u => `${u}.emojiverse.ton`.length < 8).length;
        expect(canonDropped).toBe(0);
        // two-emoji names on the shortest alias sit exactly ON the boundary
        const two = '\u{1F680}\u{1F319}';
        console.log(`  "${two}.emj" is ${(two + '.emj').length} units  -> ${(two + '.emj').length < 8 ? 'DROPPED' : 'passes'}`);
        console.log(`  "\u{2600}\u{FE0F}.emj" is ${('\u{2600}\u{FE0F}.emj').length} units  -> ${('\u{2600}\u{FE0F}.emj').length < 8 ? 'DROPPED' : 'passes'}`);
        expect((two + '.emj').length).toBe(8);
    });
});

describe('D3 · MyTonWallet suffix-table ordering', () => {
    it('a REVERSE iteration of our shortest-first list still picks the longest match', () => {
        // MyTonWallet: `[...ALL_TON_DNS_ZONES].reverse().find(z => name.endsWith('.' + z.suffix))`
        const typed = '\u{1F680}\u{1F319}.emojiverse.ton';
        const reversed = [...ZONE_SUFFIXES].reverse();
        const hit = reversed.find(z => typed.toLowerCase().endsWith(`.${z}`));
        console.log(`  suffixes as published: [${ZONE_SUFFIXES.join(', ')}]`);
        console.log(`  reverse-iterated hit for "${typed}": ${hit}`);
        expect(hit).toBe('emojiverse.ton');
        // and our own forward matcher agrees
        expect(matchEmojiZone(typed)!.suffix).toBe('emojiverse.ton');
    });
});
