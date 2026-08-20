// V7TierBinding.spec.ts — V7-28.
//
// THE FINDING
// -----------
// `emojiCount` decides four separate things: the first-year price, the renewal
// annuity, whether ERR_SINGLE_LOCKED refuses a public purchase outright, and
// whether MakePermanent is available. Until V7-28 it was pure signer testimony —
// the contract proved the raw bytes hashed to `nameHash`, then took the tier on
// faith with no relation between the two.
//
// The registrar's own comment states the standing rule:
//
//     "Both are enforced HERE, in TVM, after the raw bytes have been proven
//      against nameHash — so neither depends on the off-chain signer. A
//      compromised signer can no more mint 🙁 than it can mint 👍🏽."
//
// The tier was the hole in exactly that rule. A signer induced to attest
// emojiCount=2 for a ONE-emoji name handed over the entire singles class — the
// most valuable inventory in the system, floor 300 GRAM at auction — for the
// tier-2 shelf price, and the singles lock never fired. In the other direction a
// genuine 2-emoji name attested as 7 registered for 1.5 GRAM instead of 20, and
// the wrong tier then became permanent: AdminMint refuses it (434) and
// AdminImport refuses it (405), so there is no correction path even after the
// signer key is rotated.
//
// THE FIX — and the first version of it, which was not enough
// ----------------------------------------------------------
// V7-28 first bracketed the claim by CODEPOINT count (codepoints >= emojiCount).
// That killed 🚀-as-2, and nothing else: 🇺🇸 ❤️ 5️⃣ 👨‍👩‍👧‍👦 🏳️‍🌈 👩‍💻 are all single
// emoji spanning 2-7 codepoints, and every one of them still walked past the
// singles lock. Bracketing is the wrong shape for this problem.
//
// The shipped fix segments properly: the byte scan that already runs on every
// issuance path now decodes UTF-8 and counts emoji CLUSTERS, and the contract
// asserts `units == emojiCount` exactly. Soundness is measured, not claimed —
// the last describe() below proves the TVM segmenter agrees with
// normalizeEmojiName() across the entire accepted namespace.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, GRACE, YEAR, exitOf, exitOrRefusal, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, nameCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, adminMintBody, startAuctionBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName } from '../wrappers/normalization';
import { segmentUnits } from '../scripts/segment-reference';
import EMOJI_TABLE from 'unicode-emoji-json';

const ERR_EMOJI_COUNT_MISMATCH = 456;
const ERR_NAME_NOT_UTF8 = 457;
const ERR_SINGLE_LOCKED = 427;

let s: Stack;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map((v) => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();

/** ask the CONTRACT how many emoji it thinks these bytes are */
const unitsOnChain = async (name: string | Cell): Promise<number> => {
    const c = typeof name === 'string' ? nameCell(name) : name;
    const r = await s.bc.runGetMethod(s.registrar, 'emojiUnitsOf', [{ type: 'cell', cell: c } as any]);
    return r.stackReader.readNumber();
};

async function stack() {
    s = await deployStack({ fund: '200' });
}

/** Public commit->reveal, with an attestation the signer really produced. */
async function reveal(buyer: SandboxContract<TreasuryContract>, name: string, claimedCount: number, salt: bigint) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await buyer.send({
        to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, salt, buyer.address)),
    });
    s.bc.now! += 120;
    const r = await buyer.send({
        to: s.registrar, value: GRAM('200'),
        body: revealBody({
            nameHash: h, salt, emojiCount: claimedCount, numYears: 1, newOwner: buyer.address,
            name, content,
            // the signer signs what it is asked to sign — that is the whole premise
            signature: signAttestationV2(h, claimedCount, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address),
        }),
    });
    // R14B1-5: the name/URI floor REPORTS the code now and `Reveal` REFUNDS on it,
    // because it ran before the funding check and a bounce-stripped buyer therefore
    // lost the full price (measured: 30.10 of 30.10 GRAM) on a name the SIGNER had
    // signed. The refusal moved from the compute exit into the RejectedRefund body;
    // `exitOrRefusal` reads whichever channel was used, so every code below is still
    // pinned exactly.
    return { h, exit: exitOrRefusal(r, s.registrar) };
}

