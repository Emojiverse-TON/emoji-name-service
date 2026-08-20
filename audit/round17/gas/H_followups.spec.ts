// R17-H. Follow-ups the first pass raised.
//   H1  exit 9 on a malformed body: who keeps the money when the wallet strips bounce?
//   H2  the transfer relay with THREE REAL resolvers (G4 used invalid storage)
//   H3  is the >850-lot WithdrawFees brick RECOVERABLE, and how?
//   H4  registrar c4 headroom for the standing R11-2 fix (a live-lot counter)
import { describe, it, expect } from 'vitest';
import { Address, Cell, beginCell, contractAddress } from '@ton/core';
import { Blockchain, internal } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import { legacyFees, phasesAt, gasAt, accountState, treeStats, g, pad, padr } from './_g17';
import {
    deployStack, GRAM, REG_CODE, ITEM_CODE, RES_CODE, regNameHash, uriSuffixCell,
    attest, exitOrRefusal, registerOps, ATT_PURPOSE,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, addResolverBody,
    withdrawFeesBody, settleAuctionBody, cancelAuctionBody, placeBidBody,
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
} from '../../../wrappers/EmojiRegistrarV4';
import { itemAddress, transferBody , announceMinterBody } from '../../../wrappers/EmojiNft';
import { resolverStorageCell } from '../../../wrappers/EmojiResolverV2';
import { bigRegistrarStorage, emptyNames, emptyAuctions, keyAt, addrOf, implant } from '../../../tests/_scale';

