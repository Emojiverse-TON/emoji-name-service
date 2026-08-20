// V7Attestation.spec.ts — V7-29.
//
// THE FINDING
// -----------
// The attestation was H(nameHash ‖ emojiCount ‖ contentHash ‖ sigValidUntil).
// It named the NAME but not the CONTRACT and not the RULESET, which cost two
// separate properties:
//
//   V7-29a  CROSS-DEPLOYMENT REPLAY. Any registrar trusting the same signer key
//           accepted the same signature. Testnet, staging, a v5 successor, a
//           fork, a second instance run by a partner — one harvested attestation
//           registered the same name on all of them. This is precisely what
//           `subwallet_id` exists for in telemint and in every TON wallet, and
//           the registrar had no equivalent.
//
//   V7-29b  POLICY BINDING. `normalizationPolicyHash` is published on-chain and
//           one-way lockable, and the contract's own comment says it "publishes
//           — and can permanently FREEZE — which ruleset the signer is
//           authorised to apply". Nothing consumed it. A signature produced
//           under policy v1 still minted after the admin had published policy v2
//           AND locked it, so the freeze bought exactly nothing.
//
// THE FIX
// -------
// attestationHash() now carries a domain cell: a 32-bit tag, the registrar's own
// address, and the live normalizationPolicyHash. Both properties come out of the
// same change, and both are proved below against a real second deployment rather
// than argued from the source.
import { describe, it, expect } from 'vitest';
import { Address, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
// R13-2: ERR_BAD_SIGNATURE in Reveal no longer THROWS. It was the last throwing
// guard on the most expensive paid path and it is reachable through no fault of
// the buyer (permissionless ApplySigner rotating the key between signing and
// reveal — measured: the registrar kept 29.99 of 30 GRAM from a bounce-stripped
// wallet). It is now refundAndStop, so the compute exit is 0 and the reason, 402,
// travels in the RejectedRefund body. `exitOrRefusal` reports whichever mechanism
// the contract used, so every assertion below still pins the SPECIFIC code — the
// whole point of this file is that each attestation field is load-bearing.
import { deployStack, GRAM, exitOf, exitOrRefusal, sigUntil, Stack } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    attestationHashV2, setNormalizationPolicyBody, lockNormalizationPolicyBody,
} from '../wrappers/EmojiRegistrarV4';

const ERR_BAD_SIGNATURE = 402;
// R14B1-16: there is no FAR window any more — MAX_SIG_WINDOW caps every
// attestation at 3600 seconds on chain. This suite holds TWO chains alive at
// once, which is precisely the case `sigUntil(bc)` exists for: the wrapper's
// default clock tracks only the most recently deployed stack, so each signature
// names the chain it is meant for.

