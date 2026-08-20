// V7SignerRotation.spec.ts — V7-30.
//
// THE FINDING
// -----------
// docs/V7_FINDINGS.md states the threat model in its own words: it "explicitly
// includes a compromised admin key AND a compromised signer key". Two keys, two
// separate events. `UpdateSigner` was instant and admin-only, so the admin could
// install a key it had generated itself and use it in the very next message —
// the two events became one, and every "the signer must also attest this"
// control reduced to "the admin says so".
//
// THE FIX
// -------
// Rotation is now staged behind the SAME adminTimelock that already guards an
// admin handover, and the incoming key must prove possession:
//
//   UpdateSigner   admin stages a key + the new key's signature over
//                  H(0x454E5302 ‖ registrar ‖ newKey)
//   ApplySigner    permissionless, after the timelock — the rotation was already
//                  authorised, so leaving promotion to the admin alone would let
//                  a lost admin key strand a perfectly good signer
//   CancelSigner   admin, before the timelock
//
// The proof-of-possession is not security theatre against the admin (an admin
// can generate a key). It exists because rotating to a key nobody holds
// PERMANENTLY disables every issuance path with no way back, and this is the one
// message where a typo is unrecoverable.
//
// THE TRADE-OFF, STATED PLAINLY
// -----------------------------
// Emergency rotation of a compromised SIGNER now takes adminTimelock instead of
// one block. That cost is much smaller than it was before V7-28 and V7-29: a
// hostile signer can no longer lie about a tier (V7-28), cannot replay onto
// another deployment (V7-29a), and its attestations die on a policy change
// (V7-29b). What it can still do — attest a name at its true tier — is what any
// user can already buy at list price.
import { describe, it, expect } from 'vitest';
import { keyPairFromSeed } from '@ton/crypto';
// R13-2: ERR_BAD_SIGNATURE in Reveal REFUNDS instead of throwing now. It was the
// last throwing guard on the most expensive paid path, and THIS FILE describes
// exactly how it is reached with nobody at fault: `ApplySigner` is permissionless,
// so a buyer holding an honestly-obtained attestation over the OLD key loses the
// race and their reveal lands after the rotation. Measured before the fix, with a
// bounce-stripped wallet: the registrar kept 29.99 of 30 GRAM. The reason 402 now
// travels in the RejectedRefund body, so `registerWith` reads it with
// `exitOrRefusal` and every assertion below still pins the SPECIFIC code.
import { sigUntil, deployStack, GRAM, exitOf, exitOrRefusal, Stack } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    updateSignerBody, applySignerBody, cancelSignerBody, signSignerRotation,
    setAdminTimelockBody, initiateAdminTransferBody, DEFAULT_ADMIN_TIMELOCK,
} from '../wrappers/EmojiRegistrarV4';

const ERR_NOT_ADMIN = 401;
const ERR_BAD_SIGNATURE = 402;
const ERR_TIMELOCK_ACTIVE = 420;
const ERR_BAD_SIGNER_KEY = 458;
const ERR_NO_PENDING_SIGNER = 459;
// R14B1-16: the chain caps the attestation window at MAX_SIG_WINDOW = 3600, so
// there is no such thing as a FAR window any more. This is now the widest window
// the registrar will accept, measured against the live sandbox clock.
const FAR = () => sigUntil(s.bc);

let s: Stack;

/** register with whichever key we are testing; 0 means the signer was accepted */
async function registerWith(secretKey: Buffer, name: string, salt: bigint) {
    const buyer = await s.bc.treasury('buyer' + salt);
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now! += 120;
    const r = await buyer.send({
        to: s.registrar, value: GRAM('200'),
        body: revealBody({
            nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address, name, content,
            signature: signAttestationV2(h, 2, content, secretKey, FAR(), s.registrar, buyer.address),
        }),
    });
    return exitOrRefusal(r, s.registrar);
}

