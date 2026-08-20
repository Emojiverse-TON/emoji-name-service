// R17-B. WORST-CASE GAS PER ENTRY POINT vs THE CONTRACT'S OWN FUNDING ASSERT.
//
// On TON the compute-phase gas limit for an ordinary internal message is bought
// with min(account balance, message value). Out-of-gas cannot be caught. So for
// every incoming opcode the question is:
//
//     worst_case_gas * 400 nanoton   <=   what the handler's own assert requires?
//
// Anything where the answer is "no" is a griefable out-of-gas: a user who funds
// exactly what the contract says is enough gets exit -14 and (for a
// non-bounceable wallet) nothing back.
//
// Every row below is a REAL transaction at the patched mainnet schedule.
import { describe, it, expect } from 'vitest';
import { Address, Cell, beginCell, contractAddress } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import { legacyFees, NANOTON_PER_GAS, gasAt, phasesAt, g, pad, padr, treeStats } from './_g17';
import {
    deployStack, GRAM, REG_CODE, ITEM_CODE, regNameHash, uriSuffixCell, attest,
    exitOrRefusal, exitOf, registerOps, ATT_PURPOSE, sigUntil, rejectionReason,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, addResolverBody,
    setPartnerBody, withdrawFeesBody, sweepCommitmentBody, startAuctionBody,
    placeBidBody, settleAuctionBody, cancelAuctionBody, adminMintBody, adminImportBody,
    renewV2Body, makePermanentBody, pushTermBody, adoptItemBody, setReferrerRateBody,
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    PUSH_TERM_MIN_VALUE, ADOPT_ITEM_MIN_VALUE, MIN_AUCTION_START_BID,
} from '../../../wrappers/EmojiRegistrarV4';
import { itemAddress, itemSetRecordBody, transferBody, resyncOwnerBody , announceMinterBody } from '../../../wrappers/EmojiNft';
import { resolverStorageCell } from '../../../wrappers/EmojiResolverV2';
import { RES_CODE } from '../../../tests/_fixture';
import { bigRegistrarStorage, emptyNames, emptyAuctions, keyAt, addrOf, implant } from '../../../tests/_scale';

const PRICE = 400n;                 // nanoton per gas, mainnet
const gasFor = (v: bigint) => Number(v / PRICE);
const nanFor = (gas: number) => BigInt(gas) * PRICE;

/** WORST-CASE NAME: 4 family-ZWJ + 1 flag + U+2764 = 111 bytes / 6 units */
const FAM = '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}';
const MAXNAME = FAM.repeat(4) + '\u{1F1EE}\u{1F1F9}' + '❤';
/** longest legal URI suffix: printable ASCII, one cell, 127 bytes */
const MAXURI = beginCell().storeBuffer(Buffer.alloc(127, 0x61)).endCell();

const table: string[] = [];
function report(op: string, worstGas: number, requiredValue: bigint | null, note = '') {
    const need = nanFor(worstGas);
    const ratio = requiredValue === null ? null : Number(requiredValue) / Number(need);
    table.push(`  ${padr(op, 26)}${pad(worstGas, 9)}${pad(g(need), 14)}`
        + `${pad(requiredValue === null ? 'none' : g(requiredValue), 14)}`
        + `${pad(ratio === null ? '-' : ratio.toFixed(2) + 'x', 9)}  ${note}`);
}

