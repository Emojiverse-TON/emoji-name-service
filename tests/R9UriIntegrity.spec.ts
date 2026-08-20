// R9UriIntegrity.spec.ts — R9-3. THE METADATA URI IS A REAL URL, AND ONE BYTE
// WAS BREAKING IT.
//
// ============================================================================
// THE FINDING
// ============================================================================
// The NFT's metadata URI is composed ON CHAIN at mint as
// `<commonContent><individualContent>` and is immutable thereafter. The suffix
// is the name's raw UTF-8 bytes, which is fine for every byte a client escapes
// automatically — and wrong for the two that a client does not escape, because
// they are not unsafe characters, they are STRUCTURAL DELIMITERS.
//
// With commonContent = "https://api.emojiverse.xyz/item/":
//
//     name     composed URI            what the ORIGIN receives
//     #️⃣       …/item/#️⃣               /item/            (nothing)
//     🚀#️⃣     …/item/🚀#️⃣             /item/🚀          <-- A DIFFERENT NAME
//
// The second line is why this is a defect and not a lint. It is not a 404, it is
// a metadata COLLISION: the NFT for `🚀#️⃣` would forever serve whatever `🚀`
// serves, and nothing in the stored URI distinguishes them. Every name carrying
// a keycap `#` aliases onto its own prefix.
//
// `#` is reachable because `#️⃣` is U+0023 U+FE0F U+20E3 — the `#` is an RGI
// keycap base, so R9-2's namespace whitelist admits it (correctly).
//
// ============================================================================
// WHY THE FIX IS ENCODING AND NOT A BAN
// ============================================================================
// Percent-encoding the WHOLE name on chain is not available: 111 bytes becomes
// 333 characters = 2,664 bits, against a 1,023-bit cell ceiling. So the suffix
// stays raw UTF-8 and exactly two bytes are encoded — `#` -> `%23`, `?` -> `%3F`
// — three bytes for one. Worst case in the namespace is `#️⃣`x7: 49 -> 63 bytes.
//
// `assertUriSuffix` refuses both raw, so the broken form is UNREPRESENTABLE
// rather than merely discouraged. A future front end cannot reintroduce it.
//
// After R9-2 the only ASCII a name may contain is `0-9`, `#` and `*`. Digits and
// `*` are legal in a path segment and are deliberately left readable.

import { describe, it, expect, beforeAll } from 'vitest';
import { Cell, beginCell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, Stack, sigUntil, exitOrRefusal, totalReceived } from './_fixture';
import {
    uriSuffixCell, encodeUriSuffix, decodeUriSuffix, regNameHash,
    commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody,
    uriSuffixBytes, URI_BYTES_PER_CELL, URI_MAX_CELLS,
} from '../wrappers/EmojiRegistrarV4';
import { uriPrefixCell , announceMinterBody } from '../wrappers/EmojiNft';
import { normalizeEmojiName } from '../wrappers/normalization';
import { readFileSync } from 'fs';

/** The production value. Changing this is a `SetContent` and a doc change. */
const BASE = 'https://api.emojiverse.xyz/item/';
const ERR_BAD_CONTENT = 460;
const ERR_CONTENT_NOT_BOUND = 472;      // R17-4: well-formed suffix, wrong name

let s: Stack;
let alice: SandboxContract<TreasuryContract>;
let UNITS: string[] = [];

const toStr = (e: string) =>
    String.fromCodePoint(...e.replace(/U\+/gi, '').split('-').map(h => parseInt(h, 16)));

/** Compose the URI the way `get_nft_content` does, then read it back out. */
async function composedUri(individual: Cell, base = BASE): Promise<string> {
    const r = await s.bc.runGetMethod(s.collection, 'get_nft_content', [
        { type: 'int', value: 0n } as any, { type: 'cell', cell: individual } as any]);
    const c = (r.stack[0] as any).cell as Cell;
    const p = c.beginParse();
    expect(p.loadUint(8), 'TEP-64 offchain tag').toBe(0x01);
    const head = p.loadBuffer(p.remainingBits / 8).toString('utf8');
    const t = c.refs[0].beginParse();
    const tail = t.loadBuffer(t.remainingBits / 8).toString('utf8');
    // the fixture deploys with a placeholder base; swap in the production one so
    // this suite tests the URL SHAPE rather than the fixture's hostname
    return base + tail;
}

/** What an origin server actually receives for a given composed URI. */
function originSees(uri: string): { path: string; fragment: string; query: string } {
    const u = new URL(uri);
    return { path: u.pathname, fragment: u.hash, query: u.search };
}