async function register(
    s: Stack, buyer: SandboxContract<TreasuryContract>, name: string, count: number,
    salt: bigint, signature: Buffer,
) {
    const h = regNameHash(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now! += 120;
    const r = await buyer.send({
        to: s.registrar, value: GRAM('200'),
        body: revealBody({
            nameHash: h, salt, emojiCount: count, numYears: 1, newOwner: buyer.address,
            name, content: uriSuffixCell(name), signature,
        }),
    });
    return exitOrRefusal(r, s.registrar);
}

const policyOf = async (s: Stack): Promise<{ hash: bigint; locked: boolean }> => {
    const r = await s.bc.runGetMethod(s.registrar, 'normalizationPolicy', []);
    return { hash: r.stackReader.readBigNumber(), locked: r.stackReader.readBoolean() };
};

describe('V7-29a  an attestation is valid for exactly one registrar', () => {
    it('a signature harvested from registrar A is refused by registrar B, same signer key', async () => {
        const a = await deployStack({ fund: '200' });
        const b = await deployStack({ fund: '200', referralBps: 700 });
        expect(a.registrar.toString()).not.toBe(b.registrar.toString());
        // the premise: both deployments trust the SAME signer
        expect(Buffer.compare(a.signer.publicKey, b.signer.publicKey)).toBe(0);

        const name = '\u{1F680}\u{1F319}';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        // R24-1 ADDED A SECOND SCOPING FIELD, AND IT WOULD HAVE CONFOUNDED THIS
        // TEST. The attestation now binds the PAYER as well as the registrar, so
        // two different buyers would make the cross-deployment refusal ambiguous
        // — it could be the registrar OR the sender. Both chains therefore use a
        // treasury seeded IDENTICALLY, so `ua.address == ub.address` and the only
        // thing that differs between the two spends is the registrar, which is
        // exactly what V7-29a is about.
        const ua = await a.bc.treasury('u29a');
        const ub = await b.bc.treasury('u29a');
        expect(ua.address.toString(), 'the payer must be identical on both chains')
            .toBe(ub.address.toString());
        const sigForA = signAttestationV2(h, 2, content, a.signer.secretKey, sigUntil(a.bc), a.registrar,
                                          ua.address);
        expect(await register(a, ua, name, 2, 1n, sigForA)).toBe(0);
        // pre-V7-29 this was 0 as well — the same signature bought the name twice
        expect(await register(b, ub, name, 2, 1n, sigForA)).toBe(ERR_BAD_SIGNATURE);

        // and B still works with an attestation actually addressed to B
        const sigForB = signAttestationV2(h, 2, content, b.signer.secretKey, sigUntil(b.bc), b.registrar,
                                          ub.address);
        expect(await register(b, ub, name, 2, 2n, sigForB)).toBe(0);
    });

    it('the domain tag is part of the preimage, so the two hashes differ', async () => {
        const a = await deployStack({ fund: '50' });
        const b = await deployStack({ fund: '50', referralBps: 700 });
        const h = regNameHash('\u{1F680}\u{1F319}');
        const content = uriSuffixCell('\u{1F680}\u{1F319}');
        // the SAME window on both, so the only difference is the registrar
        const until = sigUntil(a.bc);
        // R24-1: same payer on both, so the registrar is still the only variable.
        const payer = new Address(0, Buffer.alloc(32, 0x29));
        const ha = attestationHashV2(h, 2, content, until, a.registrar, payer);
        const hb = attestationHashV2(h, 2, content, until, b.registrar, payer);
        expect(Buffer.compare(ha, hb)).not.toBe(0);
        // ...and the R24-1 field is load-bearing in the same way: one registrar,
        // two payers, two different preimages.
        const hc = attestationHashV2(h, 2, content, until, a.registrar,
                                     new Address(0, Buffer.alloc(32, 0x2a)));
        expect(Buffer.compare(ha, hc)).not.toBe(0);
    });
});

describe('V7-29b  the published normalization policy actually gates issuance', () => {
    it('an attestation signed under the old policy dies when the policy changes', async () => {
        const s = await deployStack({ fund: '200' });
        const user = await s.bc.treasury('u1');
        const name = '\u{1F308}\u{2728}';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);

        const before = await policyOf(s);
        const sigOld = signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(s.bc), s.registrar,
                                         user.address, before.hash);   // R24-1: bound to the payer

        // admin publishes a NEW policy and freezes it forever
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.1'), body: setNormalizationPolicyBody(0xdeadbeefn),
        }), s.registrar)).toBe(0);
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.1'), body: lockNormalizationPolicyBody(),
        }), s.registrar)).toBe(0);

        const after = await policyOf(s);
        expect(after.hash).toBe(0xdeadbeefn);
        expect(after.locked).toBe(true);
        expect(after.hash).not.toBe(before.hash);

        // pre-V7-29 this minted: the lock was decorative
        expect(await register(s, user, name, 2, 10n, sigOld)).toBe(ERR_BAD_SIGNATURE);

        // re-attesting under the CURRENT policy works, so the change is a
        // revocation of outstanding signatures, not a bricking of the registrar
        const sigNew = signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(s.bc), s.registrar,
                                         user.address, after.hash);   // R24-1
        expect(await register(s, user, name, 2, 11n, sigNew)).toBe(0);
    });

    it('once the policy is locked, every future attestation is bound to that one ruleset', async () => {
        const s = await deployStack({ fund: '200' });
        const user = await s.bc.treasury('u2');
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setNormalizationPolicyBody(0xc0ffeen) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: lockNormalizationPolicyBody() });

        const name = '\u{1F525}\u{1F40D}';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        // an attestation claiming a DIFFERENT policy cannot be honoured
        const wrong = signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(s.bc), s.registrar,
                                        user.address, 0xdeadbeefn);   // R24-1
        expect(await register(s, user, name, 2, 20n, wrong)).toBe(ERR_BAD_SIGNATURE);

        const right = signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(s.bc), s.registrar,
                                        user.address, 0xc0ffeen);   // R24-1
        expect(await register(s, user, name, 2, 21n, right)).toBe(0);
    });
});
