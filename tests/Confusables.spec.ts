// Confusables.spec.ts — F-3, enforced in TVM.
//
// Policy (wrappers/normalization.ts BLOCKED_GROUPS): each look-alike class names
// its survivor UP FRONT. Only the survivor is registrable; every other member is
// unmintable by anyone — public, admin, or a compromised signer — exactly like a
// skin tone. Not first-come: if any member could claim the class, someone could
// register an obscure variant purely to deny the valuable one.

import { describe, it, expect, beforeEach } from 'vitest';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, exitOf, exitOrRefusal, Stack, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    adminMintBody, startAuctionBody, signAttestationV2, DEFAULT_ADMIN_TIMELOCK, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import { BLOCKED_GROUPS } from '../wrappers/normalization';

const ERR_CONFUSABLE = 450;
const ERR_SKIN_TONE  = 440;

let s: Stack;
let alice: SandboxContract<TreasuryContract>;

async function tryRegister(name: string, emojiCount: number) {
    const nameHash = regNameHash(name);
    const salt = BigInt('0x' + Buffer.from(name + Math.random()).toString('hex').slice(0, 32));
    const content = uriSuffixCell(name);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
    s.bc.now! += 120;
    const res = await alice.send({ to: s.registrar, value: GRAM('60'),
        body: revealBody({ nameHash, salt, emojiCount, numYears: 1, newOwner: alice.address,
            name, content, signature: signAttestationV2(nameHash, emojiCount, content, s.signer.secretKey, sigUntil(), s.registrar, alice.address) }) });
    // R14B1-5: the name/URI floor REPORTS the code now and `Reveal` REFUNDS on it,
    // because it ran before the funding check and a bounce-stripped buyer therefore
    // lost the full price (measured: 30.10 of 30.10 GRAM) on a name the SIGNER had
    // signed. The refusal moved from the compute exit into the RejectedRefund body;
    // `exitOrRefusal` reads whichever channel was used, so every code below is still
    // pinned exactly.
    return exitOrRefusal(res, s.registrar);
}

beforeEach(async () => {
    s = await deployStack();
    alice = await s.bc.treasury('alice');
});

