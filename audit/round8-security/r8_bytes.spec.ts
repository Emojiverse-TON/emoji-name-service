// r8_bytes.spec.ts — SECURITY SWEEP, LENS: THE CONFUSABLE BYTE CHECKS (R8-3 / R8-4).
//
// `assertCanonicalName` in emoji_registrar_v4.tolk refuses 63 emoji across 23
// groups by raw UTF-8 byte comparison, using ONE rolling 4-byte window. This file
// attacks that window from both sides:
//
//   UNDER-blocking  a blocked emoji that reaches the chain because the scanner did
//                   not see it in the position it expected (ZWJ / keycap / flag /
//                   tag contexts, and every position of a multi-emoji name).
//   OVER-blocking   a widened range that catches an emoji nobody intended. This is
//                   the V7-32 class: the signer attests a name the chain then
//                   refuses, AFTER the buyer has paid for a commit.
//
// Everything is decided ON CHAIN. The groups are read programmatically out of
// wrappers/normalization.ts and the namespace out of wrappers/emoji-table.json,
// so nothing can be missed by hand.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, exitOf, Stack } from '../_fixture';
import {
    regNameHash, uriSuffixCell, nameCell, adminMintBody, commitBody, commitmentHash,
    revealBody, signAttestationV2,
} from '../../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName, BLOCKED_GROUPS } from '../../wrappers/normalization';
import { segmentUnits } from '../../scripts/segment-reference';
import { readFileSync } from 'fs';

const ERR_CONFUSABLE = 450;
const ZWJ = '‍';
const VS16 = '️';

// ---------------------------------------------------------------------------
// AdminMint is used as the probe for the byte scan: it is a SINGLE message that
// reaches the identical `assertCanonicalName(rawName, nameHash, emojiCount)` call
// as Reveal (registrar lines 1436 / 2062 / 2229 / 2258), it accepts emojiCount 1
// so single emoji can be probed directly, and it costs one round trip instead of
// commit + clock-bump + reveal. The buyer-facing commit/reveal path is exercised
// separately at the end, to price the damage.
// ---------------------------------------------------------------------------
async function mintExit(s: Stack, owner: Address, name: string, emojiCount: number): Promise<number> {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    const res = await s.admin.send({
        to: s.registrar, value: GRAM('0.5'),
        body: adminMintBody({
            nameHash, emojiCount, numYears: 1, owner, name, content,
            signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey,
                                         4102444800, s.registrar, s.admin.address),
        }),
    });
    return exitOf(res, s.registrar)!;
}

/** Units the CONTRACT's own segmenter counts, so a probe never trips 456 by accident. */
const units = (n: string) => {
    const u = segmentUnits(Buffer.from(n, 'utf-8'));
    if (u === null) throw new Error(`probe is not valid UTF-8: ${n}`);
    return u;
};

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

async function fresh() {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
}

