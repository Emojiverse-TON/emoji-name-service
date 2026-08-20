// R18-E — NAMESPACE AND ISSUANCE: E1 (tonapi length landmines), E2 (VS-16),
// E3 (metadata bound to the name), E4 (auction term starts at the hammer).
//
// THE ACCEPTANCE CRITERION FOR E2 AND E3 IS THE CORPUS, NOT THE PROBE. A namespace
// rule that refuses one legitimate name puts an unmintable entry inside the frozen,
// policy-hashed table — which is a worse outcome than the homograph it prevents
// (this is exactly why R17-29's clause (c) was refuted). So every rule here is
// driven against all 2,055 frozen units and a generated multi-unit spread, and the
// breakage count must be 0.
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'fs';
import { beginCell, Cell, Address } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import {
    deployStack, Stack, GRAM, YEAR, GRACE, ERR, regNameHash, nameCell, uriSuffixCell,
    signAttestationV2, ATT_PURPOSE, sigUntil, exitOf, refusal, genSingle, getInt,
    MIN_AUCTION_START_BID, AUCTION_SETTLE_VALUE,
} from './_r18r';
import {
    commitBody, commitmentHash, revealBody, adminMintBody, startAuctionBody, placeBidBody,
    settleAuctionBody, encodeUriSuffix, URI_BYTES_PER_CELL, URI_MAX_CELLS,
} from '../../../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName } from '../../../wrappers/normalization';
// R18 revert: the 48/52 rule lives HERE now, in the mutable off-chain layer.
import { TONAPI_BANNED_BYTE_LENGTHS } from '../../../integration/tonapi/emojiNames';

const toStr = (e: string) =>
    String.fromCodePoint(...e.replace(/U\+/gi, '').split('-').map(h => parseInt(h, 16)));
const esc = (s: string) => [...s].map(c => 'U+' + c.codePointAt(0)!.toString(16)).join(' ');

let s: Stack;
let UNITS: string[] = [];

beforeAll(async () => {
    s = await deployStack();
    const raw = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
    UNITS = [...raw.codepoints, ...raw.sequences].map(toStr);
});

/**
 * The published oracle: the same walk `Reveal` runs, minus the payment. A
 * non-zero exit arrives as a thrown sandbox error, so it is unwrapped here —
 * same shape as tests/R9NamespaceFloor.spec.ts, which drives the whole corpus
 * through this getter already.
 */
async function check(name: string, units: number): Promise<number> {
    try {
        const r = await s.bc.runGetMethod(s.registrar, 'checkName',
            [{ type: 'cell', cell: nameCell(name) } as any, { type: 'int', value: BigInt(units) } as any]);
        return r.exitCode;
    } catch (e: any) {
        const m = /exit_code: (-?\d+)/.exec(e.message ?? '');
        return e.exitCode ?? (m ? +m[1] : -999);
    }
}

