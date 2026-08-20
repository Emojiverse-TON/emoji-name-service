// Final security-audit fixes — tests for S-1 (signature expiry / replay defense)
// and S-2 (permissionless commitment sweep).

import { describe, it, expect, beforeEach } from 'vitest';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, Cell, toNano, contractAddress } from '@ton/core';
import { runTolkCompiler } from '@ton/tolk-js';
import { KeyPair, keyPairFromSeed } from '@ton/crypto';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    regNameHash, uriSuffixCell, DEFAULT_PRICES,     DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE, DEFAULT_ADMIN_TIMELOCK,
    registrarV2StorageCell, signAttestationV2, RegistrarV2Config,
    commitmentHash, commitBody, revealBody, sweepCommitmentBody } from '../wrappers/EmojiRegistrarV4';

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


/** R8-12: the realistic paid-path failures REFUND and return exit 0 rather than
 *  throw — a throw keeps the money when the sender stripped the bounce flag, and
 *  OpenMask was verified doing exactly that on a live local net. The reason moved
 *  into the refund message. */
function rejectCode(r: any): number {
    for (const t of r?.transactions ?? []) {
        for (const m of (t.outMessages?.values?.() ?? [])) {
            const sl = (m as any).body?.beginParse?.();
            if (!sl || sl.remainingBits < 96) continue;
            if (sl.loadUint(32) !== 0x7e3a11c5) continue;
            sl.loadUint(64);
            return sl.loadUint(32);
        }
    }
    return 0;
}

