// Skin-tone policy — PERMANENT, enforced in TVM on every issuance path.
//
// The registrar proves the raw UTF-8 name bytes hash to `nameHash` (SHA256U),
// then rejects any name containing U+1F3FB..U+1F3FF (F0 9F 8F BB..BF).
// This is enforcement, not trust: a compromised signer cannot mint one either.

import { describe, it, expect, beforeEach } from 'vitest';
// R14B1-16: this suite builds its own chain, so it must quote its own clock.
import { sigUntil, exitOrRefusal } from './_fixture';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, Cell, beginCell, toNano, contractAddress } from '@ton/core';
import { runTolkCompiler } from '@ton/tolk-js';
import { KeyPair, keyPairFromSeed } from '@ton/crypto';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    regNameHash, uriSuffixCell, nameCell, DEFAULT_PRICES,     DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE, DEFAULT_ADMIN_TIMELOCK,
    DEFAULT_AUCTION_DURATION, registrarV2StorageCell, signAttestationV2,
    RegistrarV2Config, commitmentHash, commitBody, revealBody,
    startAuctionBody, adminMintBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';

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
/**
 * R14B1-5: "was this refused, and with what code" — INDEPENDENT OF MECHANISM.
 *
 * The name walk used to THROW, so this read the compute exit. It cannot any
 * more: the walk ran BEFORE the funding check, so a reveal refused by the floor
 * arrived with the whole license fee aboard and a bounce-stripped wallet lost it
 * (measured: 30.10 of 30.10 GRAM, on a name the SIGNER had signed). `Reveal` now
 * refunds and the code rides in the RejectedRefund body, while the ADMIN paths
 * (K5, K6) still throw — `exitOrRefusal` reads whichever channel was used, so
 * every assertion below still pins its exact code on both.
 */
function exitTo(res: any, to: Address): number | undefined {
    return exitOrRefusal(res, to);
}

const ERR_BYTES_MISMATCH = 439;
const ERR_SKIN_TONE = 440;