// ===========================================================================
// E2 — VS-16, clauses (a) and (b) ONLY
// ===========================================================================
describe('E2 — VS-16 stacking and VS-16 opening the name (R17-29 a+b)', () => {
    it('refuses a SECOND VS-16 stacked on the same base (471)', async () => {
        // 2764 FE0F FE0F — measured exit 0 on C4158D2EB4D807B4.
        // Escapes, not literals: a doubled VS-16 does not survive a copy-paste.
        expect(await check('❤️️', 1)).toBe(ERR.badVariationSelector);
        // and on a base that is neither a confusable nor a keycap
        expect(await check('\u{1F44D}️️', 1)).toBe(ERR.badVariationSelector);
        // the single-VS-16 form of each is still fine
        expect(await check('❤️', 1)).toBe(0);
        expect(await check('\u{1F44D}️', 1)).toBe(0);
    });

    it('refuses VS-16 OPENING the name (471)', async () => {
        // FE0F 2764 — measured exit 0 on C4158D2EB4D807B4.
        expect(await check('️❤', 1)).toBe(ERR.badVariationSelector);
        expect(await check('️❤️', 1)).toBe(ERR.badVariationSelector);
        expect(await check('️\u{1F680}', 1)).toBe(ERR.badVariationSelector);
    });

    it('the ❤️🚀 insertion family collapses from 7,770 to the 4 R17-29 predicts', async () => {
        // Every string built by inserting k copies of FE0F into the three slots of
        // "2764 1F680". Accepted forms after the fix must be exactly the four the
        // refuter measured: {}, {slot1}, {slot2}, {slot1+slot2} — i.e. at most one
        // FE0F per slot, never leading (slot 0), never doubled.
        const base = ['❤', '\u{1F680}'];
        const accepted: string[] = [];
        for (let a = 0; a <= 2; a++) for (let b = 0; b <= 2; b++) for (let c = 0; c <= 2; c++) {
            const str = '️'.repeat(a) + base[0] + '️'.repeat(b) + base[1] + '️'.repeat(c);
            if (await check(str, 2) === 0) accepted.push(esc(str));
        }
        expect(accepted.length, `accepted: ${JSON.stringify(accepted, null, 1)}`).toBe(4);
        // and none of the four begins with a variation selector
        for (const a of accepted) expect(a.startsWith('U+fe0f')).toBe(false);
    });

    it('CORPUS: all 2,055 frozen units still pass — the clause-(c) breakage is 0', async () => {
        const rejected: { unit: string; exit: number }[] = [];
        for (const u of UNITS) {
            const norm = normalizeEmojiName(u);
            if (!norm.ok) continue;
            const exit = await check(norm.canonical, norm.emojiCount);
            if (exit !== 0) rejected.push({ unit: esc(u), exit });
        }
        // The 16 names clause (c) would have broken are all of the form
        // `<base> FE0F 200D <base> FE0F`; they must be in the ACCEPTED set.
        for (const n of ['\u{1F441}️‍\u{1F5E8}️', '\u{1F3CB}️‍♀️',
                         '\u{1F575}️‍♂️', '\u{1F3F3}️‍⚧️']) {
            const norm = normalizeEmojiName(n);
            expect(norm.ok, `off-chain rejected ${esc(n)}`).toBe(true);
            expect(await check(norm.canonical, norm.emojiCount),
                   `clause-(c) casualty ${esc(n)} rejected on chain`).toBe(0);
        }
        expect(rejected, `${rejected.length}/${UNITS.length} frozen units refused`).toEqual([]);
    }, 600_000);

    it('CORPUS: generated multi-unit names across the whole table still pass', async () => {
        const rejected: { name: string; exit: number }[] = [];
        let tried = 0;
        for (let len = 2; len <= 7; len++) {
            for (let start = 0; start < UNITS.length; start += 97) {
                const parts: string[] = [];
                for (let k = 0; k < len; k++) parts.push(UNITS[(start + k * 313) % UNITS.length]);
                const norm = normalizeEmojiName(parts.join(''));
                if (!norm.ok) continue;
                // E1 forbids four byte lengths; those are a deliberate namespace
                // cost and are counted separately below, not here.
                const nb = Buffer.byteLength(norm.canonical, 'utf8');
                if (nb === 33 || nb === 37 || nb === 42 || nb === 46) continue;
                tried += 1;
                const exit = await check(norm.canonical, norm.emojiCount);
                if (exit !== 0) rejected.push({ name: esc(norm.canonical), exit });
            }
        }
        expect(tried).toBeGreaterThan(50);
        expect(rejected, `${rejected.length}/${tried} generated names refused`).toEqual([]);
    }, 600_000);
});

