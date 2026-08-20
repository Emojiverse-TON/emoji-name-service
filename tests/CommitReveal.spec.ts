// Registrar v3 — commit-reveal front-run protection tests.
// Proves: happy-path two-step registration; reveal-without-commit rejected;
// front-runner cannot reuse a victim's reveal; min-delay + max-age enforced;
// commitment single-use; admin timing bounded.

import { describe, it, expect, beforeEach } from 'vitest';
// R14B1-16: this suite builds its own chain, so it must quote its own clock.
import { sigUntil } from './_fixture';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, Cell, toNano, contractAddress } from '@ton/core';
import { runTolkCompiler } from '@ton/tolk-js';
import { KeyPair, keyPairFromSeed } from '@ton/crypto';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    regNameHash, uriSuffixCell, DEFAULT_PRICES,     DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    registrarV2StorageCell, signAttestationV2, RegistrarV2Config,
    commitmentHash, commitBody, revealBody, setCommitTimingBody } from '../wrappers/EmojiRegistrarV4';

const ROOT = path.resolve(__dirname, '..');
async function compile(entry: string): Promise<Cell> {
    const r = await runTolkCompiler({ entrypointFileName: entry,
        fsReadCallback: (p: string) => fs.readFileSync(path.join(ROOT, 'contracts', path.basename(p)), 'utf-8') });
    if (r.status === 'error') throw new Error(r.message);
    return Cell.fromBoc(Buffer.from(r.codeBoc64, 'base64'))[0];
}
function txsTo(res: any, to: Address) {
    return res.transactions.filter((t: any) => t.inMessage?.info?.dest instanceof Address && t.inMessage.info.dest.equals(to));
}
function exitTo(res: any, to: Address): number | undefined {
    const txs = txsTo(res, to); if (!txs.length) return undefined;
    const t = txs[txs.length - 1];
    return t.description?.computePhase?.type === 'vm' ? t.description.computePhase.exitCode : undefined;
}


/** R8-12: the four realistic failures now REFUND and return 0 rather than throw,
 *  because a throw keeps the money when the sender stripped the bounce flag
 *  (verified live on a local net: OpenMask does exactly that). The rejection
 *  reason moved from the exit code to the refund message body. */
function rejectCode(r: any, regAddr: any): number {
    for (const t of r.transactions ?? []) {
        for (const m of (t.outMessages?.values?.() ?? [])) {
            const sl = (m as any).body?.beginParse?.();
            if (!sl || sl.remainingBits < 96) continue;
            if (sl.loadUint(32) !== 0x7e3a11c5) continue;
            sl.loadUint(64);
            return sl.loadUint(32);
        }
    }
    return exitTo(r, regAddr);
}