// ===========================================================================
describe('R8-3/R8-4 · every group, on chain, read programmatically', () => {
    beforeAll(fresh);

    it('all 23 groups / 63 blocked members are refused with 450 at EVERY position of a name', async () => {
        // Confusables.spec.ts registers `v + v`. That only ever exercises the
        // variant at offset 0 and at offset len. Byte-window bugs are positional,
        // so each variant is also probed in the MIDDLE and at the TAIL of a name
        // whose neighbours are 4-byte emoji — the window carries state across
        // codepoint boundaries and that is exactly where a stale b1/b2/b3 would
        // show up.
        let blockedSeen = 0;
        const survived: string[] = [];
        for (const g of BLOCKED_GROUPS) {
            for (const v of g.block) {
                blockedSeen++;
                const probes = [v + v, '\u{1F680}' + v + '\u{1F319}', '\u{1F680}\u{1F319}' + v];
                for (const p of probes) {
                    const e = await mintExit(s, alice.address, p, units(p));
                    if (e !== ERR_CONFUSABLE) survived.push(`${v} (class of ${g.keep}) in "${p}" -> ${e}`);
                }
            }
        }
        expect(blockedSeen).toBe(63);
        expect(survived).toEqual([]);
    }, 300000);

    it('all 23 designated survivors register in their CANONICAL (VS-16-bearing) form', async () => {
        // Confusables.spec.ts uses the BARE `g.keep`. The signer canonicalises to
        // the VS-16-BEARING form (V7-25), so ❤ is attested as ❤️ = e2 9d a4 ef b8 8f
        // and ☺ as ☺️ = e2 98 ba ef b8 8f. That trailing EF B8 8F shifts every
        // subsequent byte through the window; the survivors must clear the scan in
        // the spelling that is actually signed, not the one that is convenient.
        const refused: string[] = [];
        for (const g of BLOCKED_GROUPS) {
            const r = normalizeEmojiName(g.keep + g.keep);
            expect(r.ok, `signer must accept survivor ${g.keep}`).toBe(true);
            expect(r.canonical.includes(g.keep)).toBe(true);
            const e = await mintExit(s, alice.address, r.canonical, r.emojiCount);
            if (e !== 0) refused.push(`${g.keep} canonical=${Buffer.from(r.canonical, 'utf-8').toString('hex')} -> ${e}`);
        }
        expect(refused).toEqual([]);
    }, 120000);

    it('boundary neighbours — the emoji one byte outside each widened range still register', async () => {
        // Every hand-checked off-by-one edge of the R8-3/R8-4 ranges.
        //   0x8F BB..BF skin tone      -> 🏺 U+1F3FA is F0 9F 8F BA, one below LO
        //   0x95 91..A7 clocks         -> 🕐 U+1F550 is 90, one below
        //   0x8C 96..98 waning moons   -> 🌕 U+1F315 / 🌑 U+1F311 either side
        //   0x98 {...} faces           -> the six survivors interleaved in the set
        //   0x91 BF 👿                 -> 👾 U+1F47E is BE
        //   0x96 {90,96}               -> 🖤 U+1F5A4 is A4 in the same b3
        //   0x97 B8 🗸                 -> 🗺 U+1F5FA is BA
        //   0x99 81 🙁                 -> 🙀 U+1F640 / 🙂 U+1F642 either side
        //   0xA9 {B5,B6}               -> 🩷 U+1FA77 / 🩴 U+1FA74
        //   0xAB {A2,A4}               -> 🫣 U+1FAE3 sits BETWEEN the two blocked
        //   E2 97 BB..BE / E2 96 AA..AB -> ☺ U+263A is E2 98 BA, adjacent to ☹ B9
        const edge = ['\u{1F3FA}', '\u{1F550}', '\u{1F315}', '\u{1F311}', '\u{1F312}', '\u{1F313}',
                      '\u{1F314}', '\u{1F606}', '\u{1F618}', '\u{1F615}', '\u{1F62E}', '\u{1F629}',
                      '\u{1F608}', '\u{1F47E}', '\u{1F5A4}', '\u{1F5FA}', '\u{1F640}', '\u{1F642}',
                      '\u{1FA77}', '\u{1FA74}', '\u{1FAE3}', '\u{1FAE5}', '\u{1FAE0}', '\u{263A}',
                      '\u{2714}', '\u{2764}', '\u{270B}', '\u{2B1C}', '\u{2B1B}', '\u{1F495}',
                      '\u{1F501}', '\u{1F4C1}', '\u{1F4E4}', '\u{1F92D}', '\u{1F499}'];
        const refused: string[] = [];
        for (const e of edge) {
            const r = normalizeEmojiName(e);
            expect(r.ok, `signer accepts ${e}`).toBe(true);
            const code = await mintExit(s, alice.address, r.canonical, r.emojiCount);
            if (code !== 0) refused.push(`${e} U+${e.codePointAt(0)!.toString(16)} -> ${code}`);
        }
        expect(refused).toEqual([]);
    }, 120000);
});