// ===========================================================================
// E1 — the four tonapi byte lengths
//
// R18 SHIPPED THIS RULE ON CHAIN, THEN REVERTED IT, AND THE REVERT IS THE
// FINDING. Quoted from R18_FIX_ROUND.md § "Three fixes deliberately not shipped":
//
//   "The DNS-hostile length rule (48/52 bytes), reverted after being applied.
//    This is one vendor's input-validation quirk, not a property of TON or this
//    namespace — and an immutable contract must not carry another party's bug,
//    because the day tonapi relaxes the check those four byte-lengths stay dead
//    forever. It cost 11.4% of the adversarial multi-unit names in this repo's
//    own fuzz corpora. And normalization.ts did not mirror it, so the signer
//    attested names the chain then refused — the exact V7-32 class the mirror
//    exists to prevent."
//
// `ERR_BAD_DNS_LENGTH = 470` is held RESERVED so the number is never reused, and
// the constraint now lives where a mutable layer can retire it:
// integration/tonapi/emojiNames.ts, TONAPI_BANNED_BYTE_LENGTHS.
//
// The tests below are inverted rather than deleted. A reverted rule needs a pin
// as much as a shipped one does — more, because the way it comes back is
// somebody re-adding it in good faith.
// ===========================================================================
describe('E1 — the DNS length landmines {33, 37, 42, 46} are OFF CHAIN (R18 revert)', () => {
    it('the chain refuses NONE of the four lengths — the rule is not on chain', async () => {
        // Build names of a target byte length out of 4-byte emoji + 3-byte emoji.
        // 33 = 3*4 + 7*3 is not achievable with our units; use ZWJ-free padding:
        // 4a + 3b = L with a,b >= 0. 33 = 4*3+3*7 -> 10 units, over the cap. So
        // drive the rule through the getter's own path with synthetic byte strings
        // built from single-codepoint units of known width.
        const four = '\u{1F680}';            // 4 bytes, 1 unit
        const three = '❤️';        // 2764 FE0F = 3 + 3 = 6 bytes, 1 unit
        // 2 units: 4 + 6 = 10 ... the reachable lengths at <= 7 units are sparse,
        // so assert the RULE directly on a hand-built length instead: a 7-unit name
        // whose byte length we choose by mixing widths.
        const widths: { s: string; b: number }[] = [
            { s: '\u{1F680}', b: 4 },                     // rocket
            { s: '❤️', b: 6 },                  // heart + VS16
            { s: '\u{1F1FA}\u{1F1F8}', b: 8 },            // flag (2 RI)
            { s: '1️⃣', b: 7 },            // keycap 1
        ];
        // enumerate all multisets of <= 7 units and record the byte lengths hit
        const seen = new Map<number, string>();
        const rec = (parts: string[], bytes: number) => {
            if (parts.length >= 1 && !seen.has(bytes)) seen.set(bytes, parts.join(''));
            if (parts.length === 7) return;
            for (const w of widths) rec([...parts, w.s], bytes + w.b);
        };
        rec([], 0);

        const forbidden = [33, 37, 42, 46];
        let checkedForbidden = 0;
        for (const L of forbidden) {
            const name = seen.get(L);
            if (!name) continue;
            const norm = normalizeEmojiName(name);
            if (!norm.ok) continue;
            // INVERTED. These names are LEGITIMATE and the chain mints them.
            expect(await check(norm.canonical, norm.emojiCount),
                   `${L}-byte name ${esc(name)} must be accepted on chain`).toBe(0);
            checkedForbidden += 1;
        }
        expect(checkedForbidden, 'no reachable name at a former landmine length — pin untested')
            .toBeGreaterThan(0);
        console.log(`\n  ${checkedForbidden} of the four former landmine lengths are reachable, `
                  + `and the chain accepts all of them.`);

        // and 470 is never raised by ANY length the namespace can produce
        const wrongly: string[] = [];
        for (const [L, name] of seen) {
            const norm = normalizeEmojiName(name);
            if (!norm.ok) continue;
            if (await check(norm.canonical, norm.emojiCount) === ERR.badDnsLength) {
                wrongly.push(`${L}: ${esc(name)}`);
            }
        }
        expect(wrongly, 'ERR_BAD_DNS_LENGTH is RESERVED and must never be thrown').toEqual([]);
        // and the constraint really does exist, in the layer that can retire it
        expect([...TONAPI_BANNED_BYTE_LENGTHS]).toEqual([48, 52]);
    }, 300_000);

    it('CORPUS: how many frozen single units land on a forbidden length', () => {
        const hits = UNITS.filter(u => {
            const n = Buffer.byteLength(u, 'utf8');
            return n === 33 || n === 37 || n === 42 || n === 46;
        });
        // Reported rather than asserted to zero: this WAS the measured namespace
        // cost of the rule at the 1-unit tier. With the rule off chain it is a
        // count of names the OFF-CHAIN gate types an error for, and nothing more.
        expect(hits.map(esc)).toEqual([]);
    });

    it('a paid Reveal at a former landmine length MINTS, and keeps nothing back', async () => {
        const alice = await s.bc.treasury('e1alice');
        // 42 bytes: 7 x 6-byte units (2764 FE0F)... identical units are fine, the
        // name is 7 hearts, which is a real registrable shape.
        const name = '❤️'.repeat(7);
        expect(Buffer.byteLength(name, 'utf8')).toBe(42);
        const h = regNameHash(name);
        const salt = 42n;
        const cmt = commitmentHash(h, salt, alice.address);
        await alice.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(cmt) });
        s.bc.now = (s.bc.now as number) + 120;
        const until = sigUntil(s.bc);
        const before = await s.bc.getContract(alice.address);
        const r = await alice.send({ to: s.registrar, value: GRAM('30'), body: revealBody({
            nameHash: h, salt, emojiCount: 7, numYears: 1, sigValidUntil: until,
            newOwner: alice.address, name, content: uriSuffixCell(name),
            signature: signAttestationV2(h, 7, uriSuffixCell(name), s.signer.secretKey, until, s.registrar, alice.address),
        }) });
        // INVERTED. This asserted 470 and a full refund. The name is legitimate,
        // so the honest outcome is a MINT — and the buyer paying for one.
        // `refusal()` falls back to the exit code when no RejectedRefund was
        // emitted, so 0 here means "no refusal, and the compute phase was clean".
        expect(exitOf(r, s.registrar)).toBe(0);
        expect(refusal(r, s.registrar)).toBe(0);
        // The name is REGISTERED — the outcome a refund would have denied it.
        const expiry = await getInt(s.bc, s.registrar, 'expiryOf', [{ type: 'int', value: h } as any]);
        const owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
        console.log(`  42-byte name ${esc(name)} REGISTERED: expiry ${expiry}, owner set ${owner !== null}`);
        expect(expiry).toBeGreaterThan(0n);
        expect(owner!.equals(alice.address)).toBe(true);
    });
});

