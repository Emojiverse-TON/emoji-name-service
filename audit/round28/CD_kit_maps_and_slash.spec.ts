/**
 * R28/C+D — THE TWO KIT FIXES, PINNED.
 *
 * C. FOUR ERROR MAPS AGAINST FOUR CONTRACTS, EXHAUSTIVELY.
 *    R26-I2 filled `ErrItem`'s three gaps and R27 §7 reported the rest and left
 *    them. Measured before this round: `ErrCollection` 15/17 (missing 468
 *    ERR_BAD_BODY and 479 ERR_BAD_ITEM_INDEX), `ErrResolver` 13/18 (missing 417,
 *    422, 465, 468, 480). `ErrRegistrar` 77/77 and `ErrItem` 23/23 were already
 *    complete. A code absent from these maps is a code a front end renders as a
 *    bare number, and four of the five resolver gaps are the resolver twin of a
 *    code `ErrItem` already names — so a UI that translated the item and not the
 *    resolver showed a number for the SAME mistake made at the other door.
 *
 *    The same sweep is run over the tongo ABI patch's `<error>` tables, because
 *    those are the copy tonapi shows and they are a second, independent map of
 *    the same numbers. R26-I1 rebuilt the item's and the registrar's; the
 *    COLLECTION's was still the three rows it shipped with (14 of 17 codes had
 *    no sentence). R28 rebuilt it.
 *
 *    THIS IS A GENERATED COMPARISON, NOT A LIST. The point is that it cannot go
 *    stale: add a code to a contract without adding it to the map and this
 *    goes red naming the constant.
 *
 * D. THE BARE TRAILING SLASH.
 *    `https://host/` and `https://host` are the same URL by RFC 3986 § 6.2.3,
 *    and the empty-path form is what Safari's address bar and every bare-host
 *    `<a href>` produce. Both kit parsers refused it — they AGREED, so nothing
 *    went red, which is exactly how a coverage gap survives a round. Measured
 *    before: `🚀🌙.emj/`, `https://🚀🌙.emj/`, `https://🚀🌙.emj./` and
 *    `HTTPS://🚀🌙.EMJ/` all answered `undefined` / `foreign_zone`. After: all
 *    four parse, on both parsers, to the same label.
 *
 *    The table below carries the ACCEPT rows and the REFUSE rows together,
 *    because the risk in a strip is over-stripping: a path, a query, a fragment,
 *    a doubled slash or dot, and a LEADING slash must all still be refused.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { ErrRegistrar, ErrCollection, ErrItem, ErrResolver } from '../../wrappers/EmojiNft';
import { matchEmojiZone } from '../../integration/emojiZone';
import { tryParseEmojiName } from '../../integration/tonapi/emojiNames';

const log = (s = '') => console.log('  ' + s);
const ROOT = new URL('../../', import.meta.url).pathname;
const read = (p: string) => readFileSync(ROOT + p, 'utf8');

/** every `const ERR_X[: int] = N;` a contract declares */
function contractCodes(src: string): Map<string, number> {
    const out = new Map<string, number>();
    for (const m of src.matchAll(/^const (ERR_[A-Z0-9_]+)(?::\s*int)?\s*=\s*(\d+);/gm)) {
        out.set(m[1], Number(m[2]));
    }
    return out;
}

const CONTRACTS: [string, string, Record<string, number>][] = [
    ['ErrRegistrar', 'contracts/emoji_registrar_v4.tolk', ErrRegistrar as any],
    ['ErrCollection', 'contracts/emoji_nft_collection.tolk', ErrCollection as any],
    ['ErrItem', 'contracts/emoji_nft_item.tolk', ErrItem as any],
    ['ErrResolver', 'contracts/emoji_resolver_v2.tolk', ErrResolver as any],
];

describe('R28/C · wrappers/EmojiNft.ts error maps vs the contracts', () => {
    it('every code a contract throws has a name, and no map invents one', () => {
        log();
        log('map            | contract declares | map has | missing | invented');
        log('---------------|-------------------|---------|---------|---------');
        for (const [name, path, map] of CONTRACTS) {
            const decl = contractCodes(read(path));
            const have = new Set(Object.values(map));
            const missing = [...decl].filter(([, v]) => !have.has(v));
            const declVals = new Set(decl.values());
            const invented = Object.entries(map).filter(([, v]) => !declVals.has(v));
            log(`${name.padEnd(15)}| ${String(decl.size).padStart(17)} |`
              + ` ${String(Object.keys(map).length).padStart(7)} |`
              + ` ${String(missing.length).padStart(7)} | ${String(invented.length).padStart(8)}`);
            expect(missing.map(([k, v]) => `${v} ${k}`), `${name} is missing codes`).toEqual([]);
            expect(invented.map(([k, v]) => `${v} ${k}`), `${name} names a code no contract throws`).toEqual([]);
        }
    });
});