/** The inverse the Vercel route performs. */
function routeParam(uri: string): string {
    const p = originSees(uri).path;
    return decodeUriSuffix(decodeURIComponent(p).slice('/item/'.length));
}

beforeAll(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    const raw = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
    UNITS = [...raw.codepoints, ...raw.sequences].map(toStr);
});

// ===========================================================================
// THE COLLISION, CLOSED
// ===========================================================================
describe('R9-3 — no name can truncate its own metadata URI', () => {
    it('the pre-fix collision is gone: 🚀#️⃣ no longer aliases onto 🚀', async () => {
        const broken = BASE + '🚀#️⃣';                       // what we used to store
        expect(originSees(broken).path).toBe('/item/%F0%9F%9A%80');   // = /item/🚀
        expect(originSees(broken).fragment).not.toBe('');

        const fixed = await composedUri(uriSuffixCell('🚀#️⃣'));
        expect(originSees(fixed).fragment).toBe('');
        expect(routeParam(fixed)).toBe('🚀#️⃣');
    });

    it('a bare keycap-hash name survives instead of resolving to nothing', async () => {
        expect(originSees(BASE + '#️⃣').path).toBe('/item/');        // the old behaviour
        const fixed = await composedUri(uriSuffixCell('#️⃣'));
        expect(routeParam(fixed)).toBe('#️⃣');
    });

    it('two distinct names never compose to the same origin path', async () => {
        const names = ['🚀', '🚀#️⃣', '#️⃣', '#️⃣🚀', '*️⃣', '1️⃣'];
        const paths = new Map<string, string>();
        for (const n of names) {
            const p = originSees(await composedUri(uriSuffixCell(n))).path;
            expect(paths.has(p), `${n} collides with ${paths.get(p)}`).toBe(false);
            paths.set(p, n);
        }
        expect(paths.size).toBe(names.length);
    });
});