describe('Final audit fixes — signature expiry + commitment sweep', () => {
    let regCode: Cell;
    let bc: Blockchain;
    let admin: SandboxContract<TreasuryContract>;
    let buyer: SandboxContract<TreasuryContract>;
    let signer: KeyPair;
    let regAddr: Address;
    const NOW = 1_800_000_000;

    beforeEach(async () => {
        regCode = regCode ?? await compile('emoji_registrar_v4.tolk');
        bc = await Blockchain.create();
        bc.now = NOW;
        admin = await bc.treasury('admin');
        buyer = await bc.treasury('buyer');
        signer = keyPairFromSeed(randomBytes(32));
        const cfg: RegistrarV2Config = {
            admin: admin.address,
            config: { feeDestination: admin.address, signerPublicKey: signer.publicKey, nftCollection: null,
                prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
                referralBps: 0 },
            resolvers: [], adminTimelock: DEFAULT_ADMIN_TIMELOCK };
        const init = { code: regCode, data: registrarV2StorageCell(cfg) };
        regAddr = contractAddress(0, init);
        await admin.send({ to: regAddr, value: toNano('1'), init, bounce: false });
    });

    async function commit(name: string, salt: bigint) {
        const h = regNameHash(name);
        await buyer.send({ to: regAddr, value: toNano('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
        return h;
    }

    // --- S-1: signature expiry / replay defense ---
    it('S1a. a FRESH attestation (valid window) is accepted', async () => {
        const name = '🛡️✨'; const salt = 1n;
        const h = await commit(name, salt);
        bc.now = NOW + 61;
        const validUntil = NOW + 3600;   // 1h window
        const content = uriSuffixCell(name);
        const sig = signAttestationV2(h, 2, content, signer.secretKey, validUntil, regAddr, buyer.address);
        const res = await buyer.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, sigValidUntil: validUntil, newOwner: buyer.address, name, content, signature: sig }) });
        expect(exitTo(res, regAddr)).toBe(0);
    });

    it('S1b. an EXPIRED attestation is rejected (replay defense)', async () => {
        const name = '⏰🔒'; const salt = 2n;
        const h = await commit(name, salt);
        const validUntil = NOW + 100;    // expires soon
        const content = uriSuffixCell(name);
        const sig = signAttestationV2(h, 2, content, signer.secretKey, validUntil, regAddr, buyer.address);
        // advance PAST both the commit min-delay AND the signature validity
        bc.now = NOW + 200;
        const res = await buyer.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, sigValidUntil: validUntil, newOwner: buyer.address, name, content, signature: sig }) });
        expect(rejectCode(res) || exitTo(res, regAddr)).toBe(425); // ERR_SIG_EXPIRED
    });

    it('S1c. tampering with sigValidUntil to extend validity breaks the signature', async () => {
        const name = '🎭🗝️'; const salt = 3n;
        const h = await commit(name, salt);
        const signedUntil = NOW + 100;
        const content = uriSuffixCell(name);
        const sig = signAttestationV2(h, 2, content, signer.secretKey, signedUntil, regAddr, buyer.address);
        bc.now = NOW + 61;
        // attacker submits a LATER sigValidUntil than what was signed -> hash mismatch.
        // R14B1-16: the tampered value has to stay INSIDE MAX_SIG_WINDOW (3600s),
        // otherwise the window ceiling refuses it with 425 first and this test stops
        // proving what it is about. `NOW + 999999` used to be the tamper; the
        // ceiling now refuses that on its own, which is the point of R14B1-16 —
        // so tamper by a legal amount instead and the 402 still fires.
        const res = await buyer.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, sigValidUntil: NOW + 3000, newOwner: buyer.address, name, content, signature: sig }) });
        // R13-2: this guard REFUNDS now instead of throwing (it was the last
        // throwing guard on the most expensive paid path), so 402 arrives in the
        // RejectedRefund body rather than the compute exit code. Same code, same
        // property — the tampered field is still rejected.
        expect(rejectCode(res) || exitTo(res, regAddr)).toBe(402); // ERR_BAD_SIGNATURE (tampered field)
    });

    // --- S-2: commitment sweep ---
    it('S2a. an EXPIRED commitment can be swept by anyone (rent reclaim)', async () => {
        const name = '🧹🗑️'; const salt = 4n;
        const h = await commit(name, salt);
        const cmt = commitmentHash(h, salt, buyer.address);
        expect(Number((await bc.runGetMethod(regAddr, 'commitmentAt', [{ type: 'int', value: cmt }])).stackReader.readBigNumber())).toBeGreaterThan(0);
        // jump past maxAge (24h)
        bc.now = NOW + DEFAULT_COMMIT_MAX_AGE + 1;
        const stranger = await bc.treasury('stranger');
        const res = await stranger.send({ to: regAddr, value: toNano('0.1'), body: sweepCommitmentBody(cmt) });
        expect(exitTo(res, regAddr)).toBe(0);
        // gone
        expect(Number((await bc.runGetMethod(regAddr, 'commitmentAt', [{ type: 'int', value: cmt }])).stackReader.readBigNumber())).toBe(0);
    });

    it('S2b. a still-valid commitment CANNOT be swept', async () => {
        const name = '🔐⏳'; const salt = 5n;
        const h = await commit(name, salt);
        const cmt = commitmentHash(h, salt, buyer.address);
        bc.now = NOW + 100; // well within maxAge
        const stranger = await bc.treasury('stranger2');
        const res = await stranger.send({ to: regAddr, value: toNano('0.1'), body: sweepCommitmentBody(cmt) });
        // R14B1-2: refunded, not thrown — R14-2 made sweeping a paid race, and a
        // sweeper who arrives one block early forfeited their whole 0.02 stake.
        expect(rejectCode(res) || exitTo(res, regAddr)).toBe(426); // ERR_COMMIT_NOT_EXPIRED
        // still present
        expect(Number((await bc.runGetMethod(regAddr, 'commitmentAt', [{ type: 'int', value: cmt }])).stackReader.readBigNumber())).toBeGreaterThan(0);
    });

    // --- re-confirm emoji-count spoof still fails under the new signed hash ---
    it('S3. spoofed emoji-count is rejected (tier cannot be cheated)', async () => {
        const name = '💠💠💠'; const salt = 6n;   // real 3-emoji
        const h = await commit(name, salt);
        const validUntil = NOW + 3600;
        const content = uriSuffixCell(name);
        // signer attests the TRUE count (3)
        const sig = signAttestationV2(h, 3, content, signer.secretKey, validUntil, regAddr, buyer.address);
        bc.now = NOW + 61;
        // attacker claims count=2 (cheaper tier) with the count-3 signature
        const res = await buyer.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, sigValidUntil: validUntil, newOwner: buyer.address, name, content, signature: sig }) });
        // R13-2: refund, not throw — see S1c. The tier spoof is still refused
        // with exactly 402; only the channel carrying the code changed.
        expect(rejectCode(res) || exitTo(res, regAddr)).toBe(402); // ERR_BAD_SIGNATURE
    });
});