describe('R28/C · the tongo ABI patch <error> tables vs the contracts', () => {
    const XML = read('integration/tonapi/patches/tongo-abi-emojiverse.xml');
    // The registrar's table is DELIBERATELY a user-facing subset of 77 codes —
    // half of them are admin-door refusals no wallet user can produce — so it is
    // reported and not asserted. The item's and the collection's are complete.
    const IFACES: [string, string, boolean][] = [
        ['emojiverse_nft_item', 'contracts/emoji_nft_item.tolk', true],
        ['emojiverse_nft_collection', 'contracts/emoji_nft_collection.tolk', true],
        ['emojiverse_registrar', 'contracts/emoji_registrar_v4.tolk', false],
    ];
    it('each declared code is real, and the two complete tables are complete', () => {
        log();
        for (const [iface, path, complete] of IFACES) {
            const section = XML.split(`<interface name="${iface}">`)[1].split('</interface>')[0];
            const declared = new Set([...section.matchAll(/<error code="(\d+)">/g)].map(m => Number(m[1])));
            const codes = contractCodes(read(path));
            const vals = new Set(codes.values());
            const missing = [...codes].filter(([, v]) => !declared.has(v));
            const bogus = [...declared].filter(c => !vals.has(c));
            log(`${iface.padEnd(26)} contract ${String(codes.size).padStart(3)}  table `
              + `${String(declared.size).padStart(3)}  undeclared ${String(missing.length).padStart(3)}`
              + `  not-a-real-code ${bogus.length}`);
            // A row for a code the contract cannot throw is always wrong.
            expect(bogus, `${iface} declares a code ${path} never throws`).toEqual([]);
            if (complete) expect(missing.map(([k, v]) => `${v} ${k}`), `${iface} table incomplete`).toEqual([]);
        }
    });
});

describe('R28/D · one trailing slash, both parsers, same answer', () => {
    const N = '\u{1F680}\u{1F319}';                 // 🚀🌙
    const LABEL = Buffer.from(N, 'utf8').toString('hex');   // f09f9a80f09f8c99

    /** ACCEPT: every one of these is the same name. */
    const ACCEPT = [
        `${N}.emj`, `${N}.emj.`, `${N}.emj/`, `${N}.emj./`,
        `https://${N}.emj`, `https://${N}.emj/`, `https://${N}.emj./`,
        `HTTPS://${N}.EMJ/`, `https://${N}.emoji/`, `https://${N}.emojiverse.ton/`,
    ];
    /** REFUSE: over-stripping is the risk, so the guard rails are pinned too. */
    const REFUSE = [
        `${N}.emj/.`, `${N}.emj//`, `${N}.emj..`, `https://${N}.emj//`,
        `https://${N}.emj/about`, `https://${N}.emj/about/`,
        `${N}.emj?x=1`, `${N}.emj#a`, `/${N}.emj`, `${N}/.emj`,
    ];

    it('accepts the slash spellings and both parsers land on the same label', () => {
        log();
        for (const input of ACCEPT) {
            const z = matchEmojiZone(input);
            const k = tryParseEmojiName(input);
            const zl = z ? Buffer.from(z.label, 'utf8').toString('hex') : 'undefined';
            const kl = k.ok ? Buffer.from(k.value.label, 'utf8').toString('hex') : `ERR ${k.error.code}`;
            log(`ACCEPT ${JSON.stringify(input).padEnd(34)} emojiZone[${zl}]  emojiNames[${kl}]`);
            expect(zl, input).toBe(LABEL);
            expect(kl, input).toBe(LABEL);
        }
    });

    it('still refuses a path, a query, a fragment, a doubled separator, a leading slash', () => {
        log();
        for (const input of REFUSE) {
            const z = matchEmojiZone(input);
            const k = tryParseEmojiName(input);
            log(`REFUSE ${JSON.stringify(input).padEnd(34)} `
              + `emojiZone[${z ? 'MATCHED — REGRESSION' : 'undefined'}]  `
              + `emojiNames[${k.ok ? 'PARSED — REGRESSION' : k.error.code}]`);
            expect(z, input).toBeUndefined();
            expect(k.ok, input).toBe(false);
        }
    });

    it('emojiZone.ts still has ZERO imports', () => {
        const src = read('integration/emojiZone.ts');
        const imports = src.split('\n').filter(l => /^\s*(import|export\s+\*\s+from|const\s+\w+\s*=\s*require\()/.test(l));
        log();
        log(`import lines in integration/emojiZone.ts: ${imports.length}`);
        expect(imports).toEqual([]);
    });

    it('the two strips are byte-identical between the two files', () => {
        // Not a hash of the function — the surrounding names differ on purpose —
        // but the three operations and their ORDER must match, because a kit
        // that ships two parsers giving two answers is the R25-10 class of bug.
        const zone = read('integration/emojiZone.ts');
        const names = read('integration/tonapi/emojiNames.ts');
        const ops = (s: string) => [
            /replace\(\/\^\[A-Za-z\]\[A-Za-z0-9\+\.-\]\*:\\\/\\\/\/, ''\)/.test(s),
            /endsWith\('\/'\) \? [A-Za-z]+\.slice\(0, -1\)/.test(s),
            /endsWith\('\.'\) \? [A-Za-z]+\.slice\(0, -1\)/.test(s),
        ];
        log();
        log(`emojiZone.ts   scheme/slash/dot strips present: ${ops(zone).join(', ')}`);
        log(`emojiNames.ts  scheme/slash/dot strips present: ${ops(names).join(', ')}`);
        expect(ops(zone)).toEqual([true, true, true]);
        expect(ops(names)).toEqual([true, true, true]);
        // order: scheme, then slash, then dot, in both
        const order = (s: string) => [
            s.search(/replace\(\/\^\[A-Za-z\]\[A-Za-z0-9\+\.-\]\*:\\\/\\\//),
            s.indexOf("endsWith('/')"),
            s.indexOf("endsWith('.') ?"),
        ];
        for (const [name, s] of [['emojiZone.ts', zone], ['emojiNames.ts', names]] as [string, string][]) {
            const [a, b, c] = order(s);
            expect(a, `${name}: scheme strip missing`).toBeGreaterThan(-1);
            expect(b, `${name}: slash must come after the scheme strip`).toBeGreaterThan(a);
            expect(c, `${name}: dot must come after the slash strip`).toBeGreaterThan(b);
        }
    });
});
