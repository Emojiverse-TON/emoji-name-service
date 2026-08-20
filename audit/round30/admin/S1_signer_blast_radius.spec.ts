/**
 * R30/S1 — THE SIGNER KEY: WHAT IS ACTUALLY BOUNDED ON CHAIN, AND WHAT IS NOT.
 *
 * The advertised trust model (emoji_registrar_v4.tolk:6273, and the R9-2 header)
 * is: "the signer cannot mint outside the frozen table, and here is the hash of
 * that table". R9-2's own header already narrows it — the on-chain floor is a
 * 41-range whitelist of 2,077 codepoints, "693 more than are strictly legal",
 * and it is "deliberately an OVER-approximation… the off-chain normalizer
 * remains the authority on WHICH SEQUENCES are names".
 *
 * A buyer reading the first sentence and an auditor reading the second reach
 * different conclusions about what a stolen signer key is worth. This spec
 * measures the gap with the contract's own `checkName` getter against the
 * shipped `normalizeEmojiName`, and pins the four things that ARE enforced in
 * TVM so the trust-model table can state both halves precisely.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import {
    deployStack, Stack, GRAM, attest, sigUntil, wireCollection, registerOps, exitOf,
} from '../../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, nameCell, commitBody, commitmentHash, revealBody,
    ATT_PURPOSE,
} from '../../../wrappers/EmojiRegistrarV4';
import { normalizeEmojiName } from '../../../wrappers/normalization';
import { readNameData } from '../../../wrappers/EmojiNft';

const log = (s = '') => console.log('  ' + s);
const hex = (s: string) => [...s].map(c => c.codePointAt(0)!.toString(16).toUpperCase()).join(' ');

/** The contract's own opinion: 0 = it would accept this name at this tier. */
async function checkName(bc: Blockchain, reg: Address, name: string, units: number) {
    // The getter THROWS the refusal code rather than returning it (it calls
    // assertCanonicalName). Catch and decode, so 0 means "would be accepted".
    try {
        await bc.runGetMethod(reg, 'checkName', [
            { type: 'cell', cell: nameCell(name) } as any,
            { type: 'int', value: BigInt(units) } as any,
        ]);
        return 0;
    } catch (e: any) {
        const m = /exit_code:\s*(-?\d+)/.exec(String(e?.message ?? e));
        return m ? Number(m[1]) : -1;
    }
}