describe('Registrar v3 — commit-reveal front-run protection', () => {
    let regCode: Cell;
    let bc: Blockchain;
    let admin: SandboxContract<TreasuryContract>;
    let victim: SandboxContract<TreasuryContract>;
    let attacker: SandboxContract<TreasuryContract>;
    let signer: KeyPair;
    let regAddr: Address;
    const NOW = 1_800_000_000;

    beforeEach(async () => {
        regCode = regCode ?? await compile('emoji_registrar_v4.tolk');
        bc = await Blockchain.create();
        bc.now = NOW;
        admin = await bc.treasury('admin');
        victim = await bc.treasury('victim');
        attacker = await bc.treasury('attacker');
        signer = keyPairFromSeed(randomBytes(32));
        const cfg: RegistrarV2Config = {
            admin: admin.address,
            config: {
                feeDestination: admin.address, signerPublicKey: signer.publicKey, nftCollection: null,
                prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE },
            resolvers: [] };
        const init = { code: regCode, data: registrarV2StorageCell(cfg) };
        regAddr = contractAddress(0, init);
        await admin.send({ to: regAddr, value: toNano('1'), init, bounce: false });
    });

    // helper: perform a valid commit + reveal for `name` by `who`
    function makeReveal(name: string, count: number, who: SandboxContract<TreasuryContract>, salt: bigint) {
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const sig = signAttestationV2(h, count, content, signer.secretKey, sigUntil(bc), regAddr, who.address);
        return { h, content, sig, cmt: commitmentHash(h, salt, who.address) };
    }

    it('CR1. happy path: commit, wait min delay, reveal -> registered', async () => {
        const name = '🌈✨'; const salt = 12345n;
        const { h, content, sig, cmt } = makeReveal(name, 2, victim, salt);
        // commit
        const c = await victim.send({ to: regAddr, value: toNano('0.1'), body: commitBody(cmt) });
        expect(exitTo(c, regAddr)).toBe(0);
        // reveal too soon -> ERR_COMMIT_TOO_NEW (414)
        const early = await victim.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: victim.address, name, content, signature: sig }) });
        expect(rejectCode(early, regAddr)).toBe(414);
        // advance past min delay, reveal -> success
        bc.now = NOW + 61;
        const r = await victim.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: victim.address, name, content, signature: sig }) });
        expect(exitTo(r, regAddr)).toBe(0);
        const reg = await bc.runGetMethod(regAddr, 'isRegistered', [{ type: 'int', value: h }]);
        expect(reg.stackReader.readBoolean()).toBe(true);
    });

    it('CR2. reveal WITHOUT a prior commit is rejected', async () => {
        const name = '🎯🎪'; const salt = 999n;
        const { h, content, sig } = makeReveal(name, 2, victim, salt);
        bc.now = NOW + 61;
        const r = await victim.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: victim.address, name, content, signature: sig }) });
        expect(rejectCode(r, regAddr)).toBe(413); // ERR_NO_COMMITMENT
    });

    it('CR3. FRONT-RUN DEFENSE: attacker cannot reuse a reveal', async () => {
        const name = '💎💎'; const salt = 555n;
        const v = makeReveal(name, 2, victim, salt);
        // victim commits
        await victim.send({ to: regAddr, value: toNano('0.1'), body: commitBody(v.cmt) });
        bc.now = NOW + 61;
        // attacker sees the victim's reveal in the mempool and copies it verbatim,
        // but sends it from the ATTACKER address. The contract recomputes the
        // commitment from the SENDER (attacker) -> no matching commit -> rejected.
        const stolen = await attacker.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: v.h, salt, emojiCount: 2, numYears: 1, newOwner: attacker.address, name, content: v.content, signature: v.sig }) });
        expect(rejectCode(stolen, regAddr)).toBe(413); // ERR_NO_COMMITMENT — bound to committer address

        // even if attacker sets newOwner=victim to match, still their address != committer
        const stolen2 = await attacker.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: v.h, salt, emojiCount: 2, numYears: 1, newOwner: victim.address, name, content: v.content, signature: v.sig }) });
        expect(rejectCode(stolen2, regAddr)).toBe(413);

        // victim's own reveal still works
        const ok = await victim.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: v.h, salt, emojiCount: 2, numYears: 1, newOwner: victim.address, name, content: v.content, signature: v.sig }) });
        expect(exitTo(ok, regAddr)).toBe(0);
    });

    it('CR4. commitment expires after max age', async () => {
        const name = '🍀🍀'; const salt = 42n;
        const { h, content, sig, cmt } = makeReveal(name, 2, victim, salt);
        await victim.send({ to: regAddr, value: toNano('0.1'), body: commitBody(cmt) });
        // jump past max age (24h + 1)
        bc.now = NOW + 86401;
        const r = await victim.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: victim.address, name, content, signature: sig }) });
        expect(rejectCode(r, regAddr)).toBe(415); // ERR_COMMIT_EXPIRED
    });

    it('CR5. commitment is single-use (second reveal fails)', async () => {
        const name = '⚡⚡'; const salt = 77n;
        const { h, content, sig, cmt } = makeReveal(name, 2, victim, salt);
        await victim.send({ to: regAddr, value: toNano('0.1'), body: commitBody(cmt) });
        bc.now = NOW + 61;
        const r1 = await victim.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: victim.address, name, content, signature: sig }) });
        expect(exitTo(r1, regAddr)).toBe(0);
        // second reveal: commitment consumed AND name now taken
        const r2 = await victim.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: victim.address, name, content, signature: sig }) });
        expect(rejectCode(r2, regAddr)).toBe(413); // no commitment (consumed)
    });

    it('CR6. admin can set commit timing within bounds; out-of-bounds rejected', async () => {
        // set min 300s / max 2 days (within bounds)
        const ok = await admin.send({ to: regAddr, value: toNano('0.1'), body: setCommitTimingBody(300, 172800) });
        expect(exitTo(ok, regAddr)).toBe(0);
        const t = await bc.runGetMethod(regAddr, 'commitTiming', []);
        expect(Number(t.stackReader.readBigNumber())).toBe(300);

        // min below floor (30 < 60) -> ERR_BAD_COMMIT_TIMING (416)
        const bad = await admin.send({ to: regAddr, value: toNano('0.1'), body: setCommitTimingBody(30, 172800) });
        expect(exitTo(bad, regAddr)).toBe(416);
        // max above ceiling (10 days) -> rejected
        const bad2 = await admin.send({ to: regAddr, value: toNano('0.1'), body: setCommitTimingBody(300, 864000) });
        expect(exitTo(bad2, regAddr)).toBe(416);
    });

    it('CR7. non-admin cannot set commit timing', async () => {
        const r = await victim.send({ to: regAddr, value: toNano('0.1'), body: setCommitTimingBody(300, 172800) });
        expect(exitTo(r, regAddr)).toBe(401);
    });
});
