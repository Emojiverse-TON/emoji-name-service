// R17-F. ATTACKER-DRIVEN STORAGE GROWTH, AND WHAT A FULL ACCOUNT DOES TO A PAYING USER.
//
// R14-2 established that filling `Aux.commitments` to TON's 65,536-cell account
// ceiling closes every state write, and that the abort is in the ACTION phase so
// the exit code still reads 0. It priced the fill at ~1,704 GRAM after the fix.
// This re-measures the price on THIS build and then asks the question R14-2 did
// not: what happens to a BUYER who reveals into a full registrar?
import { describe, it, expect } from 'vitest';
import { Address, Cell, Dictionary, beginCell, contractAddress } from '@ton/core';
import { Blockchain, internal } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import { LEGACY_GAS, legacyFees, phasesAt, gasAt, accountState, treeStats, g, pad, padr, rentPerYear, SCHEDULES } from './_g17';
import {
    deployStack, GRAM, REG_CODE, ITEM_CODE, regNameHash, uriSuffixCell, attest,
    exitOrRefusal, registerOps, rejectionReason, ATT_PURPOSE,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, sweepCommitmentBody,
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
} from '../../../wrappers/EmojiRegistrarV4';
import { itemAddress, itemSetRecordBody, transferBody , announceMinterBody } from '../../../wrappers/EmojiNft';
import { bigRegistrarStorage, emptyNames, emptyAuctions, keyAt, addrOf, implant } from '../../../tests/_scale';

const COMMIT_MIN_VALUE = 50_000_000n;
const FREEZE_DUE = 100_000_000n;
const DAY = 86400;
const rps = (cells: number, bits: number, row: { bit: bigint; cell: bigint }) =>
    (cells * Number(row.cell) + bits * Number(row.bit)) / 65536;

function baseCfg(admin: Address, pk: Buffer) {
    return registrarV2StorageCell({
        admin, config: {
            feeDestination: admin, signerPublicKey: pk, nftCollection: null,
            prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
            commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [],
        }, resolvers: [],
    }).refs[0];
}