describe('R17-B worst-case gas per entry point', () => {

    it('B1. registrar: every reachable opcode at its most expensive input', async () => {
        const s = await deployStack({ fund: '5000' });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        // MAX config: 3 resolvers, 4 partners — the most expensive standing state
        for (let i = 1; i <= 3; i++) {
            const rd = beginCell().storeSlice(resolverStorageCell({ admin: s.admin.address, registrar: s.registrar }).beginParse()).storeUint(i, 8).endCell();
            const ra = contractAddress(0, { code: RES_CODE(), data: rd });
            await s.bc.sendMessage((await import('@ton/sandbox')).internal({
                from: s.admin.address, to: ra, value: GRAM('5'), body: beginCell().endCell(), stateInit: { code: RES_CODE(), data: rd } }));
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(ra) });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
        }
        for (let i = 1; i <= 4; i++) {
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(addrOf(7000 + i), 700) });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
        }
        // one KOL referrer at the 33% ceiling
        const kol = await s.bc.treasury('kol');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setReferrerRateBody(kol.address, 3300) });

        console.log('\nWORST CASE PER OPCODE — registrar, 3 resolvers + 4 partners + collection wired');
        console.log('  ' + padr('op (worst input)', 26) + pad('gas', 9) + pad('gas cost', 14) + pad('assert needs', 14) + pad('margin', 9) + '  note');

        // ---- Commit ----
        const buyer = await s.bc.treasury('buyer', { balance: GRAM('100000') });
        const h = regNameHash(MAXNAME), salt = 0xabc1n;
        const cm = commitmentHash(h, salt, buyer.address);
        {
            const r = await buyer.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(cm) });
            report('Commit @COMMIT_MIN_VALUE', gasAt(r, s.registrar), 50_000_000n, `exit ${exitOrRefusal(r, s.registrar)}`);
        }
        s.bc.now! += 120;

        // ---- Reveal, 111-byte name, 127-byte URI, KOL referrer, 4 partners, 3 resolvers
        {
            const ops = await registerOps(s.bc, s.registrar, MAXNAME);
            const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
                [{ type: 'int', value: 6n } as any, { type: 'int', value: 5n } as any])).stackReader.readBigNumber();
            const r = await buyer.send({ to: s.registrar, value: price + ops,
                body: revealBody({ nameHash: h, salt, emojiCount: 6, numYears: 5, newOwner: buyer.address,
                    referrer: kol.address, name: MAXNAME, content: MAXURI,
                    signature: attest(h, 6, MAXURI, s.signer.secretKey, undefined, s.registrar, buyer.address) }) });
            const ph = phasesAt(r, s.registrar);
            report('Reveal 111B/127B URI', ph!.gasUsed, ops, `exit ${exitOrRefusal(r, s.registrar)} actions ${ph?.totalActions} | funded EXACTLY price+ops`);
            console.log(`      price ${g(price)}  ops ${g(ops)}  total ${g(price + ops)}  gas cost ${g(nanFor(ph!.gasUsed))}`);
        }

        // ---- RenewName ----
        {
            const r = await buyer.send({ to: s.registrar, value: GRAM('300'), body: renewV2Body({ nameHash: h, numYears: 5 }) });
            report('RenewName 5y', gasAt(r, s.registrar), null, `exit ${exitOrRefusal(r, s.registrar)} (no explicit gas assert; opsR computed)`);
        }

        // ---- PushTerm ----
        {
            const r = await buyer.send({ to: s.registrar, value: PUSH_TERM_MIN_VALUE, body: pushTermBody(h) });
            report('PushTerm @min', gasAt(r, s.registrar), PUSH_TERM_MIN_VALUE, `exit ${exitOrRefusal(r, s.registrar)}`);
        }

        // ---- AdoptItem ----
        {
            const r = await buyer.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE, body: adoptItemBody(h) });
            report('AdoptItem @min', gasAt(r, s.registrar), ADOPT_ITEM_MIN_VALUE, `exit ${exitOrRefusal(r, s.registrar)}`);
        }

        // ---- AdminMint at exactly ops + ADMIN_COMPUTE_BUDGET, 111-byte name ----
        {
            const nm2 = FAM.repeat(4) + '\u{1F1EB}\u{1F1F7}' + '❤';
            const h2 = regNameHash(nm2);
            const ops = (await s.bc.runGetMethod(s.registrar, 'registerOpsBudget', [{ type: 'int', value: 0n } as any])).stackReader.readBigNumber();
            const need = ops + 300_000_000n;
            const r = await s.admin.send({ to: s.registrar, value: need,
                body: adminMintBody({ nameHash: h2, emojiCount: 6, numYears: 1, owner: buyer.address,
                    name: nm2, content: MAXURI,
                    signature: attest(h2, 6, MAXURI, s.signer.secretKey, undefined, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
            report('AdminMint 111B @assert', gasAt(r, s.registrar), need, `exit ${exitOrRefusal(r, s.registrar)}`);
        }

        // ---- AdminImport at exactly opsI + ADMIN_COMPUTE_BUDGET, 111-byte name ----
        {
            const nm3 = FAM.repeat(4) + '\u{1F1E9}\u{1F1EA}' + '❤';
            const h3 = regNameHash(nm3);
            const ops = (await s.bc.runGetMethod(s.registrar, 'registerOpsBudget', [{ type: 'int', value: 0n } as any])).stackReader.readBigNumber();
            const need = ops + 300_000_000n;
            const r = await s.admin.send({ to: s.registrar, value: need,
                body: adminImportBody({ nameHash: h3, emojiCount: 6, expiresAt: s.bc.now! + 31536000, owner: buyer.address,
                    name: nm3, content: MAXURI, isPermanent: false,
                    signature: attest(h3, 6, MAXURI, s.signer.secretKey, undefined, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport) }) });
            report('AdminImport 111B @assert', gasAt(r, s.registrar), need, `exit ${exitOrRefusal(r, s.registrar)}`);
        }

        // ---- StartAuction / PlaceBid / SettleAuction on a single ----
        {
            const single = '\u{1F31F}';
            const hs = regNameHash(single);
            const ops = (await s.bc.runGetMethod(s.registrar, 'registerOpsBudget', [{ type: 'int', value: 0n } as any])).stackReader.readBigNumber();
            const rs = await s.admin.send({ to: s.registrar, value: ops + 300_000_000n,
                body: startAuctionBody({ nameHash: hs, emojiCount: 1, numYears: 5, startBid: MIN_AUCTION_START_BID,
                    duration: 21600, name: single, content: MAXURI,
                    signature: attest(hs, 1, MAXURI, s.signer.secretKey, undefined, s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
            report('StartAuction @assert', gasAt(rs, s.registrar), ops + 300_000_000n, `exit ${exitOrRefusal(rs, s.registrar)}`);

            const b1 = await s.bc.treasury('bid1', { balance: GRAM('100000') });
            const b2 = await s.bc.treasury('bid2', { balance: GRAM('100000') });
            const r1 = await b1.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(hs) });
            report('PlaceBid (first)', gasAt(r1, s.registrar), null, `exit ${exitOrRefusal(r1, s.registrar)} — no gas assert, bid IS the value`);
            const r2 = await b2.send({ to: s.registrar, value: GRAM('200'), body: placeBidBody(hs) });
            report('PlaceBid (outbid)', gasAt(r2, s.registrar), null, `exit ${exitOrRefusal(r2, s.registrar)}`);

            s.bc.now! += 200000;
            const settler = await s.bc.treasury('settler');
            const rset = await settler.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(hs) });
            const ph = phasesAt(rset, s.registrar);
            report('SettleAuction @0.05', ph!.gasUsed, 50_000_000n, `exit ${exitOrRefusal(rset, s.registrar)} actions ${ph?.totalActions} actionOK=${ph?.actionSuccess}`);
        }

        // ---- MakePermanent ----
        {
            const single2 = '\u{1F308}';
            const hs2 = regNameHash(single2);
            const ops = (await s.bc.runGetMethod(s.registrar, 'registerOpsBudget', [{ type: 'int', value: 0n } as any])).stackReader.readBigNumber();
            await s.admin.send({ to: s.registrar, value: ops + 300_000_000n,
                body: adminMintBody({ nameHash: hs2, emojiCount: 1, numYears: 1, owner: buyer.address, name: single2, content: MAXURI,
                    signature: attest(hs2, 1, MAXURI, s.signer.secretKey, undefined, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
            const pp = (await s.bc.runGetMethod(s.registrar, 'permanentPrice', [])).stackReader.readBigNumber();
            const r = await buyer.send({ to: s.registrar, value: pp + GRAM('1'), body: makePermanentBody(hs2) });
            report('MakePermanent', gasAt(r, s.registrar), null, `exit ${exitOrRefusal(r, s.registrar)}`);
        }

        // ---- SweepCommitment on a REAL expired commitment (the freeBalanceOf path) ----
        {
            const sw = await s.bc.treasury('sweeper');
            const c2 = commitmentHash(regNameHash('\u{1F950}\u{1F951}'), 99n, sw.address);
            await sw.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(c2) });
            s.bc.now! += 90000;   // past commitMaxAge (86400)
            const r = await sw.send({ to: s.registrar, value: GRAM('0.02'), body: sweepCommitmentBody(c2) });
            report('SweepCommitment (hit)', gasAt(r, s.registrar), null, `exit ${exitOrRefusal(r, s.registrar)} — NO funding assert at all`);
        }

        // ---- WithdrawFees ----
        {
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: withdrawFeesBody(1n, s.admin.address) });
            report('WithdrawFees (0 lots)', gasAt(r, s.registrar), null, `exit ${exitOrRefusal(r, s.registrar)} — no funding assert`);
        }

        // ---- unknown op ----
        {
            const r = await buyer.send({ to: s.registrar, value: GRAM('1'), body: beginCell().storeUint(0xdeadbeef, 32).endCell() });
            report('unknown op', gasAt(r, s.registrar), null, `exit ${exitOrRefusal(r, s.registrar)}`);
        }

        console.log(table.join('\n'));
        console.log(`\n  gas_limit 1,000,000 = ${g(nanFor(1_000_000))} GRAM of message value at mainnet price`);
    });

    it('B2. the funding floor that is actually the tightest: Reveal at EXACTLY price+ops', async () => {
        // Reveal's assert is `paid >= cost + ops`. `ops` budgets outgoing value
        // AND (via REGISTER_COMPUTE_PER_BYTE) compute. Does a buyer funded at
        // EXACTLY the contract's own quote survive its own worst case?
        const s = await deployStack({ fund: '5000' });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        for (let i = 1; i <= 3; i++) {
            const rd = beginCell().storeSlice(resolverStorageCell({ admin: s.admin.address, registrar: s.registrar }).beginParse()).storeUint(i, 8).endCell();
            const ra = contractAddress(0, { code: RES_CODE(), data: rd });
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(ra) });
        }
        for (let i = 1; i <= 4; i++) await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(addrOf(8000 + i), 750) });
        const kol = await s.bc.treasury('kol2');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setReferrerRateBody(kol.address, 3300) });

        console.log('\nREVEAL FUNDED AT EXACTLY registerOpsBudget(nameBytes) + priceRegister(tier,years)');
        console.log('  ' + pad('nameB', 6) + pad('tier', 5) + pad('price', 14) + pad('ops', 13) + pad('gas', 9)
                  + pad('gasCost', 13) + pad('regBalΔ', 15) + '  exit');
        const cases: [string, number][] = [
            ['\u{1F680}\u{1F319}', 2],
            [FAM.repeat(4) + '\u{1F1EE}\u{1F1F9}' + '❤', 6],
        ];
        for (const [nm, cnt] of cases) {
            const buyer = await s.bc.treasury('bx' + cnt + nm.length, { balance: GRAM('100000') });
            const hh = regNameHash(nm), salt = 0xdd01n + BigInt(nm.length);
            await buyer.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(commitmentHash(hh, salt, buyer.address)) });
            s.bc.now! += 120;
            const ops = await registerOps(s.bc, s.registrar, nm);
            const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
                [{ type: 'int', value: BigInt(cnt) } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
            const before = (await s.bc.getContract(s.registrar)).balance;
            const r = await buyer.send({ to: s.registrar, value: price + ops,
                body: revealBody({ nameHash: hh, salt, emojiCount: cnt, numYears: 1, newOwner: buyer.address,
                    referrer: kol.address, name: nm, content: MAXURI,
                    signature: attest(hh, cnt, MAXURI, s.signer.secretKey, undefined, s.registrar, buyer.address) }) });
            const after = (await s.bc.getContract(s.registrar)).balance;
            const gas = gasAt(r, s.registrar);
            const netFee = price - price * 3300n / 10000n - (price * 750n / 10000n) * 4n;
            console.log(`  ${pad(Buffer.byteLength(nm, 'utf8'), 6)}${pad(cnt, 5)}${pad(g(price), 14)}${pad(g(ops), 13)}${pad(gas, 9)}`
                + `${pad(g(nanFor(gas)), 13)}${pad(g(after - before), 15)}  ${exitOrRefusal(r, s.registrar)}`);
            console.log(`        net fee the contract should keep after 33% KOL + 30% partners = ${g(netFee)}`);
        }
    });

    it('B3. SweepCommitment — permissionless, no funding assert, and it WALKS the auctions map', async () => {
        // The R14-2 defence against commitment bloat is a paid sweeper market.
        // SweepCommitment's success path calls freeBalanceOf -> escrowAndCount,
        // which is O(lots). Does the defence survive a large drop inventory?
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        legacyFees(bc);
        const admin = await bc.treasury('admin', { balance: GRAM('1000000') });
        const sweeper = await bc.treasury('sweeper', { balance: GRAM('1000') });
        const kp = keyPairFromSeed(Buffer.alloc(32, 7));
        const cfg0 = registrarV2StorageCell({
            admin: admin.address,
            config: { feeDestination: admin.address, signerPublicKey: kp.publicKey, nftCollection: null,
                prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
                commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [] },
            resolvers: [],
        });
        const cfgRef = cfg0.refs[0];
        const content = uriSuffixCell('\u{1F680}');
        console.log('\nSweepCommitment success path (freeBalanceOf -> escrowAndCount) vs LIVE LOTS');
        console.log('  ' + pad('lots', 7) + pad('gas', 10) + pad('exit', 7) + pad('cost@400', 14) + pad('bounty paid', 14) + '  verdict');
        for (const n of [0, 400, 800, 850, 900, 1200]) {
            const auctions = emptyAuctions();
            for (let i = 0; i < n; i++) {
                auctions.set(keyAt(2_000_000 + i), {
                    // R24-6: `listedAt` is the struct's FIRST field now.
                    listedAt: 1800000000, highBidder: addrOf(i % 501), highBid: 150_000_000_000n, startBid: 150_000_000_000n,
                    duration: 86400, endsAt: 1800100000, numYears: 1, emojiCount: 1, content, label: content,   // R20-7
                });
            }
            const data = bigRegistrarStorage({ admin: admin.address, config: cfgRef, names: emptyNames(), auctions, totalNames: 0 });
            const addr = contractAddress(0, { code: REG_CODE(), data });
            await implant(bc, addr, REG_CODE(), data, GRAM('500000'));
            const c = commitmentHash(123n + BigInt(n), 1n, sweeper.address);
            await sweeper.send({ to: addr, value: GRAM('0.05'), body: commitBody(c) });
            bc.now! += 90000;   // past commitMaxAge; clock only ever advances
            const before = (await bc.getContract(sweeper.address)).balance;
            const r = await sweeper.send({ to: addr, value: GRAM('0.02'), body: sweepCommitmentBody(c) });
            const ph = phasesAt(r, addr);
            const after = (await bc.getContract(sweeper.address)).balance;
            const stillThere = (await bc.runGetMethod(addr, 'commitmentAt', [{ type: 'int', value: c } as any])).stackReader.readBigNumber();
            console.log(`  ${pad(n, 7)}${pad(ph?.gasUsed, 10)}${pad(ph?.exit, 7)}${pad(g(nanFor(ph?.gasUsed ?? 0)), 14)}${pad(g(after - before), 14)}`
                + `  commitment ${stillThere === 0n ? 'REMOVED' : 'STILL PRESENT'}`);
        }
    });

    it('B4. NFT item + collection worst cases', async () => {
        const s = await deployStack({ fund: '2000' });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const buyer = await s.bc.treasury('ib', { balance: GRAM('100000') });
        const nm = '\u{1F98A}\u{1F99D}';
        const h = regNameHash(nm), content = uriSuffixCell(nm), salt = 0x1234n;
        await buyer.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
        s.bc.now! += 120;
        const ops = await registerOps(s.bc, s.registrar, nm);
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister', [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
        await buyer.send({ to: s.registrar, value: price + ops, body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address, name: nm, content, signature: attest(h, 2, content, s.signer.secretKey, undefined, s.registrar, buyer.address) }) });
        const ia = itemAddress(ITEM_CODE(), h, s.collection);

        console.log('\nITEM WORST CASES');
        const fat = (() => {
            let c = beginCell().storeBuffer(Buffer.alloc(127, 0xaa)).storeUint(0x7f, 7).endCell();
            for (let i = 0; i < 3; i++) c = beginCell().storeBuffer(Buffer.alloc(127, 0xbb)).storeUint(0x7f, 7).storeRef(c).endCell();
            return c;
        })();
        // SetRecord: NO value assert on the item. What is the minimum that works?
        for (const v of ['0.3', '0.02', '0.01', '0.005', '0.004']) {
            const cat = BigInt('0x' + 'ab'.repeat(32)) + BigInt(v.length);
            const r = await buyer.send({ to: ia, value: GRAM(v), body: itemSetRecordBody({ category: cat + BigInt(Math.floor(Math.random() * 1e9)), record: fat }) });
            const ph = phasesAt(r, ia);
            console.log(`  SetRecord MAX record @ ${padr(v, 6)} GRAM: gas ${pad(ph?.gasUsed, 8)} exit ${pad(ph?.exit, 6)} (buys ${gasFor(GRAM(v))} gas)`);
        }
        // AskTransfer with a big forward payload
        for (const cells of [0, 100, 250, 300]) {   // >=500 crashes the emulator wasm, not the contract
            const payload = (() => {
                let c = beginCell().storeUint(0, 1).endCell();
                for (let i = 0; i < cells; i++) c = beginCell().storeBuffer(Buffer.alloc(126, 0xab)).storeRef(c).endCell();
                return c;
            })();
            const s2 = await deployStack({ fund: '2000' }); legacyFees(s2.bc);
            await s2.admin.send({ to: s2.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s2.collection) });
            // R24-4: staging is only half the wiring — the collection must acknowledge.
            await s2.admin.send({ to: s2.collection, value: GRAM('0.2'), body: announceMinterBody() });
            const b2 = await s2.bc.treasury('t' + cells, { balance: GRAM('100000') });
            const hh = regNameHash(nm);
            await b2.send({ to: s2.registrar, value: GRAM('0.05'), body: commitBody(commitmentHash(hh, salt, b2.address)) });
            s2.bc.now! += 120;
            const o2 = await registerOps(s2.bc, s2.registrar, nm);
            await b2.send({ to: s2.registrar, value: price + o2, body: revealBody({ nameHash: hh, salt, emojiCount: 2, numYears: 1, newOwner: b2.address, name: nm, content, signature: attest(hh, 2, content, s2.signer.secretKey, undefined, s2.registrar, b2.address) }) });
            const ia2 = itemAddress(ITEM_CODE(), hh, s2.collection);
            const dest = await s2.bc.treasury('dst' + cells);
            const r = await b2.send({ to: ia2, value: GRAM('0.21') + 1n,
                body: transferBody({ newOwner: dest.address, responseDestination: b2.address, forwardTonAmount: 1n, forwardPayload: payload }) });
            const ph = phasesAt(r, ia2);
            const bal = (await s2.bc.getContract(ia2)).balance;
            console.log(`  AskTransfer payload ${pad(cells, 4)} cells (${treeStats(payload).cells}c/${treeStats(payload).bits}b): gas ${pad(ph?.gasUsed, 8)} exit ${pad(ph?.exit, 6)} actionOK ${ph?.actionSuccess} item bal ${g(bal)}`);
        }
        // ResyncOwner
        {
            const r = await buyer.send({ to: ia, value: GRAM('0.21'), body: resyncOwnerBody() });
            const ph = phasesAt(r, ia);
            console.log(`  ResyncOwner @0.21 GRAM: gas ${ph?.gasUsed} exit ${ph?.exit} (assert NOTIFY_VALUE+MIN_TRANSFER_GAS = 0.21)`);
        }
    });
});