// ===========================================================================
describe('R8-3/R8-4 · under-blocking — can a blocked emoji hide inside a sequence?', () => {
    beforeAll(fresh);

    it('a blocked variant behind ZWJ / VS-16 / keycap / flag pair / tag sequence is still caught', async () => {
        // The window is byte-positional and carries no notion of cluster, so the
        // claim to break is "a blocked emoji is caught wherever it lands". Each
        // context below puts different bytes immediately in front of the variant:
        //   ZWJ        E2 80 8D   (a 3-byte lead in b1..b3)
        //   VS-16      EF B8 8F   (an EF lead)
        //   keycap     31 EF B8 8F E2 83 A3
        //   flag pair  F0 9F 87 xx F0 9F 87 yy   (F0 9F in b1/b2 right before)
        //   tag seq    F0 9F 8F B4 + F3 A0 81 xx ... (F3 leads, and an 8F B4 tail)
        const contexts: [string, (v: string) => string][] = [
            ['ZWJ-before',   (v) => '\u{1F680}' + ZWJ + v],
            ['ZWJ-after',    (v) => v + ZWJ + '\u{1F680}'],
            ['VS16-before',  (v) => '❤' + VS16 + v],
            ['VS16-after',   (v) => v + VS16 + '\u{1F680}'],
            ['keycap',       (v) => '1' + VS16 + '⃣' + v],
            ['flag-pair',    (v) => '\u{1F1FA}\u{1F1F8}' + v],
            ['tag-sequence', (v) => '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}' + v],
            ['skin-tone-adj',(v) => '\u{1F3FA}' + v],   // 🏺 = F0 9F 8F BA, the skin-tone near-miss
        ];
        const leaks: string[] = [];
        for (const g of BLOCKED_GROUPS) {
            for (const v of g.block) {
                for (const [label, build] of contexts) {
                    const n = build(v);
                    const e = await mintExit(s, alice.address, n, units(n));
                    if (e !== ERR_CONFUSABLE) leaks.push(`${label}: ${v} -> exit ${e}`);
                }
            }
        }
        expect(leaks, 'a blocked emoji reached the chain').toEqual([]);
    }, 600000);
});

// ===========================================================================
describe('R8-3/R8-4 · the 0xE2 "cannot collide" claim, by construction', () => {
    it('0xE2 and 0xF0 can never be UTF-8 continuation bytes, so both windows self-align', () => {
        // The contract comment asserts: "0xE2 is a 3-byte lead byte and can never
        // appear as a continuation byte of a 4-byte sequence, so this cannot
        // collide with the above." Proven exhaustively rather than argued.
        let checked = 0;
        let fourByte = 0;
        const violations: string[] = [];
        for (let cp = 0x80; cp <= 0x10ffff; cp++) {
            if (cp >= 0xd800 && cp <= 0xdfff) continue;
            const b = Buffer.from(String.fromCodePoint(cp), 'utf-8');
            if (b.length === 4) fourByte++;
            for (let i = 1; i < b.length; i++) {
                // every non-lead byte must be a continuation, and no continuation
                // can be 0xE2 (the 3-byte rule's anchor) or 0xF0 (the 4-byte rule's)
                if (b[i] < 0x80 || b[i] > 0xbf || b[i] === 0xe2 || b[i] === 0xf0) {
                    violations.push('U+' + cp.toString(16) + ' byte' + i + '=' + b[i].toString(16));
                }
            }
            checked++;
        }
        expect(violations).toEqual([]);
        expect(checked).toBeGreaterThan(1_100_000);
        expect(fourByte).toBe(0x10ffff - 0x10000 + 1);
    });

    it('ON CHAIN: the 4-byte codepoint whose tail bytes spell ♥ (99 A5) is NOT rejected', async () => {
        await fresh();
        // ♥ U+2665 is E2 99 A5 and is blocked. U+1F665 is F0 9F 99 A5 — the same
        // (99, A5) pair sitting in a 4-byte sequence's continuation slots. If the
        // 3-byte rule had been written on (b3, b) alone instead of requiring
        // b2 == 0xE2, this name would be refused. It is not: exit 0.
        const n = '\u{1F680}\u{1F665}';
        expect(Buffer.from(n, 'utf-8').toString('hex')).toBe('f09f9a80f09f99a5');
        expect(await mintExit(s, alice.address, n, units(n))).toBe(0);
        // The converse: the same tail behind a genuine 0xE2 lead IS refused.
        expect(await mintExit(s, alice.address, '\u{1F680}♥', 2)).toBe(ERR_CONFUSABLE);
    }, 60000);
});