describe('V7-30  signer rotation is staged, not instant', () => {
    it('THE ATTACK: an admin cannot install and use a key it controls in the same window', async () => {
        s = await deployStack({ fund: '300' });
        const evil = keyPairFromSeed(Buffer.alloc(32, 66));

        const stage = await s.admin.send({
            to: s.registrar, value: GRAM('0.1'),
            body: updateSignerBody(evil.publicKey, signSignerRotation(evil.secretKey, evil.publicKey, s.registrar)),
        });
        expect(exitOf(stage, s.registrar)).toBe(0);

        // pre-V7-30 the evil key was live right here
        expect(await registerWith(evil.secretKey, '\u{1F680}\u{1F319}', 1n)).toBe(ERR_BAD_SIGNATURE);
        // and the real signer is still in charge for the whole window
        expect(await registerWith(s.signer.secretKey, '\u{1F680}\u{1F319}', 2n)).toBe(0);

        // applying early is refused
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: applySignerBody() }),
                      s.registrar)).toBe(ERR_TIMELOCK_ACTIVE);

        // ... and only after the full timelock does the rotation take effect
        s.bc.now! += DEFAULT_ADMIN_TIMELOCK + 1;
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: applySignerBody() }),
                      s.registrar)).toBe(0);
        expect(await registerWith(evil.secretKey, '\u{1F525}\u{1F40D}', 3n)).toBe(0);
        expect(await registerWith(s.signer.secretKey, '\u{1F48E}\u{1F31F}', 4n)).toBe(ERR_BAD_SIGNATURE);
    });

    it('a key whose holder cannot prove possession is refused — issuance cannot be bricked by a typo', async () => {
        s = await deployStack({ fund: '100' });
        const real = keyPairFromSeed(Buffer.alloc(32, 77));
        const other = keyPairFromSeed(Buffer.alloc(32, 78));

        // proof by the WRONG key
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.1'),
            body: updateSignerBody(real.publicKey, signSignerRotation(other.secretKey, real.publicKey, s.registrar)),
        }), s.registrar)).toBe(ERR_BAD_SIGNATURE);

        // proof addressed to a DIFFERENT registrar
        const b = await deployStack({ fund: '50', referralBps: 700 });
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.1'),
            body: updateSignerBody(real.publicKey, signSignerRotation(real.secretKey, real.publicKey, b.registrar)),
        }), s.registrar)).toBe(ERR_BAD_SIGNATURE);

        // the zero key is refused outright
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.1'),
            body: updateSignerBody(Buffer.alloc(32), Buffer.alloc(64)),
        }), s.registrar)).toBe(ERR_BAD_SIGNER_KEY);

        // a correct proof stages
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.1'),
            body: updateSignerBody(real.publicKey, signSignerRotation(real.secretKey, real.publicKey, s.registrar)),
        }), s.registrar)).toBe(0);
    });

    it('a staged rotation can be cancelled by the admin, and only by the admin', async () => {
        s = await deployStack({ fund: '200' });
        const mallory = await s.bc.treasury('mallory');
        const next = keyPairFromSeed(Buffer.alloc(32, 88));

        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.1'),
            body: updateSignerBody(next.publicKey, signSignerRotation(next.secretKey, next.publicKey, s.registrar)),
        }), s.registrar)).toBe(0);

        expect(exitOf(await mallory.send({ to: s.registrar, value: GRAM('0.1'), body: cancelSignerBody() }),
                      s.registrar)).toBe(ERR_NOT_ADMIN);
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: cancelSignerBody() }),
                      s.registrar)).toBe(0);

        // after the cancel there is nothing to apply, even once the clock has run.
        // R14B1-3: 459 is a REFUND now, not a throw — ApplySigner is permissionless
        // by design, so the loser of a keeper race is the expected caller here and
        // a throw kept their whole message value (measured: 0.998943 of 1.0 GRAM).
        s.bc.now! += DEFAULT_ADMIN_TIMELOCK + 1;
        expect(exitOrRefusal(await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: applySignerBody() }),
                      s.registrar)).toBe(ERR_NO_PENDING_SIGNER);
        // and the original signer never lost its authority
        expect(await registerWith(s.signer.secretKey, '\u{1F680}\u{1F319}', 5n)).toBe(0);
    });

    it('ApplySigner is permissionless, so a lost admin key cannot strand a staged signer', async () => {
        s = await deployStack({ fund: '200' });
        const bystander = await s.bc.treasury('bystander');
        const next = keyPairFromSeed(Buffer.alloc(32, 99));

        await s.admin.send({
            to: s.registrar, value: GRAM('0.1'),
            body: updateSignerBody(next.publicKey, signSignerRotation(next.secretKey, next.publicKey, s.registrar)),
        });
        s.bc.now! += DEFAULT_ADMIN_TIMELOCK + 1;
        expect(exitOf(await bystander.send({ to: s.registrar, value: GRAM('0.1'), body: applySignerBody() }),
                      s.registrar)).toBe(0);
        expect(await registerWith(next.secretKey, '\u{1F680}\u{1F319}', 6n)).toBe(0);

        // and it is single-use — a replay of ApplySigner finds nothing staged.
        // R14B1-3: refunded, not thrown. See the note in the previous test.
        expect(exitOrRefusal(await bystander.send({ to: s.registrar, value: GRAM('0.1'), body: applySignerBody() }),
                      s.registrar)).toBe(ERR_NO_PENDING_SIGNER);
    });

    it('the delay is the LIVE timelock, and a shortened timelock does not shorten it retroactively', async () => {
        s = await deployStack({ fund: '200' });
        const next = keyPairFromSeed(Buffer.alloc(32, 111));

        // V7-19b: a DECREASE of adminTimelock is itself delayed by the timelock,
        // so an admin cannot set it to zero and rotate in the same window.
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.1'), body: setAdminTimelockBody(600),
        }), s.registrar)).toBe(0);

        await s.admin.send({
            to: s.registrar, value: GRAM('0.1'),
            body: updateSignerBody(next.publicKey, signSignerRotation(next.secretKey, next.publicKey, s.registrar)),
        });
        // 601s in: if the decrease had taken effect immediately, this would apply
        s.bc.now! += 601;
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: applySignerBody() }),
                      s.registrar)).toBe(ERR_TIMELOCK_ACTIVE);
        expect(await registerWith(s.signer.secretKey, '\u{1F680}\u{1F319}', 7n)).toBe(0);
    });
});

