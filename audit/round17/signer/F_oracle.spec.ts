// R17-SIGNER F. THE SIGNER AS AN ORACLE.
//
// STATUS.md: "Emoji segmentation cannot run in TVM, so pricing tiers and
// normalization rest on it." That sentence is now only half true — V7-28 put a
// full UTF-8 decoder and cluster segmenter in TVM, and R9-2 put a codepoint
// whitelist there. So the honest question is the narrow one:
//
//   what, EXACTLY, can a wrong or coerced signer still do that the chain cannot
//   see; what does it gain the buyer; and can anything catch it afterwards?
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    deployStack, GRAM, legacyFees, srcSign, SRC, regNameHash, nameCell, uriSuffixCell,
    commit, reveal, register, num, exitOrRefusal, isAvailable, regOwner, NAMES, wire,
    ITEM_CODE, itemAddress, adminMintBody,
} from './_sg';
import { normalizeEmojiName, canonicalNameHash } from '../../../wrappers/normalization';

const hex = (s: string) => Buffer.from(s, 'utf8').toString('hex');

async function checkName(bc: any, reg: Address, name: string, count: number) {
    try {
        const r = await bc.runGetMethod(reg, 'checkName',
            [{ type: 'cell', cell: nameCell(name) } as any, { type: 'int', value: BigInt(count) } as any]);
        return { ok: true, v: r.stackReader.readNumber(), exit: r.exitCode };
    } catch (e: any) {
        return { ok: false, v: -1, exit: e?.exitCode ?? String(e).slice(0, 40) };
    }
}
async function unitsOf(bc: any, reg: Address, name: string) {
    try {
        const r = await bc.runGetMethod(reg, 'emojiUnitsOf', [{ type: 'cell', cell: nameCell(name) } as any]);
        return r.stackReader.readNumber();
    } catch (e: any) { return `throw ${e?.exitCode ?? '?'}`; }
}