// ===========================================================================
describe('R8-3/R8-4 · OVER-BLOCKING — signer vs chain, over the whole frozen namespace', () => {
    it('every canonical name normalizeEmojiName() accepts must also be accepted ON CHAIN', async () => {
        // wrappers/emoji-table.json is the FROZEN namespace: policyHash() hashes
        // this file byte-for-byte and `npm run check:table` fails CI on drift, so
        // it is exactly the set the chain publishes as its ruleset. Every entry is
        // canonicalised through the signer's own normalizeEmojiName() and then
        // minted. Any entry the signer attests and the chain refuses is a V7-32
        // class defect: the front end offers a name the buyer can never own.
        const t = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf-8'));
        const raw: string[] = [];
        for (const cp of t.codepoints) raw.push(String.fromCodePoint(parseInt(cp.slice(2), 16)));
        for (const sq of t.sequences)
            raw.push(sq.split('-').map((h: string) => String.fromCodePoint(parseInt(h, 16))).join(''));

        // dedupe on the CANONICAL form: `U+2764` and `2764-fe0f` are two table
        // entries that canonicalise to the same name ❤️, and minting a name twice
        // is 434 (already taken), not a scan failure.
        const canon = new Map<string, string>();
        for (const r0 of raw) {
            const r = normalizeEmojiName(r0);
            if (r.ok && !canon.has(r.canonical)) canon.set(r.canonical, r0);
        }
        expect(canon.size).toBeGreaterThan(1800);

        const disagreements: { name: string; cps: string; bytes: string; exit: number }[] = [];
        let n = 0;
        for (const [name, origin] of canon) {
            // fresh stack every 400 mints: the names dict is the registrar's root
            // storage and a 1,800-entry map makes each get/set progressively
            // slower. Nothing under test depends on registry state.
            if (n % 400 === 0) await fresh();
            n++;
            const r = normalizeEmojiName(name);
            const exit = await mintExit(s, alice.address, r.canonical, r.emojiCount);
            if (exit !== 0) disagreements.push({
                name: r.canonical,
                cps: [...origin].map((c) => c.codePointAt(0)!.toString(16)).join('-'),
                bytes: Buffer.from(r.canonical, 'utf-8').toString('hex'),
                exit,
            });
        }
        // eslint-disable-next-line no-console
        console.log(`swept ${n} canonical names; disagreements:`, JSON.stringify(disagreements));

        // FINDING. Exactly one name in the entire frozen namespace is accepted by
        // the signer and refused by the chain: 😶‍🌫️ FACE IN CLOUDS,
        // U+1F636 U+200D U+1F32B U+FE0F.
        //
        // Its first codepoint is 😶 U+1F636 = F0 9F 98 B6, and R8-4 added 0xB6 to
        // the b3 == 0x98 line (survivor 😕). The byte scanner has no notion of
        // cluster, so it refuses the whole ZWJ sequence. The signer does have one:
        // normalizeEmojiName looks the confusable up on the WHOLE cluster
        // ("😶‍🌫" is not a key of VARIANT_TO_KEEP), so it attests happily.
        expect(disagreements.map((d) => d.name)).toEqual(['\u{1F636}‍\u{1F32B}️']);
        expect(disagreements[0].exit).toBe(ERR_CONFUSABLE);
    }, 900000);

    it('no false positive is created at the JOIN between two accepted units', async () => {
        // The single-unit sweep cannot see a window that straddles a codepoint
        // boundary. 400 randomly-built 2- and 3-unit names, drawn from the frozen
        // namespace, are minted so a boundary false positive would surface as a
        // 450 on a name every one of whose parts is individually fine.
        await fresh();
        const t = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf-8'));
        const raw: string[] = [];
        for (const cp of t.codepoints) raw.push(String.fromCodePoint(parseInt(cp.slice(2), 16)));
        for (const sq of t.sequences)
            raw.push(sq.split('-').map((h: string) => String.fromCodePoint(parseInt(h, 16))).join(''));
        const pool = [...new Set(raw.map((x) => normalizeEmojiName(x)).filter((r) => r.ok)
            .map((r) => r.canonical))].filter((c) => c !== '\u{1F636}' + ZWJ + '\u{1F32B}' + VS16);

        let seed = 0x9e3779b1;
        const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
        const bad: string[] = [];
        for (let i = 0; i < 400; i++) {
            const k = 2 + (i % 2);
            let n = '';
            for (let j = 0; j < k; j++) n += pool[Math.floor(rnd() * pool.length)];
            const r = normalizeEmojiName(n);
            if (!r.ok) continue;                       // length / count caps, not our business
            const exit = await mintExit(s, alice.address, r.canonical, r.emojiCount);
            if (exit !== 0 && exit !== 434) bad.push(`${r.canonical} ${Buffer.from(r.canonical, 'utf-8').toString('hex')} -> ${exit}`);
        }
        expect(bad).toEqual([]);
    }, 300000);

    it('😶‍🌫️ is the ONLY RGI unit containing a blocked codepoint that the signer accepts', async () => {
        // Bounds the blast radius without trusting the frozen table: every blocked
        // codepoint is combined with every accepted codepoint in the namespace, in
        // both orders, joined and adjacent — 335,916 candidates — and asked whether
        // the signer treats the result as ONE emoji.
        const t = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf-8'));
        const all: number[] = t.codepoints.map((c: string) => parseInt(c.slice(2), 16));
        const blocked = new Set<number>();
        for (const g of BLOCKED_GROUPS) for (const v of g.block) blocked.add(v.codePointAt(0)!);
        expect(blocked.size).toBe(63);

        const seg = new Intl.Segmenter('en', { granularity: 'grapheme' });
        const hits = new Set<string>();
        let tried = 0;
        for (const B of blocked) {
            const b = String.fromCodePoint(B);
            for (const E of all) {
                const e = String.fromCodePoint(E);
                for (const cand of [b + ZWJ + e, e + ZWJ + b, b + e, e + b]) {
                    tried++;
                    const r = normalizeEmojiName(cand);
                    if (r.ok && [...seg.segment(r.canonical)].length === 1) hits.add(cand);
                }
            }
        }
        expect(tried).toBeGreaterThan(300000);
        expect([...hits]).toEqual(['\u{1F636}' + ZWJ + '\u{1F32B}']);
    }, 300000);
});