describe('R17-F attacker-driven growth', () => {

    it('F1. the cost of one commitment, and the price of filling the account', async () => {
        const s = await deployStack({ fund: '500' });
        legacyFees(s.bc);
        const spam = await s.bc.treasury('spam', { balance: GRAM('100000') });
        const before = await accountState(s.bc, s.registrar);
        const r = await spam.send({ to: s.registrar, value: COMMIT_MIN_VALUE, body: commitBody(0xc0ffeen) });
        const after = await accountState(s.bc, s.registrar);
        const gas = gasAt(r, s.registrar);
        const dCells = after.cells - before.cells, dBits = after.bits - before.bits;
        console.log(`\nONE Commit: exit ${exitOrRefusal(r, s.registrar)}  +${dCells} cells / +${dBits} bits  gas ${gas} (${g(LEGACY_GAS(BigInt(gas)))} GRAM)`);
        console.log(`  attacker outlay per commitment: ${g(COMMIT_MIN_VALUE)} + ${g(LEGACY_GAS(BigInt(gas)))} gas = ${g(COMMIT_MIN_VALUE + LEGACY_GAS(BigInt(gas)))}`);

        // measure the SECOND and the 100th to get the marginal cost at depth
        for (let i = 0; i < 100; i++) await spam.send({ to: s.registrar, value: COMMIT_MIN_VALUE, body: commitBody(0xc0ffeen + BigInt(i + 1)) });
        const at100 = await accountState(s.bc, s.registrar);
        const r2 = await spam.send({ to: s.registrar, value: COMMIT_MIN_VALUE, body: commitBody(0xdeadfeedn) });
        const at101 = await accountState(s.bc, s.registrar);
        console.log(`  marginal at n=101: +${at101.cells - at100.cells} cells / +${at101.bits - at100.bits} bits  gas ${gasAt(r2, s.registrar)}`);

        // measured account ceiling from E1/E2 = 65,536 cells; base is 281
        // the MARGINAL cost is what fills the account; the first commitment only
        // adds 1 cell because it creates the dict root.
        const marginalCells = at101.cells - at100.cells;
        const CEIL = 65536, BASE = before.cells;
        const slots = Math.floor((CEIL - BASE) / Math.max(1, marginalCells));
        const perCommit = COMMIT_MIN_VALUE + LEGACY_GAS(BigInt(gasAt(r2, s.registrar)));
        console.log(`  marginal cells/commitment = ${marginalCells}`);
        console.log(`  base account cells ${BASE}; ceiling ${CEIL} -> ${slots} commitment slots`);
        console.log(`  ONE-OFF FILL COST = ${slots} x ${g(perCommit)} = ${g(BigInt(slots) * perCommit)} GRAM`);
        console.log(`  (R14-2 published ~1,704 GRAM after raising COMMIT_MIN_VALUE 0.02 -> 0.05)`);
    });

    it('F2. a REVEAL into a full registrar — who loses the money, and is it loud?', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        legacyFees(bc);
        const admin = await bc.treasury('admin', { balance: GRAM('10000000') });
        const kp = keyPairFromSeed(Buffer.alloc(32, 7));
        const cfgRef = baseCfg(admin.address, kp.publicKey);

        console.log('\nREVEAL INTO A FULL REGISTRAR (commitments dict pre-filled to the ceiling)');
        console.log('  ' + pad('fill', 8) + pad('exit', 6) + pad('actionOK', 10) + pad('actionCode', 12)
                  + pad('buyer Δ', 16) + pad('registrar Δ', 16) + pad('name issued', 13) + '  refund reason');
        for (const n of [1000, 32000, 32700]) {
            const commitments = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Uint(32));
            for (let i = 0; i < n; i++) commitments.set(keyAt(700000 + i), 1800000000);
            const data = bigRegistrarStorage({ admin: admin.address, config: cfgRef, names: emptyNames(), auctions: emptyAuctions(), commitments, totalNames: 0 });
            const addr = contractAddress(0, { code: REG_CODE(), data });
            await implant(bc, addr, REG_CODE(), data, GRAM('100'));
            const buyer = await bc.treasury('buy' + n, { balance: GRAM('100000') });
            const nm = '\u{1F680}\u{1F319}';
            const h = regNameHash(nm), content = uriSuffixCell(nm), salt = 0x9911n;
            // The COMMIT itself lands (it is one more dict write) or does not; either
            // way the reveal needs the commitment present, so implant it directly.
            commitments.set(commitmentHash(h, salt, buyer.address), bc.now! - 200);
            const data2 = bigRegistrarStorage({ admin: admin.address, config: cfgRef, names: emptyNames(), auctions: emptyAuctions(), commitments, totalNames: 0 });
            const addr2 = contractAddress(0, { code: REG_CODE(), data: data2 });
            await implant(bc, addr2, REG_CODE(), data2, GRAM('100'));
            const ops = (await bc.runGetMethod(addr2, 'registerOpsBudget', [{ type: 'int', value: BigInt(Buffer.byteLength(nm, 'utf8')) } as any])).stackReader.readBigNumber();
            const price = (await bc.runGetMethod(addr2, 'priceRegister', [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
            const bBefore = (await bc.getContract(buyer.address)).balance;
            const rBefore = (await bc.getContract(addr2)).balance;
            const res = await buyer.send({ to: addr2, value: price + ops,
                body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address, name: nm, content,
                    sigValidUntil: bc.now! + 1800,
                    signature: attest(h, 2, content, kp.secretKey, bc.now! + 1800, addr2, buyer.address) }) });
            const ph = phasesAt(res, addr2);
            const bAfter = (await bc.getContract(buyer.address)).balance;
            const rAfter = (await bc.getContract(addr2)).balance;
            let issued: any;
            try { issued = (await bc.runGetMethod(addr2, 'isRegistered', [{ type: 'int', value: h } as any])).stackReader.readBoolean(); }
            catch { issued = 'getter threw'; }
            console.log(`  ${pad(n, 8)}${pad(ph?.exit, 6)}${pad(String(ph?.actionSuccess), 10)}${pad(String(ph?.actionCode), 12)}`
                + `${pad(g(bAfter - bBefore), 16)}${pad(g(rAfter - rBefore), 16)}${pad(String(issued), 13)}  ${rejectionReason(res, buyer.address) ?? 'none'}`);
            bc.now! += 10;
        }
        console.log('  NOTE: the treasury wallet sends BOUNCEABLE by default. Real wallets often strip it.');
    });

    it('F3. non-bounceable reveal into a full registrar (what a real wallet sends)', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        legacyFees(bc);
        const admin = await bc.treasury('admin', { balance: GRAM('10000000') });
        const kp = keyPairFromSeed(Buffer.alloc(32, 7));
        const cfgRef = baseCfg(admin.address, kp.publicKey);
        const nm = '\u{1F680}\u{1F319}';
        const h = regNameHash(nm), content = uriSuffixCell(nm), salt = 0x9912n;
        const buyer = await bc.treasury('nbbuy', { balance: GRAM('100000') });
        const commitments = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Uint(32));
        for (let i = 0; i < 32700; i++) commitments.set(keyAt(800000 + i), 1800000000);
        commitments.set(commitmentHash(h, salt, buyer.address), bc.now! - 200);
        const data = bigRegistrarStorage({ admin: admin.address, config: cfgRef, names: emptyNames(), auctions: emptyAuctions(), commitments, totalNames: 0 });
        const addr = contractAddress(0, { code: REG_CODE(), data });
        await implant(bc, addr, REG_CODE(), data, GRAM('100'));
        const ops = (await bc.runGetMethod(addr, 'registerOpsBudget', [{ type: 'int', value: 8n } as any])).stackReader.readBigNumber();
        const price = (await bc.runGetMethod(addr, 'priceRegister', [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
        const rBefore = (await bc.getContract(addr)).balance;
        const res = await bc.sendMessage(internal({
            from: buyer.address, to: addr, value: price + ops, bounce: false,
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address, name: nm, content,
                sigValidUntil: bc.now! + 1800,
                signature: attest(h, 2, content, kp.secretKey, bc.now! + 1800, addr, buyer.address) }),
        }));
        const ph = phasesAt(res, addr);
        const rAfter = (await bc.getContract(addr)).balance;
        console.log(`\nNON-BOUNCEABLE reveal, 32,700 commitments (full account):`);
        console.log(`   sent ${g(price + ops)}  exit ${ph?.exit}  actionOK ${ph?.actionSuccess} code ${ph?.actionCode}`);
        console.log(`   registrar balance Δ ${g(rAfter - rBefore)}   (the buyer's money, kept)`);
        console.log(`   out messages from the registrar: ${res.transactions.filter((t: any) => t.address?.toString(16).padStart(64, '0') === addr.hash.toString('hex')).map((t: any) => t.outMessagesCount).join(',')}`);
        let issued: any; try { issued = (await bc.runGetMethod(addr, 'isRegistered', [{ type: 'int', value: h } as any])).stackReader.readBoolean(); } catch { issued = 'threw'; }
        console.log(`   name issued: ${issued}`);
    });

    it('F4. item growth: 8 DISTINCT max records (no cell dedup), then the freeze horizon', async () => {
        const s = await deployStack({ fund: '2000' });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const buyer = await s.bc.treasury('fb', { balance: GRAM('10000') });
        const nm = '\u{1F41D}\u{1F98B}';
        const h = regNameHash(nm), content = uriSuffixCell(nm), salt = 31n;
        await buyer.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
        s.bc.now! += 120;
        const ops = await registerOps(s.bc, s.registrar, nm);
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister', [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
        await buyer.send({ to: s.registrar, value: price + ops, body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address, name: nm, content, signature: attest(h, 2, content, s.signer.secretKey, undefined, s.registrar, buyer.address) }) });
        const ia = itemAddress(ITEM_CODE(), h, s.collection);

        // DISTINCT fat records — the earlier measurement reused one cell, which the
        // bag-of-cells deduplicates, understating the state by 8x on the payload.
        const fatN = (n: number) => {
            let c = beginCell().storeBuffer(Buffer.alloc(126, 0xa0 + n)).storeUint(n, 8).storeUint(0x7f, 7).endCell();
            for (let i = 0; i < 3; i++) c = beginCell().storeBuffer(Buffer.alloc(126, 0xb0 + n)).storeUint(i * 16 + n, 8).storeUint(0x7f, 7).storeRef(c).endCell();
            return c;
        };
        console.log('\nITEM STATE with 8 DISTINCT maximum records (min-value writes)');
        for (let i = 1; i <= 8; i++) {
            const r = await buyer.send({ to: ia, value: GRAM('0.01'), body: itemSetRecordBody({ category: BigInt(i) * 0x101n, record: fatN(i) }) });
            expect(phasesAt(r, ia)?.exit).toBe(0);
        }
        const st = await accountState(s.bc, ia);
        console.log(`  item now ${st.cells} cells / ${st.bits} bits  (code ${st.codeStats!.cells}c/${st.codeStats!.bits}b)  balance ${g(st.balance)}`);
        // Sweep it to the reserve the way a self-transfer does (records survive a
        // transfer to the SAME owner — R12-2 — while the excesses sweep still runs).
        const rt = await buyer.send({ to: ia, value: GRAM('0.21') + 1n,
            body: transferBody({ newOwner: buyer.address, responseDestination: buyer.address, forwardTonAmount: 0n }) });
        const st2 = await accountState(s.bc, ia);
        const recs = await s.bc.runGetMethod(ia, 'get_records', []);
        console.log(`  after self-transfer w/ responseDestination: exit ${phasesAt(rt, ia)?.exit}  ${st2.cells}c/${st2.bits}b balance ${g(st2.balance)} recordCount ${recs.stackReader.readNumber()}`);
        for (const row of SCHEDULES) {
            const r = rps(st2.cells, st2.bits, row);
            console.log(`    ${padr(row.label, 38)} ${(r * 31536000 / 1e9).toFixed(6)} GRAM/yr -> dry ${(Number(st2.balance) / r / DAY / 365).toFixed(2)}y, FROZEN at ${((Number(st2.balance) + Number(FREEZE_DUE)) / r / DAY / 365).toFixed(2)}y`);
        }
        console.log('    MAX_TOTAL_TERM the registrar will sell = 10 years');
    });

    it('F5. sweep gas is O(log n) in commitments — the defence is not self-blocking', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        legacyFees(bc);
        const admin = await bc.treasury('admin', { balance: GRAM('1000000') });
        const sweeper = await bc.treasury('sw', { balance: GRAM('100000') });
        const kp = keyPairFromSeed(Buffer.alloc(32, 7));
        const cfgRef = baseCfg(admin.address, kp.publicKey);
        console.log('\nsweep gas vs COMMITMENT count (0 auction lots)');
        let clock = 1800000000;
        for (const n of [0, 1000, 16000, 32000]) {
            const commitments = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Uint(32));
            for (let i = 0; i < n; i++) commitments.set(keyAt(900000 + i), 1800000000);
            const c = commitmentHash(555n + BigInt(n), 9n, sweeper.address);
            commitments.set(c, clock - 90000);
            const data = bigRegistrarStorage({ admin: admin.address, config: cfgRef, names: emptyNames(), auctions: emptyAuctions(), commitments, totalNames: 0 });
            const addr = contractAddress(0, { code: REG_CODE(), data });
            await implant(bc, addr, REG_CODE(), data, GRAM('500000'));
            bc.now = clock;
            const before = (await bc.getContract(sweeper.address)).balance;
            const r = await sweeper.send({ to: addr, value: GRAM('0.02'), body: sweepCommitmentBody(c) });
            const after = (await bc.getContract(sweeper.address)).balance;
            const ph = phasesAt(r, addr);
            console.log(`  commitments ${pad(n, 6)}: sweep gas ${pad(ph?.gasUsed, 8)} exit ${pad(ph?.exit, 5)} net to sweeper ${g(after - before)}`);
            clock += 200000;
        }
    });
});
