// R17-E. THE SCALING CEILINGS, FOUND BY CONSTRUCTION.
//
// For each unbounded-ish collection: build the state, drive the real op, and
// record WHICH failure mode arrives — clean refusal (an exit code the caller can
// read), out-of-gas abort (-14, uncatchable), or a silent action-phase drop
// (exit 0 with the write gone).
//
// Silent is much worse than loud, so every row records the action phase too.
import { describe, it, expect } from 'vitest';
import { Address, Cell, Dictionary, beginCell, contractAddress } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import { LEGACY_GAS, legacyFees, phasesAt, gasAt, accountState, treeStats, g, pad, padr, readSizeLimits } from './_g17';
import {
    deployStack, GRAM, REG_CODE, ITEM_CODE, regNameHash, uriSuffixCell, attest,
    exitOrRefusal, registerOps, ATT_PURPOSE,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, adminMintBody,
    sweepCommitmentBody, withdrawFeesBody, setPartnerBody, addResolverBody,
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
} from '../../../wrappers/EmojiRegistrarV4';
import { itemAddress, itemSetRecordBody , announceMinterBody } from '../../../wrappers/EmojiNft';
import {
    bigRegistrarStorage, emptyNames, emptyAuctions, keyAt, addrOf, implant,
} from '../../../tests/_scale';
import { resolverStorageCell } from '../../../wrappers/EmojiResolverV2';
import { RES_CODE } from '../../../tests/_fixture';

const MAXNAME_TAG = (i: number) => String.fromCodePoint(0x1F400 + (i % 60)) + String.fromCodePoint(0x1F950 + (i % 20));

function baseCfg(admin: Address, pk: Buffer) {
    return registrarV2StorageCell({
        admin, config: {
            feeDestination: admin, signerPublicKey: pk, nftCollection: null,
            prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
            commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [],
        }, resolvers: [],
    }).refs[0];
}