describe('F-3 blocked confusables', () => {
    it('EVERY blocked variant is rejected on public registration', async () => {
        for (const g of BLOCKED_GROUPS) {
            for (const v of g.block) {
                expect(await tryRegister(v + v, 2), `${v} (class of ${g.keep})`).toBe(ERR_CONFUSABLE);
            }
        }
    });

    it('EVERY designated survivor registers normally', async () => {
        for (const g of BLOCKED_GROUPS) {
            expect(await tryRegister(g.keep + g.keep, 2), `survivor ${g.keep}`).toBe(0);
        }
    });

    it('near-miss neighbours are separated correctly (😮 lives, 😯 does not)', async () => {
        // V7-27 repartitioned the moons onto MIRROR PAIRS: 🌓 is now a survivor
        // (it is distinguishable from every other surviving phase) and 🌗, its
        // exact reflection, is the blocked one.
        for (const [survivor, variant] of [['😮','😯'],['🕐','🕑'],['🌒','🌘'],['🌓','🌗'],['🌔','🌖'],
                                           ['💙','🩵'],['🖤','🩶'],['❤','♥'],['✔','🗸'],['😕','🙁']]) {
            expect(await tryRegister(survivor + survivor, 2), survivor).toBe(0);
            expect(await tryRegister(variant + variant, 2), variant).toBe(ERR_CONFUSABLE);
        }
    });

    it('ordinary names are untouched — no false positives', async () => {
        // V7-28 note: every name here is registered as TWO emoji and must really
        // BE two. '👨‍👩‍👧' alone is ONE (a ZWJ family), so it is paired with 🚀 —
        // before V7-28 this line claimed it was two and the contract believed it.
        for (const n of ['🚀🌙', '👨‍👩‍👧🚀', '🇮🇹🇮🇹', '👍👍', '⭐⭐', '🥰🥰', '🤝🤝'])
            expect(await tryRegister(n, 2), n).toBe(0);
    });

    it('a variant hidden anywhere in a longer name is still caught', async () => {
        expect(await tryRegister('🚀🌙☹', 3)).toBe(ERR_CONFUSABLE);
        expect(await tryRegister('♥🚀🌙', 3)).toBe(ERR_CONFUSABLE);
    });

    it('ADMIN cannot mint a blocked variant either', async () => {
        const name = '🙁🙁', nameHash = regNameHash(name), content = uriSuffixCell(name);
        const res = await s.admin.send({ to: s.registrar, value: GRAM('0.5'),
            body: adminMintBody({ nameHash, emojiCount: 2, numYears: 1, owner: alice.address,
                name, content, signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
        expect(exitOf(res, s.registrar)).toBe(ERR_CONFUSABLE);
    });

    it('ADMIN cannot list a blocked variant as an auction lot', async () => {
        const name = '♥', nameHash = regNameHash(name), content = uriSuffixCell(name);
        const res = await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: startAuctionBody({ nameHash, emojiCount: 1, numYears: 1,
                startBid: GRAM('300'), duration: 86400,
                name, content, signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        expect(exitOf(res, s.registrar)).toBe(ERR_CONFUSABLE);
    });

    it('a COMPROMISED SIGNER still cannot mint one — this is enforcement, not trust', async () => {
        // Re-point the registrar at a signer the attacker controls, then sign a
        // perfectly valid attestation for a blocked variant. The VM refuses it.
        const { updateSignerBody, applySignerBody, signSignerRotation } =
            await import('../wrappers/EmojiRegistrarV4');
        const { keyPairFromSeed } = await import('@ton/crypto');
        const evil = keyPairFromSeed(Buffer.alloc(32, 66));
        // V7-30: rotation is staged, so the attacker must also serve the
        // timelock before the key they control is live. It changes nothing here
        // — the point of this test is that even a live hostile signer is refused.
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'),
            body: updateSignerBody(evil.publicKey,
                signSignerRotation(evil.secretKey, evil.publicKey, s.registrar)) });
        s.bc.now! += DEFAULT_ADMIN_TIMELOCK + 1;
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: applySignerBody() });

        const name = '🕑🕑', nameHash = regNameHash(name), content = uriSuffixCell(name);
        const salt = 4242n;
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, salt, alice.address)) });
        s.bc.now! += 120;
        const res = await alice.send({ to: s.registrar, value: GRAM('60'),
            body: revealBody({ nameHash, salt, emojiCount: 2, numYears: 1, newOwner: alice.address,
                name, content, signature: signAttestationV2(nameHash, 2, content, evil.secretKey, sigUntil(), s.registrar, alice.address) }) });
        // R14B1-5: a REVEAL, so the refusal now rides in the RejectedRefund body —
        // and note that this is exactly the scenario that made the conversion
        // necessary: a hostile signer signs a name the chain refuses, and before
        // the fix the BUYER paid 60 GRAM for the discovery.
        expect(exitOrRefusal(res, s.registrar)).toBe(ERR_CONFUSABLE);
    });

    it('skin tones remain blocked by the same walk', async () => {
        expect(await tryRegister('👍🏽👍🏽', 2)).toBe(ERR_SKIN_TONE);
        expect(await tryRegister('👨🏽‍💻👨🏽‍💻', 2)).toBe(ERR_SKIN_TONE);
    });

    it('the signer refuses blocked variants too, so the UI never builds a doomed tx', async () => {
        // normalizeEmojiName rejects a blocked variant outright with reason
        // 'confusable_variant' — the front end can surface "🙁 is not available,
        // 😕 is the registrable form" before the user pays any gas. The chain is
        // the enforcement; this is the courtesy.
        const { normalizeEmojiName } = await import('../wrappers/normalization');
        for (const g of BLOCKED_GROUPS) {
            for (const v of g.block) {
                const r = normalizeEmojiName(v + v);
                expect(r.ok, `${v} must be refused by the signer`).toBe(false);
                // 🗸 U+1F5F8 is a dingbat, not an RGI emoji, so it trips the
                // not_emoji check first. Either reason keeps it off the chain.
                expect(['confusable_variant', 'not_emoji'], `${v}`).toContain(r.reason);
            }
            expect(normalizeEmojiName(g.keep + g.keep).ok, `survivor ${g.keep}`).toBe(true);
        }
    });
});