describe('V7-28  the attested tier must equal the tier the bytes segment to', () => {
    it('THE ATTACK: no single walks past the singles lock, however many codepoints it spans', async () => {
        await stack();
        const bob = await s.bc.treasury('bob');

        // Every one of these is ONE emoji. The first is the case the codepoint
        // bracket caught; the rest are the six it did not.
        const singles = [
            ['\u{1F680}', 1],                                          // 🚀   1 cp
            ['\u{1F1FA}\u{1F1F8}', 2],                                 // 🇺🇸   2 cp, flag pair
            ['\u{2764}\u{FE0F}', 2],                                   // ❤️   2 cp, VS-16
            ['5\u{FE0F}\u{20E3}', 3],                                  // 5️⃣   3 cp, keycap
            ['\u{1F469}\u{200D}\u{1F4BB}', 3],                         // 👩‍💻  3 cp, ZWJ
            ['\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}', 4],                 // 🏳️‍🌈  4 cp, VS-16 + ZWJ
            ['\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}', 7], // 👨‍👩‍👧‍👦 7 cp
        ] as [string, number][];

        let salt = 1000n;
        for (const [single, cps] of singles) {
            expect(normalizeEmojiName(single).emojiCount, single).toBe(1);
            expect([...single].length, single).toBe(cps);
            expect(await unitsOnChain(single), single).toBe(1);

            // honest attestation: correctly refused, singles are auction/AdminMint only
            expect((await reveal(bob, single, 1, salt++)).exit, single).toBe(ERR_SINGLE_LOCKED);
            // the lie: same bytes, tier 2 — pre-V7-28 every one of these minted
            expect((await reveal(bob, single, 2, salt++)).exit, single).toBe(ERR_EMOJI_COUNT_MISMATCH);
        }

        // nothing was issued, and every name is still available
        expect(Number(await num(s.registrar, 'totalNames'))).toBe(0);
        for (const [single] of singles) {
            expect(Number(await num(s.registrar, 'isAvailable', [regNameHash(single)])), single).toBe(-1);
        }
    });

    it('THE UNDERPAY: a 2-emoji name attested as 7 no longer registers for a tenth of the price', async () => {
        await stack();
        const bob = await s.bc.treasury('bob');
        // two ZWJ families — 14 codepoints, so the codepoint bracket let this through
        const two = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}'
                  + '\u{1F469}\u{200D}\u{1F469}\u{200D}\u{1F466}\u{200D}\u{1F466}';
        expect(normalizeEmojiName(two).emojiCount).toBe(2);
        expect([...two].length).toBe(14);
        expect(await unitsOnChain(two)).toBe(2);

        const honest = await num(s.registrar, 'priceRegister', [2, 1]);
        const cheap = await num(s.registrar, 'priceRegister', [7, 1]);
        expect(cheap < honest / 10n).toBe(true);   // 1.5 GRAM vs 20 GRAM

        expect((await reveal(bob, two, 7, 4001n)).exit).toBe(ERR_EMOJI_COUNT_MISMATCH);
        expect((await reveal(bob, two, 2, 4002n)).exit).toBe(0);
        expect(Number(await num(s.registrar, 'emojiCountOf', [regNameHash(two)]))).toBe(2);
    });

    it('the same lie is refused on the admin paths, not just the public one', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const name = '\u{1F680}';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);

        const mint = await s.admin.send({
            to: s.registrar, value: GRAM('1'),
            body: adminMintBody({
                nameHash: h, emojiCount: 3, numYears: 1, owner: alice.address, name, content,
                signature: signAttestationV2(h, 3, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint),
            }),
        });
        expect(exitOf(mint, s.registrar)).toBe(ERR_EMOJI_COUNT_MISMATCH);

        const auc = await s.admin.send({
            to: s.registrar, value: GRAM('1'),
            body: startAuctionBody({
                nameHash: h, emojiCount: 4, numYears: 1, startBid: GRAM('300'),
                duration: 86400, name, content,
                signature: signAttestationV2(h, 4, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction),
            }),
        });
        expect(exitOf(auc, s.registrar)).toBe(ERR_EMOJI_COUNT_MISMATCH);

        // the truthful admin mint of the same single still works
        const good = await s.admin.send({
            to: s.registrar, value: GRAM('1'),
            body: adminMintBody({
                nameHash: h, emojiCount: 1, numYears: 1, owner: alice.address, name, content,
                signature: signAttestationV2(h, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint),
            }),
        });
        expect(exitOf(good, s.registrar)).toBe(0);
        expect(Number(await num(s.registrar, 'emojiCountOf', [h]))).toBe(1);
    });

    it('a lapsed name cannot be re-registered into a different tier', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const name = '\u{1F680}\u{1F319}'; // 🚀🌙

        expect((await reveal(alice, name, 2, 2001n)).exit).toBe(0);
        const h = regNameHash(name);
        expect(Number(await num(s.registrar, 'emojiCountOf', [h]))).toBe(2);
        expect((await num(s.registrar, 'priceRenew', [7, 1])) < (await num(s.registrar, 'priceRenew', [2, 1]))).toBe(true);

        s.bc.now! += YEAR + GRACE + 10;
        expect(Number(await num(s.registrar, 'isAvailable', [h]))).toBe(-1);

        // used to succeed and rewrite the registry tier, cutting the annuity 10 -> 0.75
        expect((await reveal(bob, name, 7, 2002n)).exit).toBe(ERR_EMOJI_COUNT_MISMATCH);
        // honest re-registration at the true tier still works
        expect((await reveal(bob, name, 2, 2003n)).exit).toBe(0);
        expect(Number(await num(s.registrar, 'emojiCountOf', [h]))).toBe(2);
    });

    it('malformed UTF-8 is refused outright (457), not silently mis-counted', async () => {
        await stack();
        for (const bytes of [
            [0x80],                          // stray continuation
            [0xf0, 0x9f],                    // truncated 4-byte sequence
            [0xf8, 0x80, 0x80, 0x80, 0x80],  // illegal 5-byte form
            [0xe2, 0x28, 0xa1],              // bad continuation mid-sequence
            [0xf0, 0x9f, 0x9a, 0x80, 0xc3],  // 🚀 then a truncated 2-byte lead
        ]) {
            const c = beginCell().storeBuffer(Buffer.from(bytes)).endCell();
            await expect(unitsOnChain(c)).rejects.toThrow();
        }
        // and the well-formed control still answers
        expect(await unitsOnChain('\u{1F680}\u{1F319}')).toBe(2);
    });
});