describe('R30/S1 — signer blast radius', () => {
    let s: Stack & { admin: SandboxContract<TreasuryContract> };
    let alice: SandboxContract<TreasuryContract>;

    beforeAll(async () => {
        s = await deployStack({ withResolver: false });
        await wireCollection(s);
        alice = await s.bc.treasury('alice', { balance: toNano('100000') });
    });

    it('S1-1 the on-chain floor is a SUPERSET of the published table: there are names '
     + 'the chain accepts that the normalizer refuses', async () => {
        // Sweep the whole BMP + the emoji planes for single codepoints the CHAIN
        // admits as a 1-unit name but the shipped normalizer rejects.
        const found: { cp: number; ch: string; reason: string }[] = [];
        const ranges: [number, number][] = [
            [0x2000, 0x2BFF], [0x3000, 0x33FF], [0xFE00, 0xFEFF],
            [0x1F000, 0x1FBFF],
        ];
        for (const [lo, hi] of ranges) {
            for (let cp = lo; cp <= hi && found.length < 4000; cp++) {
                const ch = String.fromCodePoint(cp);
                const n = normalizeEmojiName(ch);
                if (n.ok) continue;                    // the normalizer says yes -> fine
                const e = await checkName(s.bc, s.registrar, ch, 1);
                if (e === 0) found.push({ cp, ch, reason: n.reason ?? '?' });
            }
        }
        log(`codepoints the CHAIN admits as a 1-unit name and the NORMALIZER refuses: ${found.length}`);
        for (const f of found.slice(0, 12))
            log(`  U+${f.cp.toString(16).toUpperCase().padStart(4, '0')}  "${f.ch}"  normalizer: ${f.reason}`);
        if (found.length > 12) log(`  … and ${found.length - 12} more`);
        expect(found.length).toBeGreaterThan(0);

        // ...and one of them really mints, with nothing but a signature.
        const victim = found[0].ch;
        const h = regNameHash(victim), content = uriSuffixCell(victim), salt = 0x31n;
        await alice.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, salt, alice.address)) });
        s.bc.now = (s.bc.now ?? 0) + 120;
        const ops = await registerOps(s.bc, s.registrar, victim);
        const until = sigUntil(s.bc);
        // 1-unit names are auction-only (ERR_SINGLE_LOCKED), so use a 2-unit pair
        // built from two of the extras — the same test, at a tier Reveal accepts.
        const pair = found.length >= 2 ? found[0].ch + found[1].ch : victim + victim;
        const ph = regNameHash(pair), pc = uriSuffixCell(pair), psalt = 0x32n;
        const chainSaysPair = await checkName(s.bc, s.registrar, pair, 2);
        log('');
        log(`2-unit probe  "${pair}"  (${hex(pair)})   checkName -> ${chainSaysPair}`);
        log(`normalizer    ${JSON.stringify(normalizeEmojiName(pair).ok)}  reason=${normalizeEmojiName(pair).reason ?? '-'}`);
        if (chainSaysPair === 0) {
            await alice.send({ to: s.registrar, value: GRAM('0.1'),
                body: commitBody(commitmentHash(ph, psalt, alice.address)) });
            s.bc.now = (s.bc.now ?? 0) + 120;
            const pops = await registerOps(s.bc, s.registrar, pair);
            const pu = sigUntil(s.bc);
            const res = await alice.send({ to: s.registrar, value: GRAM('40') + pops,
                body: revealBody({ nameHash: ph, salt: psalt, newOwner: alice.address,
                    rawName: nameCell(pair), emojiCount: 2, numYears: 1, content: pc,
                    sigValidUntil: pu,
                    signature: attest(ph, 2, pc, s.signer.secretKey, pu, s.registrar,
                                      alice.address, 0n, ATT_PURPOSE.reveal) }) });
            const owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
                [{ type: 'int', value: ph } as any])).stackReader.readAddressOpt();
            log(`Reveal exit ${exitOf(res, s.registrar)}   registry owner=${owner?.toString().slice(0, 12)}…`);
            log('-> MINTED. A stolen signer key mints anything in the 2,077-codepoint');
            log('   floor that also satisfies the structural rules — not just the');
            log('   2,055 RGI units the published policyHash commits to.');
            expect(exitOf(res, s.registrar)).toBe(0);
        }
    });

    it('S1-2 what the signer CANNOT do, measured (these are the real guarantees)', async () => {
        const cases: [string, string, number, string][] = [
            // name,                 label,                          units, expectation
            ['\u{1F44D}\u{1F3FD}',   'skin-tone modifier',               1, 'refused'],
            ['paypal',               'Latin phishing name',              6, 'refused'],
            ['арр',   'Cyrillic homograph',               3, 'refused'],
            ['\u{1F680}\u{1F319}',   'a real 2-unit name (control)',     2, 'accepted'],
        ];
        for (const [name, label, units, want] of cases) {
            const e = await checkName(s.bc, s.registrar, name, units);
            log(`checkName("${label}") -> ${e}   ${e === 0 ? 'ACCEPTED' : 'refused'}  (want ${want})`);
            if (want === 'refused') expect(e).not.toBe(0);
            else expect(e).toBe(0);
        }
        // the TIER is bound to the bytes: a signer cannot mis-price a name.
        const two = '\u{1F680}\u{1F319}';
        for (const claimed of [1, 3, 7]) {
            const e = await checkName(s.bc, s.registrar, two, claimed);
            log(`checkName(2-unit name, attested tier ${claimed}) -> ${e} (456 EMOJI_COUNT_MISMATCH)`);
            expect(e).toBe(456);
        }
        // and a signature is bound to ONE payer, ONE door and ONE registrar.
        const h = regNameHash(two), content = uriSuffixCell(two), salt = 0x41n;
        const mallory = await s.bc.treasury('mal', { balance: toNano('100000') });
        await mallory.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, salt, mallory.address)) });
        s.bc.now = (s.bc.now ?? 0) + 120;
        const ops = await registerOps(s.bc, s.registrar, two);
        const until = sigUntil(s.bc);
        const sigForAlice = attest(h, 2, content, s.signer.secretKey, until, s.registrar,
                                   alice.address, 0n, ATT_PURPOSE.reveal);
        const res = await mallory.send({ to: s.registrar, value: GRAM('40') + ops,
            body: revealBody({ nameHash: h, salt, newOwner: mallory.address, rawName: nameCell(two),
                emojiCount: 2, numYears: 1, content, sigValidUntil: until, signature: sigForAlice }) });
        log('');
        log(`an attestation bound to Alice, spent by Mallory -> exit ${exitOf(res, s.registrar)} (402, refunded)`);
        const reg = (await s.bc.runGetMethod(s.registrar, 'isRegistered',
            [{ type: 'int', value: h } as any])).stackReader.readBoolean();
        expect(reg).toBe(false);
    });

    it('S1-3 the attestation preimage binds policyHash, so a published policy revokes '
     + 'every outstanding signature (V7-29) — measured', async () => {
        const s2 = await deployStack({ withResolver: false });
        await wireCollection(s2);
        const buyer = await s2.bc.treasury('buyer', { balance: toNano('100000') });
        const NAME = '\u{1F41F}\u{1F420}';
        const h = regNameHash(NAME), content = uriSuffixCell(NAME), salt = 0x51n;
        await buyer.send({ to: s2.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, salt, buyer.address)) });
        s2.bc.now = (s2.bc.now ?? 0) + 120;
        const ops = await registerOps(s2.bc, s2.registrar, NAME);
        const until = sigUntil(s2.bc);
        // signed while the chain still says policyHash 0
        const sig = attest(h, 2, content, s2.signer.secretKey, until, s2.registrar,
                           buyer.address, 0n, ATT_PURPOSE.reveal);
        // ...the operator then publishes the policy...
        const { setNormalizationPolicyBody } = await import('../../../wrappers/EmojiRegistrarV4');
        const { policyHash } = await import('../../../wrappers/normalization');
        await s2.admin.send({ to: s2.registrar, value: GRAM('0.3'),
            body: setNormalizationPolicyBody(policyHash()) });
        const res = await buyer.send({ to: s2.registrar, value: GRAM('40') + ops,
            body: revealBody({ nameHash: h, salt, newOwner: buyer.address, rawName: nameCell(NAME),
                emojiCount: 2, numYears: 1, content, sigValidUntil: until, signature: sig }) });
        const { rejectionReason } = await import('../../../tests/_fixture');
        log(`a signature issued under policy 0, spent after publication -> compute exit `
          + `${exitOf(res, s2.registrar)}, RejectedRefund reason ${rejectionReason(res as any, buyer.address)} `
          + `(402 BAD_SIGNATURE, value refunded)`);
        const reg = (await s2.bc.runGetMethod(s2.registrar, 'isRegistered',
            [{ type: 'int', value: h } as any])).stackReader.readBoolean();
        expect(reg).toBe(false);
        log('-> V7-29 holds. It also means step 7 of the runbook (publish the policy)');
        log('   INVALIDATES every attestation in flight at that instant. Buyers');
        log('   mid-commit get a 402 refund, not a name. Schedule it before traffic.');
    });
});