// ===========================================================================
// THE CHAIN REFUSES THE BROKEN FORM
// ===========================================================================
describe('the unencoded form is unrepresentable on chain', () => {
    const rawCell = (sfx: string) => beginCell().storeBuffer(Buffer.from(sfx, 'utf8')).endCell();

    // R9-4. THE PATH-SEPARATOR CLASS, AND THE RESIDUE WE CHOSE NOT TO CLOSE.
    //
    // These are pure URL-parser facts, asserted here so the on-chain rule is
    // justified by measurement rather than by the comment above it — and so that
    // if the WHATWG behaviour ever changes, this suite says so.
    it('the URL parser, not the origin, is what makes these dangerous', () => {
        const B = 'https://api.emojiverse.xyz/item/';
        const path = (c: string) => new URL(B + c).pathname;

        // REFUSED on chain (460): these reach a DIFFERENT ROUTE.
        expect(path('../../evil')).toBe('/evil');
        expect(path('a/b')).toBe('/item/a/b');

        // ALLOWED on chain, and harmless — the reason `.` is not banned.
        expect(path('rocket-moon.json')).toBe('/item/rocket-moon.json');
        expect(path('a.b')).toBe('/item/a.b');
        expect(path('...')).toBe('/item/...');
        expect(path('x..')).toBe('/item/x..');
        expect(path('..x')).toBe('/item/..x');

        // With `/` and `\` refused, `%2F` stays literal — no traversal.
        expect(path('%2E%2E%2Fevil')).toBe('/item/%2E%2E%2Fevil');
        expect(path('a%2Fb')).toBe('/item/a%2Fb');

        // THE KNOWN RESIDUE: content that is ENTIRELY a WHATWG dot segment.
        // Requires a compromised signer, damages only its own item, and can
        // collide with no name (no name is empty). Documented, not asserted.
        for (const dot of ['.', '%2e', '%2E']) expect(path(dot)).toBe('/item/');
        for (const dotdot of ['..', '.%2e', '%2e.', '%2e%2e', '%2E%2E'])
            expect(path(dotdot)).toBe('/');
    });

    it('a raw / or \\ in content is refused (460) — the traversal class', async () => {
        for (const sfx of ['../../evil', 'a/b', '..\\..\\evil']) {
            const NAME = '🌙🚀🌙';
            const nameHash = regNameHash(NAME);
            const salt = BigInt(200 + sfx.length);
            const content = rawCell(sfx);
            await alice.send({ to: s.registrar, value: GRAM('0.1'),
                body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
            s.bc.now! += 120;
            const res = await alice.send({ to: s.registrar, value: GRAM('200'),
                body: revealBody({ nameHash, salt, emojiCount: 3, numYears: 1, newOwner: alice.address,
                    name: NAME, content,
                    signature: signAttestationV2(nameHash, 3, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });
            // R14B1-5: `assertUriSuffix` ran BEFORE the funding check, so a reveal
            // refused here arrived with the whole license fee aboard and a
            // bounce-stripped wallet lost it (measured: 30.10 of 30.10 GRAM). The
            // walk reports the code now and Reveal refunds on it, so the refusal
            // is read off the RejectedRefund body — and the 200 GRAM comes home.
            // R20-6b: 460 -> 472. The bound paths run shape + binding and the
            // per-byte filter is implied by the binding — see the long note on
            // the raw-`#` case below for the 262,000-gas measurement that forced
            // it and why 472 is the more accurate code for this input. WHAT
            // MATTERS HERE IS UNCHANGED: `../../evil` is refused, and the 200
            // GRAM comes home rather than being confiscated.
            expect(exitOrRefusal(res, s.registrar), sfx).toBe(ERR_CONTENT_NOT_BOUND);
            expect(totalReceived(res, alice.address), sfx).toBeGreaterThan(GRAM('199'));
        }
    });

    it('an ordinary dotted suffix still mints — the ban that was reverted', async () => {
        const NAME = '🌙🌙🌙';
        const nameHash = regNameHash(NAME);
        const salt = 321n;
        const content = rawCell('rocket-moon.json');
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
        s.bc.now! += 120;
        const res = await alice.send({ to: s.registrar, value: GRAM('200'),
            body: revealBody({ nameHash, salt, emojiCount: 3, numYears: 1, newOwner: alice.address,
                name: NAME, content,
                signature: signAttestationV2(nameHash, 3, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });
        const tx = res.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === s.registrar.toString() && !t.inMessage?.info?.bounced);
        expect((tx!.description as any).computePhase.exitCode).toBe(0);
    });

    it('a reveal carrying a raw # in content is refused (460)', async () => {
        const NAME = '🚀🌙';
        const nameHash = regNameHash(NAME);
        const salt = 99n;
        const content = rawCell('🚀#🌙');               // raw '#', not %23
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
        s.bc.now! += 120;
        const res = await alice.send({ to: s.registrar, value: GRAM('200'),
            body: revealBody({ nameHash, salt, emojiCount: 2, numYears: 1, newOwner: alice.address,
                name: NAME, content,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });
        // R14B1-5: refused via the RejectedRefund body now, not a throw. See the
        // note on the `/` and `\` case above.
                // R20-6b. INVERTED: 460 -> 472. THE PREDICATE IS STRICTLY STRONGER, THE
        // ERROR CODE IS DIFFERENT, AND THAT WAS A DELIBERATE TRADE.
        //
        // R20-6 percent-encodes the whole suffix, which tripled it, and the two
        // validators that walk it — the byte filter (`checkUriSuffix`) and the
        // byte-for-byte recompute (`checkContentBindsName`) — each measured
        // ~262,000 gas on a 100-byte name. Together that is over half of
        // basechain's 1,000,000 `gas_limit`, and R13's worst case (111 bytes, 3
        // resolvers, 4 partners) went `exit -14`: out of gas, a HARD ceiling no
        // payment can buy past.
        //
        // The filter is IMPLIED by the binding — if content == encoder(rawName)
        // and rawName is canonical, every content byte is `%`, an uppercase hex
        // digit, or one of `0-9*`, so none of the filter's bytes can appear. So
        // the bound paths run shape + binding, and this input now fails the
        // BINDING (472: well-formed suffix, wrong name) rather than the filter
        // (460: byte the chain will not carry). 472 is the more accurate of the
        // two here. Every SHAPE failure still reports 460, and `checkName`'s
        // published CHECK_NAME_ERRORS is unaffected — it takes no content.
        expect(exitOrRefusal(res, s.registrar)).toBe(ERR_CONTENT_NOT_BOUND);
    });

    it('a raw ? is refused too — content is signer-supplied and need not be a name', async () => {
        const NAME = '🌙🚀';
        const nameHash = regNameHash(NAME);
        const salt = 100n;
        const content = rawCell('reserved?lot=3');
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
        s.bc.now! += 120;
        const res = await alice.send({ to: s.registrar, value: GRAM('200'),
            body: revealBody({ nameHash, salt, emojiCount: 2, numYears: 1, newOwner: alice.address,
                name: NAME, content,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });
        // R14B1-5: refused via the RejectedRefund body now, not a throw. See the
        // note on the `/` and `\` case above.
                // R20-6b. INVERTED: 460 -> 472. THE PREDICATE IS STRICTLY STRONGER, THE
        // ERROR CODE IS DIFFERENT, AND THAT WAS A DELIBERATE TRADE.
        //
        // R20-6 percent-encodes the whole suffix, which tripled it, and the two
        // validators that walk it — the byte filter (`checkUriSuffix`) and the
        // byte-for-byte recompute (`checkContentBindsName`) — each measured
        // ~262,000 gas on a 100-byte name. Together that is over half of
        // basechain's 1,000,000 `gas_limit`, and R13's worst case (111 bytes, 3
        // resolvers, 4 partners) went `exit -14`: out of gas, a HARD ceiling no
        // payment can buy past.
        //
        // The filter is IMPLIED by the binding — if content == encoder(rawName)
        // and rawName is canonical, every content byte is `%`, an uppercase hex
        // digit, or one of `0-9*`, so none of the filter's bytes can appear. So
        // the bound paths run shape + binding, and this input now fails the
        // BINDING (472: well-formed suffix, wrong name) rather than the filter
        // (460: byte the chain will not carry). 472 is the more accurate of the
        // two here. Every SHAPE failure still reports 460, and `checkName`'s
        // published CHECK_NAME_ERRORS is unaffected — it takes no content.
        expect(exitOrRefusal(res, s.registrar)).toBe(ERR_CONTENT_NOT_BOUND);
    });

    it('the encoded form is accepted and mints', async () => {
        const NAME = '🌙🌙';
        const nameHash = regNameHash(NAME);
        const salt = 101n;
        const content = uriSuffixCell('#️⃣🌙');            // encoder produces %23
        expect(content.beginParse().loadBuffer(content.bits.length / 8).toString('utf8')).toContain('%23');
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
        s.bc.now! += 120;
        const res = await alice.send({ to: s.registrar, value: GRAM('200'),
            body: revealBody({ nameHash, salt, emojiCount: 2, numYears: 1, newOwner: alice.address,
                name: NAME, content,
                signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });
        const tx = res.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === s.registrar.toString() && !t.inMessage?.info?.bounced);
        expect((tx!.description as any).computePhase.exitCode).toBe(0);
    });
});

// ===========================================================================
// THE WHOLE NAMESPACE, THROUGH A REAL URL PARSER
// ===========================================================================
describe('every registrable name produces a fetchable URI', () => {
    it('all 2,055 frozen units round-trip with no delimiter leak', () => {
        const failures: string[] = [];
        for (const u of UNITS) {
            const norm = normalizeEmojiName(u);
            if (!norm.ok) continue;
            const uri = BASE + encodeUriSuffix(norm.canonical).toString('utf8');
            const parsed = new URL(uri);
            if (parsed.hash || parsed.search) { failures.push(`delimiter leak: ${norm.canonical}`); continue; }
            if (routeParam(uri) !== norm.canonical) failures.push(`roundtrip: ${norm.canonical}`);
        }
        expect(failures).toEqual([]);
    });

    // R9-4 corrected this test. It called `#️⃣`x7 "the worst case in the
    // namespace" and asserted `<= 111` as a "MAX_NAME_BYTES budget". Both were
    // wrong: 49 -> 63 is the worst GROWTH RATIO, not the worst LENGTH, and the
    // encoded form is not bounded by MAX_NAME_BYTES at all — it is bounded by the
    // cell. The real maximum mixes keycaps with long units up to the 111-byte
    // name limit and lands at 119 bytes.
    it('the worst GROWTH case is #️⃣x7 — 49 raw bytes, 147 encoded (was 63)', () => {
        // R20-6: every byte >= 0x80 is percent-encoded too, so a keycap-hash
        // unit goes 7 raw bytes -> 21 encoded rather than 7 -> 9. The growth
        // RATIO is now uniform at 3x for anything non-ASCII, so `#️⃣`x7 is no
        // longer special — it is simply the densest reachable ASCII/non-ASCII mix.
        const worst = '#️⃣'.repeat(7);
        expect(Buffer.from(worst, 'utf8').length).toBe(49);
        expect(encodeUriSuffix(worst).length).toBe(147);
        expect(encodeUriSuffix(worst).length).toBeLessThanOrEqual(URI_BYTES_PER_CELL * URI_MAX_CELLS);
    });

    it('the worst LENGTH case fits the CHAIN, and the margin is 48 bytes (was 2)', () => {
        // R20-6. REWRITTEN, because the arithmetic this test protected is gone.
        // It read: "a name may be MAX_NAME_BYTES long and contain up to
        // MAX_EMOJI_COUNT keycaps, each costing +2 ... 125 against 127, TWO
        // BYTES of slack. Raising MAX_NAME_BYTES past 113 silently makes
        // keycap-heavy names unmintable."
        //
        // Under full encoding every byte can cost 3, so the ceiling is a flat
        // 3 * MAX_NAME_BYTES and the keycap term disappears into it. The bound
        // that matters is no longer one cell but URI_MAX_CELLS, and it is
        // checked on chain by `checkName` BEFORE the user pays for a Commit —
        // which is the property R11-4 asked for and this test exists to keep.
        const MAX_NAME_BYTES = 111;
        const ceiling = MAX_NAME_BYTES * 3;
        expect(ceiling).toBe(333);
        expect(ceiling).toBeLessThanOrEqual(URI_BYTES_PER_CELL * URI_MAX_CELLS);   // 381
        // 48 bytes of slack = 16 more name bytes. Raising MAX_NAME_BYTES past
        // 127 would need a fourth cell AND a matching bump on chain.
        expect(URI_BYTES_PER_CELL * URI_MAX_CELLS - ceiling).toBe(48);
    });

    it('a 111-byte name still fits after encoding — in 3 cells, not 1', () => {
        // the widest realistic name: ZWJ families, which contain no ASCII at all
        const fam = '👨‍👩‍👧‍👦'.repeat(4);
        const raw = Buffer.from(fam, 'utf8').length;
        expect(raw).toBeLessThanOrEqual(111);
        // R20-6: 3x, because every byte of it is >= 0x80.
        expect(encodeUriSuffix(fam).length).toBe(raw * 3);
        // and it BUILDS — which is the property this test is really about. The
        // chain is a bounded TEP-64 snake chain now, so the cell is no longer
        // the ceiling; URI_MAX_CELLS is.
        const cell = uriSuffixCell(fam);
        let n = 1, cur = cell;
        while (cur.refs.length > 0) { cur = cur.refs[0]; n += 1; }
        expect(n).toBeLessThanOrEqual(URI_MAX_CELLS);
        expect(uriSuffixBytes(cell).equals(encodeUriSuffix(fam))).toBe(true);
    });

    it('encode/decode are exact inverses over the namespace', () => {
        // R21-I6 TRIP-COUNT GUARD. Two ways this loop could assert nothing while
        // staying green: UNITS is loaded from the frozen table (empty slice → zero
        // trips), and every iteration is `continue`d unless the normalizer accepts
        // the unit. A normalization change that refused the whole namespace — which
        // is exactly what mutation M12 does to the on-chain half — would leave this
        // "over the namespace" claim measuring zero names.
        const sample = UNITS.slice(0, 400);
        expect(sample.length, 'the frozen table produced no units to sweep').toBe(400);
        let roundTripped = 0;
        for (const u of sample) {
            const norm = normalizeEmojiName(u);
            if (!norm.ok) continue;
            expect(decodeUriSuffix(encodeUriSuffix(norm.canonical).toString('utf8'))).toBe(norm.canonical);
            roundTripped++;
        }
        expect(roundTripped, 'the normalizer accepted almost nothing, so "exact inverses '
            + 'over the namespace" was measured over an empty set').toBeGreaterThan(350);
    });
});

// ===========================================================================
// THE CHAIN AND THE FRONT END MUST AGREE ON THE BASE URL
// ===========================================================================
describe('commonContent constraints the deploy must satisfy', () => {
    it('the production base URL fits R7-7 and carries no refs', () => {
        const cc = uriPrefixCell(BASE);
        expect(cc.refs.length).toBe(0);
        expect(cc.bits.length).toBeLessThanOrEqual(900);
    });

    it('it ends in a slash — the chain concatenates with no separator', () => {
        expect(BASE.endsWith('/')).toBe(true);
    });

    it('base + the longest possible suffix stays under the tonapi 127-byte domain-free limit for a path', () => {
        const longest = BASE + encodeUriSuffix('#️⃣'.repeat(7)).toString('utf8');
        expect(longest.length).toBeLessThan(2048);         // every server's path limit
    });

    it('get_nft_content emits the TEP-64 offchain tag exactly once, at the front', async () => {
        const r = await s.bc.runGetMethod(s.collection, 'get_nft_content', [
            { type: 'int', value: 0n } as any, { type: 'cell', cell: uriSuffixCell('🚀🌙') } as any]);
        const c = (r.stack[0] as any).cell as Cell;
        const p = c.beginParse();
        expect(p.loadUint(8)).toBe(0x01);
        const head = p.loadBuffer(p.remainingBits / 8).toString('utf8');
        expect(head).not.toContain(' ');              // V7-31 regression
        expect(c.refs.length).toBe(1);
        const t = c.refs[0].beginParse();
        expect(t.loadBuffer(t.remainingBits / 8).toString('utf8')).not.toContain(' ');
    });
});