describe('V7-28  the segmenter agrees with the normalizer everywhere', () => {
    const acceptedUnits = (() => {
        const candidates: string[] = [];
        for (let cp = 0; cp <= 0x10ffff; cp++) {
            if (cp >= 0xd800 && cp <= 0xdfff) continue;
            candidates.push(String.fromCodePoint(cp));
        }
        for (let a = 0x1f1e6; a <= 0x1f1ff; a++)
            for (let b = 0x1f1e6; b <= 0x1f1ff; b++) candidates.push(String.fromCodePoint(a, b));
        for (const base of [...'0123456789#*']) candidates.push(base + '\u{20E3}', base + '\u{FE0F}\u{20E3}');
        for (const raw of Object.keys(EMOJI_TABLE as Record<string, unknown>)) candidates.push(raw);

        const out: string[] = [];
        for (const u of candidates) {
            const r = normalizeEmojiName(u);
            if (r.ok && r.emojiCount === 1) out.push(r.canonical);
        }
        return out;
    })();

    it('every accepted emoji segments to exactly one unit', () => {
        expect(acceptedUnits.length).toBe(3467);   // R8-4 removed 23; R8-10 removed 😶‍🌫️
        const wrong = acceptedUnits.filter((u) => segmentUnits(Buffer.from(u, 'utf8')) !== 1);
        expect(wrong.map((u) => [...u].map((c) => 'U+' + c.codePointAt(0)!.toString(16)).join(' '))).toEqual([]);
    });

    it('multi-unit names segment to exactly normalizeEmojiName().emojiCount', () => {
        let tested = 0;
        const wrong: string[] = [];
        for (let i = 0; i < acceptedUnits.length; i++) {
            for (const len of [2, 3, 5, 7]) {
                let name = '';
                for (let k = 0; k < len; k++) name += acceptedUnits[(i * 7 + k * 331) % acceptedUnits.length];
                const r = normalizeEmojiName(name);
                if (!r.ok) continue;
                tested++;
                const n = segmentUnits(Buffer.from(r.canonical, 'utf8'));
                if (n !== r.emojiCount) wrong.push(`${name} expected ${r.emojiCount} got ${n}`);
            }
        }
        expect(tested).toBeGreaterThan(13000);   // 13872 after R8-4
        expect(wrong).toEqual([]);
    });

    it('the TVM segmenter matches the TypeScript reference byte for byte', async () => {
        await stack();
        // deterministic stride across the whole accepted set, plus every shape
        // that has its own branch in the segmenter
        const sample: string[] = [
            '\u{1F1FA}\u{1F1F8}',                                       // flag pair
            '\u{1F1FA}\u{1F1F8}\u{1F1EC}\u{1F1E7}',                     // two flags in a row
            '\u{1F1FA}\u{1F1F8}\u{1F680}',                              // flag then non-RI
            '5\u{FE0F}\u{20E3}',                                        // keycap
            '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}', // tag flag
            '\u{1F469}\u{200D}\u{2764}\u{FE0F}\u{200D}\u{1F48B}\u{200D}\u{1F468}', // 8 cp
            '\u{2764}\u{FE0F}\u{1F680}',
            '\u{1F680}\u{1F319}\u{1F525}\u{1F40D}\u{1F48E}\u{1F31F}\u{1F947}',
        ];
        for (let i = 0; i < acceptedUnits.length; i += 7) sample.push(acceptedUnits[i]);
        for (let i = 0; i < acceptedUnits.length; i += 53) {
            sample.push(acceptedUnits[i] + acceptedUnits[(i + 331) % acceptedUnits.length]);
        }

        const mismatches: string[] = [];
        for (const name of sample) {
            const ref = segmentUnits(Buffer.from(name, 'utf8'));
            const chain = await unitsOnChain(name);
            if (ref !== chain) {
                mismatches.push(`${[...name].map((c) => 'U+' + c.codePointAt(0)!.toString(16)).join(' ')}: ts=${ref} tvm=${chain}`);
            }
        }
        expect(sample.length).toBeGreaterThan(500);
        expect(mismatches).toEqual([]);
    });
});