// ---------------------------------------------------------------------------
// V7-33 — the getters a monitor watches must not lie about the timelock.
//
// V7-19b delays a DECREASE of adminTimelock by the OLD timelock, so between
// staging and maturity the stored field and the effective one differ.
// adminTimelock() and adminTransferReadyAt() both read the stored field, so an
// operator watching for a hostile takeover was told it completes ~47h later than
// it actually does. A timelock is only worth what the alarm on it is worth.
// ---------------------------------------------------------------------------
describe('V7-33  staged state is visible and the getters report the effective values', () => {
    const num = async (m: string, args: (number | bigint)[] = []) =>
        (await s.bc.runGetMethod(s.registrar, m, args.map((v) => ({ type: 'int', value: BigInt(v) }) as any)));

    it('adminTransferReadyAt reflects a matured timelock DECREASE, not the stale one', async () => {
        s = await deployStack({ fund: '100' });
        const buyer = await s.bc.treasury('buyer');

        expect(Number((await num('adminTimelock')).stackReader.readBigNumber())).toBe(DEFAULT_ADMIN_TIMELOCK);
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setAdminTimelockBody(3600) });

        // staged, not applied: both the staged value and its maturity are readable
        const p = await num('pendingAdminTimelock');
        expect(Number(p.stackReader.readBigNumber())).toBe(3600);
        expect(Number(p.stackReader.readBigNumber())).toBeGreaterThan(0);
        expect(Number((await num('adminTimelock')).stackReader.readBigNumber())).toBe(DEFAULT_ADMIN_TIMELOCK);

        // once matured, the getter reports the value that will actually apply
        s.bc.now! += DEFAULT_ADMIN_TIMELOCK + 1;
        expect(Number((await num('adminTimelock')).stackReader.readBigNumber())).toBe(3600);

        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: initiateAdminTransferBody(buyer.address) });
        const readyAt = Number((await num('adminTransferReadyAt')).stackReader.readBigNumber());
        // pre-V7-33 this reported now + 172800 while the transfer completes at now + 3600
        expect(readyAt - s.bc.now!).toBe(3600);
    });

    it('the staged signer key is readable for the whole window, which is V7-30s premise', async () => {
        s = await deployStack({ fund: '100' });
        const next = keyPairFromSeed(Buffer.alloc(32, 123));

        let ps = await num('pendingSigner');
        expect(ps.stackReader.readBigNumber()).toBe(0n);
        expect(ps.stackReader.readBigNumber()).toBe(0n);

        await s.admin.send({
            to: s.registrar, value: GRAM('0.1'),
            body: updateSignerBody(next.publicKey, signSignerRotation(next.secretKey, next.publicKey, s.registrar)),
        });
        ps = await num('pendingSigner');
        expect(ps.stackReader.readBigNumber()).toBe(BigInt('0x' + next.publicKey.toString('hex')));
        expect(Number(ps.stackReader.readBigNumber()) - s.bc.now!).toBe(DEFAULT_ADMIN_TIMELOCK);

        s.bc.now! += DEFAULT_ADMIN_TIMELOCK + 1;
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: applySignerBody() });
        ps = await num('pendingSigner');
        expect(ps.stackReader.readBigNumber()).toBe(0n);   // cleared on apply
    });

    it('syncNonceOf exposes the value F-12s stale-sync guard actually keys on', async () => {
        s = await deployStack({ fund: '200' });
        const name = '\u{1F680}\u{1F319}';
        const h = regNameHash(name);
        expect(Number((await num('syncNonceOf', [h])).stackReader.readBigNumber())).toBe(0);
        expect(await registerWith(s.signer.secretKey, name, 9n)).toBe(0);
        expect(Number((await num('syncNonceOf', [h])).stackReader.readBigNumber())).toBeGreaterThan(0);
    });
});