describe('R17-E measured ceilings and their failure modes', () => {

    it('E1. `names` — where does a Reveal stop landing, and does it fail LOUD or SILENT?', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        legacyFees(bc);
        console.log('  size limits (param 43):', JSON.stringify(readSizeLimits(bc)));
        const admin = await bc.treasury('admin', { balance: GRAM('10000000') });
        const kp = keyPairFromSeed(Buffer.alloc(32, 7));
        const cfgRef = baseCfg(admin.address, kp.publicKey);

        console.log('\nnames ceiling — AdminMint into an implanted registry of N names');
        console.log('  ' + pad('N', 7) + pad('acct cells', 12) + pad('exit', 7) + pad('gas', 9)
                  + pad('actionOK', 10) + pad('actionCode', 12) + pad('totalNames after', 18) + '  verdict');
        let lastOk = -1, firstBad = -1;
        for (const n of [30000, 32000, 32500, 32600, 32700, 32760, 32800]) {
            const names = emptyNames();
            for (let i = 0; i < n; i++) names.set(keyAt(i), { owner: addrOf(i % 997), expiresAt: 1900000000, emojiCount: 3, isPermanent: false, syncNonce: 1 });
            const data = bigRegistrarStorage({ admin: admin.address, config: cfgRef, names, auctions: emptyAuctions(), totalNames: n });
            const addr = contractAddress(0, { code: REG_CODE(), data });
            await implant(bc, addr, REG_CODE(), data, GRAM('100000'));
            const before = await accountState(bc, addr);
            const nm = MAXNAME_TAG(9999);
            const h = regNameHash(nm), content = uriSuffixCell(nm);
            const ops = (await bc.runGetMethod(addr, 'registerOpsBudget', [{ type: 'int', value: 0n } as any])).stackReader.readBigNumber();
            const r = await admin.send({ to: addr, value: ops + GRAM('0.4'),
                body: adminMintBody({ nameHash: h, emojiCount: 2, numYears: 1, owner: admin.address, name: nm, content,
                    sigValidUntil: bc.now! + 1800,
                    signature: attest(h, 2, content, kp.secretKey, bc.now! + 1800, addr, admin.address, 0n, ATT_PURPOSE.adminMint) }) });
            const ph = phasesAt(r, addr);
            let after: bigint | string;
            try { after = (await bc.runGetMethod(addr, 'totalNames', [])).stackReader.readBigNumber(); }
            catch (e: any) { after = 'GETTER THREW'; }
            const landed = after === BigInt(n + 1);
            const verdict = ph?.exit !== 0 ? 'LOUD (compute exit)'
                : ph?.actionSuccess === false ? `SILENT-ish (exit 0, action code ${ph?.actionCode})`
                : landed ? 'ok' : 'SILENT (exit 0, action ok, but not landed)';
            console.log(`  ${pad(n, 7)}${pad(before.cells, 12)}${pad(ph?.exit, 7)}${pad(ph?.gasUsed, 9)}${pad(String(ph?.actionSuccess), 10)}${pad(String(ph?.actionCode), 12)}${pad(String(after), 18)}  ${verdict}`);
            if (ph?.exit === 0 && ph?.actionSuccess !== false && landed) lastOk = n; else if (firstBad < 0) firstBad = n;
        }
        console.log(`  => last N that accepted one more name: ${lastOk}; first N that did not: ${firstBad}`);
    });

    it('E2. commitments — the same ceiling, reached by a permissionless op', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        legacyFees(bc);
        const admin = await bc.treasury('admin', { balance: GRAM('10000000') });
        const spammer = await bc.treasury('spam', { balance: GRAM('10000000') });
        const kp = keyPairFromSeed(Buffer.alloc(32, 7));
        const cfgRef = baseCfg(admin.address, kp.publicKey);
        console.log('\ncommitments ceiling — Commit into an implanted aux dict of N commitments');
        console.log('  ' + pad('N', 8) + pad('acct cells', 12) + pad('exit', 7) + pad('gas', 9)
                  + pad('actionOK', 10) + pad('actionCode', 12) + '  landed?');
        for (const n of [30000, 32000, 32700, 32760, 32800, 33000]) {
            const commitments = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Uint(32));
            for (let i = 0; i < n; i++) commitments.set(keyAt(500000 + i), 1800000000);
            const data = bigRegistrarStorage({ admin: admin.address, config: cfgRef, names: emptyNames(), auctions: emptyAuctions(), commitments, totalNames: 0 });
            const addr = contractAddress(0, { code: REG_CODE(), data });
            await implant(bc, addr, REG_CODE(), data, GRAM('100000'));
            const before = await accountState(bc, addr);
            const c = 0xfeedn * BigInt(n + 1);
            const r = await spammer.send({ to: addr, value: GRAM('0.05'), body: commitBody(c) });
            const ph = phasesAt(r, addr);
            let landed: any;
            try { landed = (await bc.runGetMethod(addr, 'commitmentAt', [{ type: 'int', value: c } as any])).stackReader.readBigNumber() !== 0n; }
            catch { landed = 'getter threw'; }
            console.log(`  ${pad(n, 8)}${pad(before.cells, 12)}${pad(ph?.exit, 7)}${pad(ph?.gasUsed, 9)}${pad(String(ph?.actionSuccess), 10)}${pad(String(ph?.actionCode), 12)}  ${landed}`);
        }
    });

    it('E3. resolvers, partners, records — the DECLARED caps, and how they refuse', async () => {
        const s = await deployStack({ fund: '3000' });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        console.log('\nDECLARED CAPS');
        // resolvers
        for (let i = 1; i <= 5; i++) {
            const rd = beginCell().storeSlice(resolverStorageCell({ admin: s.admin.address, registrar: s.registrar }).beginParse()).storeUint(i, 8).endCell();
            const ra = contractAddress(0, { code: RES_CODE(), data: rd });
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(ra) });
            const cnt = (await s.bc.runGetMethod(s.registrar, 'resolverCount', [])).stackReader.readBigNumber();
            console.log(`  AddResolver #${i}: exit ${pad(exitOrRefusal(r, s.registrar), 5)} resolverCount now ${cnt}`);
        }
        // partners at a bps that cannot trip the combined ceiling first
        const s2 = await deployStack({ fund: '3000' }); legacyFees(s2.bc);
        for (let i = 1; i <= 6; i++) {
            const r = await s2.admin.send({ to: s2.registrar, value: GRAM('0.2'), body: setPartnerBody(addrOf(9000 + i), 100) });
            const share = await s2.bc.runGetMethod(s2.registrar, 'partnerShare', []);
            const bps = share.stackReader.readBigNumber(), n = share.stackReader.readBigNumber();
            console.log(`  SetPartner #${i} @100bps: exit ${pad(exitOrRefusal(r, s2.registrar), 5)} partners now ${n} combined ${bps} bps`);
        }
        // records per item
        const buyer = await s.bc.treasury('rb', { balance: GRAM('10000') });
        const nm = '\u{1F41D}\u{1F41E}';
        const h = regNameHash(nm), content = uriSuffixCell(nm), salt = 7n;
        await buyer.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
        s.bc.now! += 120;
        const ops = await registerOps(s.bc, s.registrar, nm);
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister', [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
        await buyer.send({ to: s.registrar, value: price + ops, body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address, name: nm, content, signature: attest(h, 2, content, s.signer.secretKey, undefined, s.registrar, buyer.address) }) });
        const ia = itemAddress(ITEM_CODE(), h, s.collection);
        const fat = (() => {
            let c = beginCell().storeBuffer(Buffer.alloc(127, 0xaa)).storeUint(0x7f, 7).endCell();
            for (let i = 0; i < 3; i++) c = beginCell().storeBuffer(Buffer.alloc(127, 0xbb)).storeUint(0x7f, 7).storeRef(c).endCell();
            return c;
        })();
        for (let i = 1; i <= 10; i++) {
            const r = await buyer.send({ to: ia, value: GRAM('0.1'), body: itemSetRecordBody({ category: BigInt(i) * 0x1000003n, record: fat }) });
            const ph = phasesAt(r, ia);
            const st = await accountState(s.bc, ia);
            console.log(`  SetRecord #${pad(i, 2)}: exit ${pad(ph?.exit, 5)} actionOK ${pad(String(ph?.actionSuccess), 6)} item ${pad(st.cells, 4)}c/${pad(st.bits, 7)}b`);
            if (ph?.exit !== 0) break;
        }
        // record just OVER the tree bound
        const over = (() => {
            let c = beginCell().storeBuffer(Buffer.alloc(127, 0xaa)).storeUint(0x7f, 7).endCell();
            for (let i = 0; i < 4; i++) c = beginCell().storeBuffer(Buffer.alloc(127, 0xbb)).storeUint(0x7f, 7).storeRef(c).endCell();
            return c;
        })();
        const ro = await buyer.send({ to: ia, value: GRAM('0.1'), body: itemSetRecordBody({ category: 0xdeadn, record: over }) });
        console.log(`  SetRecord 5-cell record (over MAX_RECORD_CELLS=4): exit ${phasesAt(ro, ia)?.exit} (${treeStats(over).cells}c/${treeStats(over).bits}b)`);
    });

    it('E4. auction lots — the standing ceiling on WithdrawFees and SweepCommitment, precisely', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        legacyFees(bc);
        const admin = await bc.treasury('admin', { balance: GRAM('10000000') });
        const sweeper = await bc.treasury('sweeper', { balance: GRAM('100000') });
        const kp = keyPairFromSeed(Buffer.alloc(32, 7));
        const cfgRef = baseCfg(admin.address, kp.publicKey);
        const content = uriSuffixCell('\u{1F680}');
        console.log('\nSWEEP ECONOMICS vs LIVE LOTS (bounty is a fixed 0.02 GRAM, no setter)');
        console.log('  ' + pad('lots', 6) + pad('sweep gas', 11) + pad('gas cost', 14) + pad('bounty', 13)
                  + pad('net to sweeper', 16) + '  verdict');
        let clockBase = 1800000000;
        for (const n of [0, 10, 20, 30, 33, 40, 60, 100, 200, 400, 850, 900]) {
            const auctions = emptyAuctions();
            for (let i = 0; i < n; i++) auctions.set(keyAt(3_000_000 + i), {
                // R24-6: `listedAt` is the struct's FIRST field now.
                listedAt: 1800000000, highBidder: addrOf(i % 501), highBid: 150_000_000_000n, startBid: 150_000_000_000n,
                duration: 86400, endsAt: 2000000000, numYears: 1, emojiCount: 1, content, label: content });   // R20-7
            const data = bigRegistrarStorage({ admin: admin.address, config: cfgRef, names: emptyNames(), auctions, totalNames: 0 });
            const addr = contractAddress(0, { code: REG_CODE(), data });
            await implant(bc, addr, REG_CODE(), data, GRAM('500000'));
            const c = commitmentHash(77n + BigInt(n), 3n, sweeper.address);
            bc.now = clockBase;
            await sweeper.send({ to: addr, value: GRAM('0.05'), body: commitBody(c) });
            bc.now = clockBase + 90000;
            const before = (await bc.getContract(sweeper.address)).balance;
            // fund GENEROUSLY so the only question is economics, not the funding floor
            const r = await sweeper.send({ to: addr, value: GRAM('1'), body: sweepCommitmentBody(c) });
            const ph = phasesAt(r, addr);
            const after = (await bc.getContract(sweeper.address)).balance;
            const gone = (await bc.runGetMethod(addr, 'commitmentAt', [{ type: 'int', value: c } as any])).stackReader.readBigNumber() === 0n;
            const net = after - before;
            console.log(`  ${pad(n, 6)}${pad(ph?.gasUsed, 11)}${pad(g(LEGACY_GAS(BigInt(ph?.gasUsed ?? 0))), 14)}${pad('0.020000000', 13)}${pad(g(net), 16)}`
                + `  ${ph?.exit !== 0 ? `OUT OF GAS exit ${ph?.exit}` : gone ? (net > 0n ? 'profitable' : 'LOSS - nobody sweeps') : 'not removed'}`);
            clockBase += 200000;
        }
    });
});