// ===========================================================================
describe('R8-3/R8-4 · what the over-block costs a real buyer', () => {
    beforeAll(fresh);

    it('the signer attests 😶‍🌫️🚀, the buyer pays for a commit, and the reveal dies with 450', async () => {
        const name = normalizeEmojiName('\u{1F636}' + ZWJ + '\u{1F32B}' + '\u{1F680}');
        // 1. The single source of truth says this is a valid, priceable name.
        expect(name.ok).toBe(true);
        expect(name.emojiCount).toBe(2);          // Legendary tier, 20 GRAM first year

        const nameHash = regNameHash(name.canonical);
        const content = uriSuffixCell(name.canonical);
        const salt = 0xfeedn;

        const before = await alice.getBalance();
        // 2. The buyer commits. COMMIT_MIN_VALUE is 0.02 GRAM and the handler
        //    KEEPS it — the commitment is a permanent map entry the registrar pays
        //    rent on until someone sweeps it. There is no refund path for a
        //    commitment that is never revealed.
        const cRes = await alice.send({
            to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, salt, alice.address)),
        });
        expect(exitOf(cRes, s.registrar)).toBe(0);
        s.bc.now! += 120;

        // 3. The reveal — carrying the full 20 GRAM licence fee and a valid
        //    signature over the attested name — is refused by the byte scan.
        const rRes = await alice.send({
            to: s.registrar, value: GRAM('30'),
            body: revealBody({
                nameHash, salt, emojiCount: name.emojiCount, numYears: 1, newOwner: alice.address,
                name: name.canonical, content,
                signature: signAttestationV2(nameHash, name.emojiCount, content,
                                             s.signer.secretKey, 4102444800, s.registrar, alice.address),
            }),
        });
        expect(exitOf(rRes, s.registrar)).toBe(ERR_CONFUSABLE);

        // 4. Nothing was minted and the buyer is out of pocket. The name is
        //    unregisterable by ANY path — AdminMint and AdminImport call the same
        //    assertCanonicalName — so it is not a delay, it is permanent.
        const reg = await s.bc.runGetMethod(s.registrar, 'isRegistered',
            [{ type: 'int', value: nameHash } as any]);
        expect(reg.stackReader.readBigNumber()).toBe(0n);
        const after = await alice.getBalance();
        expect(after).toBeLessThan(before);
        // eslint-disable-next-line no-console
        console.log('buyer lost (nanoton):', (before - after).toString());

        expect(await mintExit(s, alice.address, name.canonical, name.emojiCount)).toBe(ERR_CONFUSABLE);
    }, 120000);
});