// ===========================================================================
// E3 — the metadata URI is bound to the name
// ===========================================================================
describe('E3 — metadata bound to the name (R17-4)', () => {
    it('CORPUS: the shipping encoder satisfies the on-chain binding for every frozen unit', async () => {
        // The on-chain check is the inverse of `encodeUriSuffix`. Verify the two
        // agree over the whole corpus by construction, then prove the chain agrees
        // on a sample (the full on-chain sweep is the paid-path test below).
        //
        // R20-6 widened the encoder: every byte >= 0x80 is percent-encoded too, so
        // the URI is ASCII as TEP-64 requires. The ceiling moved with it — the
        // suffix is now a bounded TEP-64 snake chain of up to URI_MAX_CELLS, which
        // is what keeps the two-tag-flag names (252 encoded bytes) mintable. The
        // full on-chain sweep of all 2,055 units plus a multi-unit spread lives in
        // audit/round20/uri/U1_ascii_corpus.spec.ts; this stays as the
        // by-construction mirror it always was.
        const mismatched: string[] = [];
        const hex = (v: number) => (v < 10 ? 0x30 + v : 0x41 + v - 10);
        for (const u of UNITS) {
            const norm = normalizeEmojiName(u);
            if (!norm.ok) continue;
            const enc = encodeUriSuffix(norm.canonical);
            // re-derive what the contract computes, byte for byte
            const expected: number[] = [];
            for (const b of Buffer.from(norm.canonical, 'utf-8')) {
                if (b === 0x23 || b === 0x3f || b >= 0x80) expected.push(0x25, hex(b >> 4), hex(b & 0xf));
                else expected.push(b);
            }
            if (!enc.equals(Buffer.from(expected))) mismatched.push(esc(u));
            if (enc.length > URI_BYTES_PER_CELL * URI_MAX_CELLS) {
                mismatched.push(`${esc(u)} (suffix ${enc.length}B > ${URI_MAX_CELLS} cells)`);
            }
            for (const b of enc) if (b >= 0x80) { mismatched.push(`${esc(u)} (non-ASCII suffix)`); break; }
        }
        expect(mismatched, `${mismatched.length} corpus entries the binding would refuse`).toEqual([]);
    });

    it('an honest registration with the wrapper-produced suffix still mints', async () => {
        const alice = await s.bc.treasury('e3alice');
        const name = '\u{1F984}\u{1F438}';
        const h = regNameHash(name);
        const salt = 7n;
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
                           body: commitBody(commitmentHash(h, salt, alice.address)) });
        s.bc.now = (s.bc.now as number) + 120;
        const until = sigUntil(s.bc);
        const r = await alice.send({ to: s.registrar, value: GRAM('30'), body: revealBody({
            nameHash: h, salt, emojiCount: 2, numYears: 1, sigValidUntil: until,
            newOwner: alice.address, name, content: uriSuffixCell(name),
            signature: signAttestationV2(h, 2, uriSuffixCell(name), s.signer.secretKey, until, s.registrar, alice.address),
        }) });
        expect(exitOf(r, s.registrar)).toBe(0);
        expect(await getInt(s.bc, s.registrar, 'isRegistered', [{ type: 'int', value: h } as any])).toBe(-1n);
    });

    it("a signer-chosen suffix for ANOTHER name is refused 472 and refunded", async () => {
        const bob = await s.bc.treasury('e3bob');
        const mine = '\u{1F436}\u{1F431}';
        const theirs = '\u{1F680}\u{1F319}';
        const h = regNameHash(mine);
        const salt = 9n;
        const content = uriSuffixCell(theirs);          // the R17-4 measurement
        await bob.send({ to: s.registrar, value: GRAM('0.1'),
                         body: commitBody(commitmentHash(h, salt, bob.address)) });
        s.bc.now = (s.bc.now as number) + 120;
        const until = sigUntil(s.bc);
        const before = await s.bc.getContract(bob.address);
        const r = await bob.send({ to: s.registrar, value: GRAM('30'), body: revealBody({
            nameHash: h, salt, emojiCount: 2, numYears: 1, sigValidUntil: until,
            newOwner: bob.address, name: mine, content,
            // the signature is over the WRONG content and is still valid — that is
            // the finding: the attestation binds content.hash() and not the name
            signature: signAttestationV2(h, 2, content, s.signer.secretKey, until, s.registrar, bob.address),
        }) });
        expect(refusal(r, s.registrar)).toBe(ERR.contentNotBound);
        const after = await s.bc.getContract(bob.address);
        expect(before.balance - after.balance).toBeLessThan(GRAM('0.05'));
    });

    it('a suffix with a trailing byte, a dot-segment, or the raw name where %23 is required, all refuse', async () => {
        const carol = await s.bc.treasury('e3carol');
        const name = '\u{1F451}\u{1F3A8}';
        const h = regNameHash(name);
        const cases: { tag: string; content: Cell; want: number }[] = [
            { tag: 'trailing byte', content: beginCell()
                .storeBuffer(Buffer.concat([encodeUriSuffix(name), Buffer.from('x')])).endCell(),
              want: ERR.contentNotBound },
            { tag: 'truncated', content: beginCell()
                .storeBuffer(encodeUriSuffix(name).subarray(0, 4)).endCell(),
              want: ERR.contentNotBound },
            // `..` is the R9-4 documented residue; E3 closes it
            { tag: 'dot segment', content: beginCell().storeBuffer(Buffer.from('..')).endCell(),
              want: ERR.contentNotBound },
            // R20-6b: 460 -> 472. The byte filter used to run FIRST and claim
            // this one as "more specific"; it now runs only on the collection's
            // admin door, because on the paid path it walked the same (tripled)
            // bytes the binding walks and cost 263,144 gas of basechain's
            // 1,000,000 limit — enough that a 111-byte name at three resolvers
            // went exit -14. The binding subsumes it: `#` is not the encoding of
            // this name, which is what 472 says. See `checkUriShape`.
            { tag: 'raw hash', content: beginCell().storeBuffer(Buffer.from('#')).endCell(),
              want: ERR.contentNotBound },
            // ...and a SHAPE failure is still 460, which is the case R17-4's
            // "the published code an integrator switches on" note was about
            { tag: 'empty', content: beginCell().endCell(), want: ERR.badContent },
        ];
        let salt = 100n;
        for (const c of cases) {
            salt += 1n;
            await carol.send({ to: s.registrar, value: GRAM('0.1'),
                               body: commitBody(commitmentHash(h, salt, carol.address)) });
            s.bc.now = (s.bc.now as number) + 120;
            const until = sigUntil(s.bc);
            const r = await carol.send({ to: s.registrar, value: GRAM('30'), body: revealBody({
                nameHash: h, salt, emojiCount: 2, numYears: 1, sigValidUntil: until,
                newOwner: carol.address, name, content: c.content,
                signature: signAttestationV2(h, 2, c.content, s.signer.secretKey, until, s.registrar, carol.address),
            }) });
            expect(refusal(r, s.registrar), c.tag).toBe(c.want);
        }
    });

    it('AdminMint is bound too (throws, admin path)', async () => {
        const name = '\u{1F98A}';
        const h = regNameHash(name);
        const wrong = uriSuffixCell('\u{1F525}');
        const until = sigUntil(s.bc);
        const bad = await s.admin.send({ to: s.registrar, value: GRAM('0.5'), body: adminMintBody({
            nameHash: h, emojiCount: 1, numYears: 1, sigValidUntil: until, owner: s.admin.address,
            name, content: wrong,
            signature: signAttestationV2(h, 1, wrong, s.signer.secretKey, until, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint),
        }) });
        expect(exitOf(bad, s.registrar)).toBe(ERR.contentNotBound);

        const right = uriSuffixCell(name);
        const ok = await s.admin.send({ to: s.registrar, value: GRAM('0.5'), body: adminMintBody({
            nameHash: h, emojiCount: 1, numYears: 1, sigValidUntil: until, owner: s.admin.address,
            name, content: right,
            signature: signAttestationV2(h, 1, right, s.signer.secretKey, until, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint),
        }) });
        expect(exitOf(ok, s.registrar)).toBe(0);
    });
});