describe('R17-SIGNER F — the signer as an oracle', () => {
    it('F1 — the on-chain floor vs the off-chain normalizer, name by name', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const probes: [string, string, number][] = [
            ['canonical 2-emoji', '\u{1F680}\u{1F319}', 2],
            ['VS-16 inserted (invisible)', '\u{1F680}️\u{1F319}', 2],
            ['VS-16 x3 stacked', '\u{1F680}️️️\u{1F319}', 2],
            ['non-RGI ZWJ cluster + 1', '\u{1F680}‍\u{1F319}\u{1F525}', 2],
            ['skin tone', '\u{1F44D}\u{1F3FD}\u{1F319}', 2],
            ['blocked confusable 🙁', '\u{1F641}\u{1F319}', 2],
            ['latin letter', 'a\u{1F319}', 2],
            ['bare keycap base', '1\u{1F319}', 2],
            ['tier lie (3 bytes, claim 2)', '\u{1F680}\u{1F319}\u{1F525}', 2],
            ['overlong UTF-8 for "#"', '', 1],   // handled separately below
        ];
        console.log('\n  case                          on-chain checkName   emojiUnitsOf   off-chain normalizeEmojiName');
        for (const [label, name, count] of probes) {
            if (!name) continue;
            const c = await checkName(s.bc, s.registrar, name, count);
            const u = await unitsOf(s.bc, s.registrar, name);
            const n = normalizeEmojiName(name);
            const off = n.ok ? `ok, count=${(n as any).emojiCount}, canon=${JSON.stringify((n as any).canonical)}`
                             : `REJECT (${(n as any).reason})`;
            console.log(`  ${label.padEnd(29)} ${(c.ok ? `OK units=${c.v}` : `throw ${c.exit}`).padEnd(20)} ` +
                        `${String(u).padEnd(14)} ${off}`);
        }
        // the one that matters: chain accepts, normalizer canonicalises away
        const canon = '\u{1F680}\u{1F319}', vs16 = '\u{1F680}️\u{1F319}';
        console.log(`\n  canonical bytes  ${hex(canon)}`);
        console.log(`  VS-16 bytes      ${hex(vs16)}`);
        console.log(`  render           identical in every client (U+FE0F is invisible)`);
        console.log(`  chain nameHash   ${regNameHash(canon).toString(16).slice(0, 24)}…  vs  ` +
                    `${regNameHash(vs16).toString(16).slice(0, 24)}…  DIFFERENT`);
        console.log(`  normalizer hash  ${canonicalNameHash(canon).toString(16).slice(0, 24)}…  vs  ` +
                    `${canonicalNameHash(vs16).toString(16).slice(0, 24)}…  SAME (VS-16 stripped)`);
        expect(regNameHash(canon)).not.toBe(regNameHash(vs16));
        expect(canonicalNameHash(canon)).toBe(canonicalNameHash(vs16));
        const cv = await checkName(s.bc, s.registrar, vs16, 2);
        expect(cv.ok).toBe(true);
        console.log(`  => NORMALIZATION_SPEC rule 2 ("VS-16 STRIPPED") is enforced NOWHERE on chain.`);
    });

    it('F2 — the attack: a wrong signer mints a pixel-identical twin of a live name', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        await wire(s);
        const alice = await s.bc.treasury('alice');
        const mallory = await s.bc.treasury('mallory');

        // Alice buys the real name, honestly
        const { h: hReal } = await register(s, NAMES.a, 2, alice);
        console.log(`\n  alice owns 🚀🌙  (hash …${hReal.toString(16).slice(-12)})`);

        // A wrong/coerced signer attests the VS-16 twin. Everything the chain
        // checks passes: bytes hash to the claim, UTF-8 is canonical, every
        // codepoint is whitelisted, the segmenter agrees the tier is 2.
        const twin = '\u{1F680}️\u{1F319}';
        const hTwin = regNameHash(twin), cTwin = uriSuffixCell(twin);
        await commit(s, hTwin, mallory, 0x77n);
        s.bc.now! += 120;
        const u = s.bc.now! + 1800;
        const r = await reveal(s, { who: mallory, name: twin, nameHash: hTwin, salt: 0x77n,
            emojiCount: 2, sigValidUntil: u, content: cTwin,
            signature: srcSign(s.signer.secretKey, hTwin, 2, cTwin, u, s.registrar, 0n,
                               SRC.PURPOSE.reveal, mallory.address) });
        console.log(`  mallory registers the VS-16 twin -> ${exitOrRefusal(r, s.registrar)}`);
        console.log(`  twin hash …${hTwin.toString(16).slice(-12)}, owner = ` +
                    `${(await regOwner(s.bc, s.registrar, hTwin))?.equals(mallory.address) ? 'MALLORY' : '?'}`);
        console.log(`  two distinct NFTs, two distinct DNS labels, ONE rendering.`);
        expect(exitOrRefusal(r, s.registrar)).toBe(0);
        console.log('\n  what the buyer gains: a phishing name for the price of a normal one.');
        console.log('  what the signer operator gains: nothing directly — this is the *coerced /');
        console.log('  compromised / buggy* case, not a rent-extraction case. The tier CANNOT be');
        console.log('  lied about (456) so there is no cheaper-tier profit available to either party.');
    });

    it('F3 — the tier cannot be lied about, in either direction', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        const name3 = NAMES.three;              // three emoji, tier 3 = 15 GRAM
        const p3 = await num(s.bc, s.registrar, 'priceRegister', [3n, 1n]);
        const p7 = await num(s.bc, s.registrar, 'priceRegister', [7n, 1n]);
        console.log(`\n  真 tier 3 price ${Number(p3) / 1e9}, tier 7 price ${Number(p7) / 1e9}`);
        // a signer that lies "this 3-emoji name is 7 emoji" to sell it cheap
        const h = regNameHash(name3), c = uriSuffixCell(name3);
        await commit(s, h, buyer, 5n);
        s.bc.now! += 120;
        const u = s.bc.now! + 1800;
        const r = await reveal(s, { who: buyer, name: name3, nameHash: h, salt: 5n,
            emojiCount: 7, numYears: 1, sigValidUntil: u, content: c,
            signature: srcSign(s.signer.secretKey, h, 7, c, u, s.registrar, 0n, SRC.PURPOSE.reveal, buyer.address) });
        console.log(`  signer attests emojiCount=7 for a 3-emoji name -> ${exitOrRefusal(r, s.registrar)} (456)`);
        expect(exitOrRefusal(r, s.registrar)).toBe(456);
        // and the other way: inflate the tier to make a cheap name look premium
        const s2 = await deployStack();
        legacyFees(s2.bc);
        const b2 = await s2.bc.treasury('buyer');
        const name7 = '\u{1F680}\u{1F319}\u{1F525}\u{1F308}\u{1F49B}\u{1F31F}\u{1F3AF}';
        const h7 = regNameHash(name7), c7 = uriSuffixCell(name7);
        await commit(s2, h7, b2, 5n);
        s2.bc.now! += 120;
        const u2 = s2.bc.now! + 1800;
        const r2 = await reveal(s2, { who: b2, name: name7, nameHash: h7, salt: 5n,
            emojiCount: 2, numYears: 1, sigValidUntil: u2, content: c7,
            signature: srcSign(s2.signer.secretKey, h7, 2, c7, u2, s2.registrar, 0n, SRC.PURPOSE.reveal, b2.address) });
        console.log(`  signer attests emojiCount=2 for a 7-emoji name -> ${exitOrRefusal(r2, s2.registrar)} (456)`);
        expect(exitOrRefusal(r2, s2.registrar)).toBe(456);
        console.log('  => V7-28 removed the entire economic-lie surface. The signer AGREES with the');
        console.log('     chain about the tier or the transaction does not happen.');
    });

    it('F4 — the metadata URI is signer-chosen and NOT bound to the name', async () => {
        // checkUriSuffix is a BYTE filter (>= 0x21, no # ? / \ DEL). Nothing ties
        // the suffix to the name being minted. commonContent is the collection's
        // prefix, so the composed URI is <prefix><suffix>.
        const s = await deployStack();
        legacyFees(s.bc);
        await wire(s);
        const alice = await s.bc.treasury('alice');
        const mallory = await s.bc.treasury('mallory');
        const { h: hA } = await register(s, NAMES.a, 2, alice);

        const victimSuffix = uriSuffixCell(NAMES.a);     // 🚀🌙's own metadata
        const name = NAMES.b, h = regNameHash(name);
        await commit(s, h, mallory, 0x99n);
        s.bc.now! += 120;
        const u = s.bc.now! + 1800;
        const r = await reveal(s, { who: mallory, name, nameHash: h, salt: 0x99n, emojiCount: 2,
            sigValidUntil: u, content: victimSuffix,
            signature: srcSign(s.signer.secretKey, h, 2, victimSuffix, u, s.registrar, 0n,
                               SRC.PURPOSE.reveal, mallory.address) });
        console.log(`\n  mint 🔥🌙 carrying 🚀🌙's metadata suffix -> ${exitOrRefusal(r, s.registrar)}`);
        const it = itemAddress(ITEM_CODE(), h, s.collection);
        const itA = itemAddress(ITEM_CODE(), hA, s.collection);
        const uriOf = async (a: Address) => {
            const d = await s.bc.runGetMethod(a, 'get_nft_data', []);
            d.stackReader.readBoolean(); d.stackReader.readBigNumber();
            d.stackReader.readAddress(); d.stackReader.readAddressOpt();
            const c = d.stackReader.readCell();
            const cc = await s.bc.runGetMethod(s.collection, 'get_nft_content',
                [{ type: 'int', value: 0n } as any, { type: 'cell', cell: c } as any]);
            const sl = cc.stackReader.readCell().beginParse();
            sl.loadUint(8);
            return sl.loadStringTail();
        };
        const a = await uriOf(itA), b = await uriOf(it);
        console.log(`  🚀🌙 item URI = ${a}`);
        console.log(`  🔥🌙 item URI = ${b}`);
        console.log(`  identical: ${a === b}  -> both NFTs serve the same image/name/traits forever`);
        expect(exitOrRefusal(r, s.registrar)).toBe(0);
        expect(a).toBe(b);
        console.log('  the chain refuses NUL, controls, space, # ? / \\ and DEL — it has no concept');
        console.log('  of "this suffix belongs to this name". Only the signer does.');
    });

    it('F5 — after the fact: what can anyone prove about a name the signer got wrong?', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        await wire(s);
        const m = await s.bc.treasury('m');
        const twin = '\u{1F680}️\u{1F319}';
        const h = regNameHash(twin), c = uriSuffixCell(twin);
        await commit(s, h, m, 0x11n);
        s.bc.now! += 120;
        const u = s.bc.now! + 1800;
        await reveal(s, { who: m, name: twin, nameHash: h, salt: 0x11n, emojiCount: 2,
            sigValidUntil: u, content: c,
            signature: srcSign(s.signer.secretKey, h, 2, c, u, s.registrar, 0n, SRC.PURPOSE.reveal, m.address) });

        console.log('\n  what the REGISTRY retains for a name (struct NameRecord):');
        console.log('    owner, expiresAt, emojiCount, isPermanent, syncNonce   — and the KEY is the hash');
        console.log('  rawName is proven at issuance and then DISCARDED. There is no getter that');
        console.log('  returns a name\'s bytes.');
        const cnt = await num(s.bc, s.registrar, 'emojiCountOf', [h]);
        console.log(`  emojiCountOf(twin) = ${cnt}   (the tier the chain itself computed — trustworthy)`);
        console.log('  reverse lookup available: NONE. An auditor must recover the bytes from the');
        console.log('  issuance transaction body (they are public) or from an off-chain index.');
        console.log('\n  detection tooling that COULD exist and does not, in this repo:');
        console.log('   - re-run checkName + normalizeEmojiName over every issued rawName and alarm');
        console.log('     on `chain accepts && normalizer rejects-or-recanonicalises`');
        console.log('   - diff on-chain reveals against the signer service\'s issuance log');
        console.log('   - alarm on two live nameHashes with the same canonicalNameHash()');
        // the third one, demonstrated
        const real = NAMES.a;
        console.log(`\n  the third check, run here: canonicalNameHash("${real}") == canonicalNameHash(twin)` +
                    ` -> ${canonicalNameHash(real) === canonicalNameHash(twin)}`);
        expect(canonicalNameHash(real)).toBe(canonicalNameHash(twin));
        console.log('  i.e. the collision is trivially detectable OFF chain, in one line, and');
        console.log('  nothing in the repo runs it.');
    });

    it('F6 — the policy hash: what binding it actually buys', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        const [ph0, locked0] = await s.bc.runGetMethod(s.registrar, 'normalizationPolicy', [])
            .then(r => [r.stackReader.readBigNumber(), r.stackReader.readBoolean()]);
        console.log(`\n  deployed normalizationPolicy() = (${ph0}, locked=${locked0})`);
        console.log('  (R16-10: preflight never reads this, and 0 = "not yet published")');

        // an attestation signed under policy 0 dies the moment the policy moves
        const name = NAMES.a, h = regNameHash(name), c = uriSuffixCell(name);
        await commit(s, h, buyer, 3n);
        s.bc.now! += 120;
        const u = s.bc.now! + 1800;
        const sig = srcSign(s.signer.secretKey, h, 2, c, u, s.registrar, 0n, SRC.PURPOSE.reveal, buyer.address);
        const { setNormalizationPolicyBody } = await import('../../../wrappers/EmojiRegistrarV4');
        await s.admin.send({ to: s.registrar, value: GRAM('0.5'),
            body: setNormalizationPolicyBody(0xabcdefn) });
        const r = await reveal(s, { who: buyer, name, nameHash: h, salt: 3n, emojiCount: 2,
            sigValidUntil: u, content: c, signature: sig });
        console.log(`  SetNormalizationPolicy(0xabcdef) then spend the old attestation -> ` +
                    `${exitOrRefusal(r, s.registrar)} (402)`);
        expect(exitOrRefusal(r, s.registrar)).toBe(402);
        console.log('  => the policy hash is a REVOCATION LEVER: one admin message invalidates every');
        console.log('     outstanding attestation at once. That is the closest thing to a signer');
        console.log('     kill-switch in the system, and it is instant (no timelock) — but it also');
        console.log('     kills every honest in-flight purchase, which all refund with 402.');
    });
});