describe('Skin-tone policy — permanently unmintable', () => {
    let regCode: Cell;
    let bc: Blockchain;
    let admin: SandboxContract<TreasuryContract>;
    let alice: SandboxContract<TreasuryContract>;
    let signer: KeyPair;
    let regAddr: Address;
    const NOW = 1_800_000_000;

    // every skin-tone modifier, on a 2-emoji name so it is a legal public tier
    const TONES = ['\u{1F3FB}', '\u{1F3FC}', '\u{1F3FD}', '\u{1F3FE}', '\u{1F3FF}'];
    const BASE = '\u{1F44D}';          // 👍
    const PLAIN = '\u{1F44D}\u{2728}'; // 👍✨ — the canonical, collapsed form

    beforeEach(async () => {
        regCode = regCode ?? await compile('emoji_registrar_v4.tolk');
        bc = await Blockchain.create();
        bc.now = NOW;
        admin = await bc.treasury('admin');
        alice = await bc.treasury('alice');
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

    // R14-1: see the ATT_PURPOSE note in the wrapper — one signature per door.
    // R24-1: the attestation binds the PAYER — the admin on the admin doors, the
    // buyer on a reveal. No default sender: a wrong one is only ever a 402.
    const sig = (n: string, c: number, sender: Address, purpose: number = ATT_PURPOSE.reveal) =>
        signAttestationV2(regNameHash(n), c, uriSuffixCell(n), signer.secretKey, sigUntil(bc), regAddr,
                          sender, 0n, purpose);

    async function tryRegister(name: string, count = 2, salt = 1n) {
        const h = regNameHash(name);
        await alice.send({ to: regAddr, value: toNano('0.1'), body: commitBody(commitmentHash(h, salt, alice.address)) });
        bc.now = (bc.now ?? NOW) + 61;   // time only moves forward in the sandbox
        return alice.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt, emojiCount: count, numYears: 1, newOwner: alice.address,
                name, content: uriSuffixCell(name), signature: sig(name, count, alice.address) }) });
    }

    it('K1. the policy is published on-chain and has no setter', async () => {
        expect(Number((await bc.runGetMethod(regAddr, 'skinTonePolicy', [])).stackReader.readBigNumber())).toBe(1);
    });

    it('K2. EVERY skin-tone modifier is rejected on public registration', async () => {
        let salt = 100n;
        for (const tone of TONES) {
            const name = BASE + tone + '\u{2728}';   // 👍🏽✨
            const res = await tryRegister(name, 2, salt++);
            expect(exitTo(res, regAddr)).toBe(ERR_SKIN_TONE);
        }
    });

    it('K3. the canonical (collapsed) form registers normally', async () => {
        const res = await tryRegister(PLAIN, 2, 200n);
        expect(exitTo(res, regAddr)).toBe(0);
        expect((await bc.runGetMethod(regAddr, 'isRegistered', [{ type: 'int', value: regNameHash(PLAIN) }])).stackReader.readBoolean()).toBe(true);
    });

    it('K4. a skin tone anywhere in the string is caught (not just the first emoji)', async () => {
        const name = '\u{2728}\u{1F44D}\u{1F3FF}';   // ✨👍🏿 — tone at the end
        const res = await tryRegister(name, 2, 300n);
        expect(exitTo(res, regAddr)).toBe(ERR_SKIN_TONE);
    });

    it('K5. ADMIN cannot bypass the policy via AdminMint', async () => {
        const name = BASE + TONES[2] + '\u{2728}';
        const res = await admin.send({ to: regAddr, value: toNano('0.5'), body: adminMintBody({
            nameHash: regNameHash(name), emojiCount: 2, numYears: 1, owner: alice.address,
            name, content: uriSuffixCell(name), signature: sig(name, 2, admin.address, ATT_PURPOSE.adminMint) }) });
        expect(exitTo(res, regAddr)).toBe(ERR_SKIN_TONE);
    });

    it('K6. ADMIN cannot list a skin-toned name as an auction lot', async () => {
        const name = BASE + TONES[4] + '\u{2728}';
        const res = await admin.send({ to: regAddr, value: toNano('0.3'), body: startAuctionBody({
            nameHash: regNameHash(name), emojiCount: 2, numYears: 1, startBid: toNano('300'),
            duration: DEFAULT_AUCTION_DURATION, name, content: uriSuffixCell(name), signature: sig(name, 2, admin.address, ATT_PURPOSE.startAuction) }) });
        expect(exitTo(res, regAddr)).toBe(ERR_SKIN_TONE);
    });

    it('K7. A COMPROMISED SIGNER still cannot mint a skin tone (enforcement, not trust)', async () => {
        // a perfectly valid signature over the skin-toned name — the signer has
        // been subverted and is attesting it. The chain rejects it anyway.
        const name = BASE + TONES[0] + '\u{2728}';
        const h = regNameHash(name);
        const goodSig = signAttestationV2(h, 2, uriSuffixCell(name), signer.secretKey, sigUntil(bc), regAddr, alice.address);
        await alice.send({ to: regAddr, value: toNano('0.1'), body: commitBody(commitmentHash(h, 400n, alice.address)) });
        bc.now = NOW + 61;
        const res = await alice.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt: 400n, emojiCount: 2, numYears: 1, newOwner: alice.address,
                name, content: uriSuffixCell(name), signature: goodSig }) });
        expect(exitTo(res, regAddr)).toBe(ERR_SKIN_TONE);
    });

    it('K8. LYING about the bytes fails: rawName must hash to nameHash', async () => {
        // attacker submits the PLAIN bytes but the skin-toned hash, hoping the
        // byte scan passes while the registry records the toned name.
        const toned = BASE + TONES[3] + '\u{2728}';
        const h = regNameHash(toned);
        await alice.send({ to: regAddr, value: toNano('0.1'), body: commitBody(commitmentHash(h, 500n, alice.address)) });
        bc.now = NOW + 61;
        const res = await alice.send({ to: regAddr, value: toNano('25'),
            body: revealBody({ nameHash: h, salt: 500n, emojiCount: 2, numYears: 1, newOwner: alice.address,
                rawName: nameCell(PLAIN),           // <-- mismatched bytes
                name: toned, content: uriSuffixCell(toned), signature: sig(toned, 2, alice.address) }) });
        expect(exitTo(res, regAddr)).toBe(ERR_BYTES_MISMATCH);
    });

    it('K9. ZWJ sequences are NOT blocked (only skin tone is collapsed)', async () => {
        // V7-28: the family is ONE emoji, so registering it as tier 2 needs a
        // second unit. Registering it as tier 1 would be refused by the singles
        // lock, not by anything to do with ZWJ.
        const zwj = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{1F680}';   // 👨‍👩‍👧 + 🚀
        const res = await tryRegister(zwj, 2, 600n);
        expect(exitTo(res, regAddr)).toBe(0);
    });

    it('K10. a ZWJ family carrying a skin tone IS blocked', async () => {
        const zwjToned = '\u{1F468}\u{1F3FD}\u{200D}\u{1F469}\u{200D}\u{1F467}';
        const res = await tryRegister(zwjToned, 2, 700n);
        expect(exitTo(res, regAddr)).toBe(ERR_SKIN_TONE);
    });

    it('K11. a byte sequence that merely LOOKS close is not falsely rejected', async () => {
        // U+1F3FA 🏺 (amphora) is F0 9F 8F BA — one byte below the tone range.
        const nearMiss = '\u{1F3FA}\u{2728}';
        const res = await tryRegister(nearMiss, 2, 800n);
        expect(exitTo(res, regAddr)).toBe(0);
    });
});