// ===========================================================================
// E4 — the auction term starts at the hammer
// ===========================================================================
describe('E4 — auction term starts at the hammer, floored at now (R17-24)', () => {
    async function lot(tag: number, years: number) {
        const st = await deployStack();
        const name = genSingle(tag);
        const h = regNameHash(name);
        const until = sigUntil(st.bc);
        const content = uriSuffixCell(name);
        const r = await st.admin.send({ to: st.registrar, value: GRAM('1'), body: startAuctionBody({
            nameHash: h, emojiCount: 1, numYears: years, startBid: MIN_AUCTION_START_BID,
            duration: 21600, sigValidUntil: until, name, content,
            signature: signAttestationV2(h, 1, content, st.signer.secretKey, until, st.registrar, st.admin.address, 0n, ATT_PURPOSE.startAuction),
        }) });
        expect(exitOf(r, st.registrar)).toBe(0);
        return { st, name, h };
    }

    it('settled two years late, a 5-year purchase expires 5 years after the HAMMER (was 7 from now)', async () => {
        const { st, h } = await lot(1, 5);
        const winner = await st.bc.treasury('e4winner');
        await winner.send({ to: st.registrar, value: GRAM('200'), body: placeBidBody(h) });
        const endsAt = Number(await getInt(st.bc, st.registrar, 'auctionEndsAt', [{ type: 'int', value: h } as any]));
        st.bc.now = endsAt + 2 * YEAR;                     // settle two years late
        const r = await winner.send({ to: st.registrar, value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(h) });
        expect(exitOf(r, st.registrar)).toBe(0);
        const expiry = Number(await getInt(st.bc, st.registrar, 'expiryOf', [{ type: 'int', value: h } as any]));
        expect(expiry - endsAt).toBe(5 * YEAR);
        expect(expiry - (st.bc.now as number)).toBe(3 * YEAR);   // NOT 5, and NOT 7
    });

    it('settled promptly, the winner still gets the full term (over-fix control)', async () => {
        const { st, h } = await lot(2, 3);
        const winner = await st.bc.treasury('e4prompt');
        await winner.send({ to: st.registrar, value: GRAM('200'), body: placeBidBody(h) });
        const endsAt = Number(await getInt(st.bc, st.registrar, 'auctionEndsAt', [{ type: 'int', value: h } as any]));
        st.bc.now = endsAt + 5;
        const r = await winner.send({ to: st.registrar, value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(h) });
        expect(exitOf(r, st.registrar)).toBe(0);
        const expiry = Number(await getInt(st.bc, st.registrar, 'expiryOf', [{ type: 'int', value: h } as any]));
        expect(expiry).toBe(endsAt + 3 * YEAR);
        expect(await getInt(st.bc, st.registrar, 'isAvailable', [{ type: 'int', value: h } as any])).toBe(0n);
    });

    it('settled PAST its own term issues a LIVE-in-grace name, not a re-registrable one', async () => {
        // The finder's proposed fix (endsAt + years*YEAR, no floor) issues a name
        // anyone can immediately take. Measured here: the floor keeps it out of
        // `isAvailable`, and the winner can still renew.
        const { st, h } = await lot(3, 1);
        const winner = await st.bc.treasury('e4late');
        await winner.send({ to: st.registrar, value: GRAM('200'), body: placeBidBody(h) });
        const endsAt = Number(await getInt(st.bc, st.registrar, 'auctionEndsAt', [{ type: 'int', value: h } as any]));
        st.bc.now = endsAt + 3 * YEAR;                     // three years late on a 1-year lot
        const r = await winner.send({ to: st.registrar, value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(h) });
        expect(exitOf(r, st.registrar)).toBe(0);
        const expiry = Number(await getInt(st.bc, st.registrar, 'expiryOf', [{ type: 'int', value: h } as any]));
        expect(expiry).toBe(st.bc.now as number);          // floored at now, not endsAt+1y
        // NOT available to a stranger: inside GRACE
        expect(await getInt(st.bc, st.registrar, 'isAvailable', [{ type: 'int', value: h } as any])).toBe(0n);
        expect(await getInt(st.bc, st.registrar, 'inGracePeriod', [{ type: 'int', value: h } as any])).toBe(-1n);
    });
});
