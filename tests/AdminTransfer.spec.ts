// Registrar v3 — two-step admin transfer (ownership handover / project sale).
// Security-critical: proves the sale handshake, wrong-address safety, stolen-key
// cancel window, timelock enforcement, and full post-transfer control passing.

import { describe, it, expect, beforeEach } from 'vitest';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, Cell, toNano, contractAddress } from '@ton/core';
import { runTolkCompiler } from '@ton/tolk-js';
import { KeyPair, keyPairFromSeed } from '@ton/crypto';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    DEFAULT_ADMIN_TIMELOCK, registrarV2StorageCell, RegistrarV2Config,
    initiateAdminTransferBody, acceptAdminTransferBody, cancelAdminTransferBody,
    setAdminTimelockBody, setFeeDestinationBody } from '../wrappers/EmojiRegistrarV4';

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

describe('Registrar v3 — two-step admin transfer', () => {
    let regCode: Cell;
    let bc: Blockchain;
    let seller: SandboxContract<TreasuryContract>;   // original admin
    let buyer: SandboxContract<TreasuryContract>;     // new owner
    let attacker: SandboxContract<TreasuryContract>;
    let signer: KeyPair;
    let regAddr: Address;
    const NOW = 1_800_000_000;

    async function deploy(timelock = DEFAULT_ADMIN_TIMELOCK) {
        const cfg: RegistrarV2Config = {
            admin: seller.address,
            config: { feeDestination: seller.address, signerPublicKey: signer.publicKey, nftCollection: null,
                prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE },
            resolvers: [], adminTimelock: timelock };
        const init = { code: regCode, data: registrarV2StorageCell(cfg) };
        regAddr = contractAddress(0, init);
        await seller.send({ to: regAddr, value: toNano('1'), init, bounce: false });
    }
    const admin = async () => (await bc.runGetMethod(regAddr, 'adminAddress', [])).stackReader.readAddress();
    const pending = async () => (await bc.runGetMethod(regAddr, 'pendingAdmin', [])).stackReader.readAddressOpt();

    beforeEach(async () => {
        regCode = regCode ?? await compile('emoji_registrar_v4.tolk');
        bc = await Blockchain.create();
        bc.now = NOW;
        seller = await bc.treasury('seller-admin');
        buyer = await bc.treasury('buyer-admin');
        attacker = await bc.treasury('attacker');
        signer = keyPairFromSeed(randomBytes(32));
    });

    it('A1. SALE: initiate -> wait timelock -> buyer accepts -> buyer is admin', async () => {
        await deploy();
        expect((await admin()).equals(seller.address)).toBe(true);

        // seller nominates buyer
        const init = await seller.send({ to: regAddr, value: toNano('0.1'), body: initiateAdminTransferBody(buyer.address) });
        expect(exitTo(init, regAddr)).toBe(0);
        expect((await pending())!.equals(buyer.address)).toBe(true);
        // admin unchanged until accept
        expect((await admin()).equals(seller.address)).toBe(true);

        // accept before timelock -> ERR_TIMELOCK_ACTIVE (420)
        const early = await buyer.send({ to: regAddr, value: toNano('0.1'), body: acceptAdminTransferBody() });
        expect(exitTo(early, regAddr)).toBe(420);

        // advance past 48h, buyer accepts
        bc.now = NOW + DEFAULT_ADMIN_TIMELOCK + 1;
        const acc = await buyer.send({ to: regAddr, value: toNano('0.1'), body: acceptAdminTransferBody() });
        expect(exitTo(acc, regAddr)).toBe(0);
        expect((await admin()).equals(buyer.address)).toBe(true);
        expect(await pending()).toBe(null);
    });

    it('A2. WRONG-ADDRESS SAFETY: only the nominated address can accept', async () => {
        await deploy();
        await seller.send({ to: regAddr, value: toNano('0.1'), body: initiateAdminTransferBody(buyer.address) });
        bc.now = NOW + DEFAULT_ADMIN_TIMELOCK + 1;
        // attacker tries to accept -> ERR_NOT_PENDING_ADMIN (419)
        const steal = await attacker.send({ to: regAddr, value: toNano('0.1'), body: acceptAdminTransferBody() });
        expect(exitTo(steal, regAddr)).toBe(419);
        expect((await admin()).equals(seller.address)).toBe(true); // unchanged
    });

    it('A3. STOLEN-KEY CANCEL WINDOW: admin can cancel a pending transfer before accept', async () => {
        await deploy();
        // imagine a stolen key initiated a transfer to the attacker
        await seller.send({ to: regAddr, value: toNano('0.1'), body: initiateAdminTransferBody(attacker.address) });
        expect((await pending())!.equals(attacker.address)).toBe(true);
        // real admin notices during the timelock and cancels
        const cancel = await seller.send({ to: regAddr, value: toNano('0.1'), body: cancelAdminTransferBody() });
        expect(exitTo(cancel, regAddr)).toBe(0);
        expect(await pending()).toBe(null);
        // attacker's later accept now fails (no pending)
        bc.now = NOW + DEFAULT_ADMIN_TIMELOCK + 1;
        const acc = await attacker.send({ to: regAddr, value: toNano('0.1'), body: acceptAdminTransferBody() });
        expect(exitTo(acc, regAddr)).toBe(418); // ERR_NO_PENDING_ADMIN
    });

    it('A4. accept with NO pending transfer is rejected', async () => {
        await deploy();
        const acc = await buyer.send({ to: regAddr, value: toNano('0.1'), body: acceptAdminTransferBody() });
        expect(exitTo(acc, regAddr)).toBe(418);
    });

    it('A5. only current admin can initiate or cancel', async () => {
        await deploy();
        expect(exitTo(await attacker.send({ to: regAddr, value: toNano('0.1'), body: initiateAdminTransferBody(attacker.address) }), regAddr)).toBe(401);
        await seller.send({ to: regAddr, value: toNano('0.1'), body: initiateAdminTransferBody(buyer.address) });
        expect(exitTo(await attacker.send({ to: regAddr, value: toNano('0.1'), body: cancelAdminTransferBody() }), regAddr)).toBe(401);
    });

    it('A6. POST-SALE CONTROL: after handover, buyer controls admin ops and seller does NOT', async () => {
        await deploy(0); // expedited timelock for a live sale
        await seller.send({ to: regAddr, value: toNano('0.1'), body: initiateAdminTransferBody(buyer.address) });
        await buyer.send({ to: regAddr, value: toNano('0.1'), body: acceptAdminTransferBody() });
        expect((await admin()).equals(buyer.address)).toBe(true);

        // buyer can now set fee destination (an admin op)
        const buyerOp = await buyer.send({ to: regAddr, value: toNano('0.1'), body: setFeeDestinationBody(buyer.address) });
        expect(exitTo(buyerOp, regAddr)).toBe(0);
        const fd = await bc.runGetMethod(regAddr, 'feeDestination', []);
        expect(fd.stackReader.readAddress().equals(buyer.address)).toBe(true);

        // seller (former admin) can no longer perform admin ops
        const sellerOp = await seller.send({ to: regAddr, value: toNano('0.1'), body: setFeeDestinationBody(seller.address) });
        expect(exitTo(sellerOp, regAddr)).toBe(401);
    });

    it('A7. admin timelock adjustable within bounds; out-of-bounds rejected', async () => {
        await deploy();
        // set to 7 days (within [0, 30d])
        const ok = await seller.send({ to: regAddr, value: toNano('0.1'), body: setAdminTimelockBody(604800) });
        expect(exitTo(ok, regAddr)).toBe(0);
        expect(Number((await bc.runGetMethod(regAddr, 'adminTimelock', [])).stackReader.readBigNumber())).toBe(604800);
        // above 30 days -> ERR_BAD_ADMIN_TIMELOCK (421)
        const bad = await seller.send({ to: regAddr, value: toNano('0.1'), body: setAdminTimelockBody(2592001) });
        expect(exitTo(bad, regAddr)).toBe(421);
    });

    it('A8. expedited (timelock=0) sale: initiate then immediately accept', async () => {
        await deploy(0);
        await seller.send({ to: regAddr, value: toNano('0.1'), body: initiateAdminTransferBody(buyer.address) });
        const acc = await buyer.send({ to: regAddr, value: toNano('0.1'), body: acceptAdminTransferBody() });
        expect(exitTo(acc, regAddr)).toBe(0);
        expect((await admin()).equals(buyer.address)).toBe(true);
    });
});