describe('R17-H follow-ups', () => {

    it('H1. malformed body -> exit 9; NON-BOUNCEABLE sender loses the whole payment', async () => {
        const s = await deployStack({ fund: '500' });
        legacyFees(s.bc);
        const atk = await s.bc.treasury('h1', { balance: GRAM('10000') });
        console.log('\nMALFORMED BODY, BOUNCE FLAG STRIPPED (what OpenMask/Tonkeeper-to-EQ actually sends)');
        console.log('  ' + padr('body', 30) + pad('exit', 6) + pad('sent', 14) + pad('registrar Δ', 16) + '  returned?');
        const probes: [string, Cell][] = [
            ['Reveal, op+queryId only', beginCell().storeUint(0x11, 32).storeUint(0, 64).endCell()],
            ['Reveal, header but no refs', beginCell().storeUint(0x11, 32).storeUint(0, 64).storeUint(1, 256).storeUint(1, 256).storeUint(2, 16).storeUint(1, 16).storeUint(0, 64).endCell()],
            ['Commit, op only', beginCell().storeUint(0x10, 32).endCell()],
            ['unknown op 0xdeadbeef', beginCell().storeUint(0xdeadbeef, 32).endCell()],
        ];
        for (const [label, body] of probes) {
            const before = (await s.bc.getContract(s.registrar)).balance;
            const r = await s.bc.sendMessage(internal({ from: atk.address, to: s.registrar, value: GRAM('20'), bounce: false, body }));
            const after = (await s.bc.getContract(s.registrar)).balance;
            const ph = phasesAt(r, s.registrar);
            console.log(`  ${padr(label, 30)}${pad(ph?.exit, 6)}${pad('20.000000000', 14)}${pad(g(after - before), 16)}  ${after - before > GRAM('19') ? 'NO — CONFISCATED' : 'yes'}`);
        }
    });

    it('H2. transfer relay at 3 REAL resolvers: is the 0.16 NOTIFY_VALUE floor enough?', async () => {
        const s = await deployStack({ fund: '5000' });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        // distinct resolvers built from VALID storage — vary the admin address, not
        // trailing bits (G4's mistake; those accounts could not parse their own c4)
        const resolvers: Address[] = [];
        for (let i = 1; i <= 3; i++) {
            const rd = resolverStorageCell({ admin: addrOf(4400 + i), registrar: s.registrar });
            const ra = contractAddress(0, { code: RES_CODE(), data: rd });
            await s.bc.sendMessage(internal({ from: s.admin.address, to: ra, value: GRAM('5'), body: beginCell().endCell(), stateInit: { code: RES_CODE(), data: rd } }));
            const ar = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(ra) });
            expect(exitOrRefusal(ar, s.registrar)).toBe(0);
            resolvers.push(ra);
        }
        const seller = await s.bc.treasury('h2s', { balance: GRAM('10000') });
        const buyer = await s.bc.treasury('h2b', { balance: GRAM('10000') });
        const nm = '\u{1F41A}\u{1F41B}';
        const h = regNameHash(nm), content = uriSuffixCell(nm), salt = 71n;
        await seller.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(commitmentHash(h, salt, seller.address)) });
        s.bc.now! += 120;
        const ops = await registerOps(s.bc, s.registrar, nm);
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister', [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
        const rr0 = await seller.send({ to: s.registrar, value: price + ops, body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: seller.address, name: nm, content, signature: attest(h, 2, content, s.signer.secretKey, undefined, s.registrar, seller.address) }) });
        expect(exitOrRefusal(rr0, s.registrar)).toBe(0);
        const ia = itemAddress(ITEM_CODE(), h, s.collection);
        const readOwner = async (ra: Address) => {
            try { const rr = await s.bc.runGetMethod(ra, 'name_owner', [{ type: 'int', value: h } as any]); return rr.stackReader.readAddressOpt(); }
            catch (e: any) { return 'THREW ' + (/exit_code: (-?\d+)/.exec(e.message)?.[1] ?? ''); }
        };
        console.log('\nafter REGISTRATION, resolver bindings:');
        for (const ra of resolvers) console.log(`   ${ra.toString().slice(0, 12)}… -> ${String(await readOwner(ra)).slice(0, 14)} (seller ${seller.address.toString().slice(0, 14)})`);

        for (const fund of ['0.21', '0.30', '0.50']) {
            const s2 = await deployStack({ fund: '5000' }); legacyFees(s2.bc);
            await s2.admin.send({ to: s2.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s2.collection) });
            // R24-4: staging is only half the wiring — the collection must acknowledge.
            await s2.admin.send({ to: s2.collection, value: GRAM('0.2'), body: announceMinterBody() });
            const rs: Address[] = [];
            for (let i = 1; i <= 3; i++) {
                const rd = resolverStorageCell({ admin: addrOf(4500 + i), registrar: s2.registrar });
                const ra = contractAddress(0, { code: RES_CODE(), data: rd });
                await s2.bc.sendMessage(internal({ from: s2.admin.address, to: ra, value: GRAM('5'), body: beginCell().endCell(), stateInit: { code: RES_CODE(), data: rd } }));
                await s2.admin.send({ to: s2.registrar, value: GRAM('0.2'), body: addResolverBody(ra) });
                rs.push(ra);
            }
            const sl = await s2.bc.treasury('sl', { balance: GRAM('10000') });
            const by = await s2.bc.treasury('by', { balance: GRAM('10000') });
            await sl.send({ to: s2.registrar, value: GRAM('0.05'), body: commitBody(commitmentHash(h, salt, sl.address)) });
            s2.bc.now! += 120;
            const o2 = await registerOps(s2.bc, s2.registrar, nm);
            await sl.send({ to: s2.registrar, value: price + o2, body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: sl.address, name: nm, content, signature: attest(h, 2, content, s2.signer.secretKey, undefined, s2.registrar, sl.address) }) });
            const ia2 = itemAddress(ITEM_CODE(), h, s2.collection);
            const regB = (await s2.bc.getContract(s2.registrar)).balance;
            const r = await sl.send({ to: ia2, value: GRAM(fund), body: transferBody({ newOwner: by.address, responseDestination: sl.address, forwardTonAmount: 0n }) });
            const regA = (await s2.bc.getContract(s2.registrar)).balance;
            let ok = 0;
            for (const ra of rs) {
                try { const rr = await s2.bc.runGetMethod(ra, 'name_owner', [{ type: 'int', value: h } as any]); const a = rr.stackReader.readAddressOpt(); if (a && a.equals(by.address)) ok++; } catch { }
            }
            const rph = phasesAt(r, s2.registrar);
            console.log(`  transfer funded ${padr(fund, 6)} GRAM: registrar exit ${rph?.exit} actions ${rph?.totalActions} skipped ${rph?.skipped}`
                + `  registrar Δ ${g(regA - regB)}  resolvers following the sale: ${ok}/3`);
        }
    });

    it('H3. is the WithdrawFees brick recoverable? settle/cancel at 1,200 lots', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        legacyFees(bc);
        const admin = await bc.treasury('admin', { balance: GRAM('10000000') });
        const kp = keyPairFromSeed(Buffer.alloc(32, 7));
        const cfgRef = registrarV2StorageCell({
            admin: admin.address, config: { feeDestination: admin.address, signerPublicKey: kp.publicKey, nftCollection: null,
                prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [] },
            resolvers: [] }).refs[0];
        const content = uriSuffixCell('\u{1F680}');
        const N = 1200;
        const auctions = emptyAuctions();
        for (let i = 0; i < N; i++) auctions.set(keyAt(4_000_000 + i), {
            // R24-6: `listedAt` is the struct's FIRST field now.
            listedAt: 1800000000, highBidder: i < 600 ? addrOf(i % 401) : null, highBid: 150_000_000_000n, startBid: 150_000_000_000n,
            duration: 86400, endsAt: i < 600 ? 1800001000 : 0, numYears: 1, emojiCount: 1, content, label: content });   // R20-7
        const data = bigRegistrarStorage({ admin: admin.address, config: cfgRef, names: emptyNames(), auctions, totalNames: 0 });
        const addr = contractAddress(0, { code: REG_CODE(), data });
        await implant(bc, addr, REG_CODE(), data, GRAM('500000'));
        bc.now = 1800010000;
        console.log(`\nregistrar with ${N} lots (600 bidded, 600 unbid)`);
        const w = await admin.send({ to: addr, value: GRAM('10'), body: withdrawFeesBody(1n, admin.address) });
        console.log(`  WithdrawFees: exit ${phasesAt(w, addr)?.exit} gas ${phasesAt(w, addr)?.gasUsed}`);
        // settle a bidded lot — no walk, so it should still work
        const settler = await bc.treasury('set', { balance: GRAM('1000') });
        const st = await settler.send({ to: addr, value: GRAM('0.05'), body: settleAuctionBody(keyAt(4_000_000)) });
        console.log(`  SettleAuction(one bidded lot): exit ${phasesAt(st, addr)?.exit} gas ${phasesAt(st, addr)?.gasUsed} actionOK ${phasesAt(st, addr)?.actionSuccess}`);
        // cancel an unbid lot
        const cx = await admin.send({ to: addr, value: GRAM('0.2'), body: cancelAuctionBody(keyAt(4_000_600)) });
        console.log(`  CancelAuction(one unbid lot): exit ${phasesAt(cx, addr)?.exit} gas ${phasesAt(cx, addr)?.gasUsed}`);
        // PlaceBid still fine (O(log n))
        const bidder = await bc.treasury('bd', { balance: GRAM('100000') });
        const bd = await bidder.send({ to: addr, value: GRAM('200'), body: placeBidBody(keyAt(4_000_700)) });
        console.log(`  PlaceBid(one unbid lot):      exit ${phasesAt(bd, addr)?.exit} gas ${phasesAt(bd, addr)?.gasUsed}`);
        console.log('  => recovery is per-lot: WithdrawFees stays dead until live lots drop back under ~851.');
    });

    it('H4. registrar c4 root headroom — does a live-lot counter fit without a layout break?', async () => {
        const s = await deployStack({ fund: '500' });
        legacyFees(s.bc);
        const acct = await s.bc.getContract(s.registrar);
        const d: Cell = ((acct.account?.account?.storage?.state as any)?.state)?.data;
        console.log(`\nregistrar c4 root at deploy: ${d.bits.length}/1023 bits, ${d.refs.length}/4 refs`);
        console.log(`  in production both maps are non-empty -> 4/4 refs (config, auctions, aux, names)`);
        console.log(`  spare root bits: ${1023 - d.bits.length}`);
        console.log(`  a uint32 live-lot counter needs 32 bits and NO ref -> fits ${Math.floor((1023 - d.bits.length) / 32)}x over`);
    });
});
