// R17-G. CELL/BIT/REF BOUNDS, MASTERCHAIN EXPOSURE, EXTERNAL MESSAGES.
//
// (3) every stored structure's worst-case root-cell occupancy and c4 depth,
//     plus a hunt for a user-drivable cell overflow (exit 8) / underflow (exit 9)
// (7) masterchain: does anything DEPLOY to, or SEND value to, workchain -1?
// (8) externals: does anything call acceptExternalMessage()?
import { describe, it, expect } from 'vitest';
import { Address, Cell, beginCell, contractAddress, external, storeMessage } from '@ton/core';
import { Blockchain, internal } from '@ton/sandbox';
import { readFileSync } from 'fs';
import { legacyFees, phasesAt, gasAt, accountState, treeStats, g, pad, padr, configDict } from './_g17';
import {
    deployStack, GRAM, REG_CODE, COL_CODE, ITEM_CODE, RES_CODE, code,
    regNameHash, uriSuffixCell, attest, exitOrRefusal, registerOps, ATT_PURPOSE,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, addResolverBody,
    setPartnerBody, setFeeDestinationBody, withdrawFeesBody, placeBidBody, startAuctionBody,
    adminMintBody, setReferrerRateBody, MIN_AUCTION_START_BID, initiateAdminTransferBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { itemAddress, itemSetRecordBody, transferBody , announceMinterBody } from '../../../wrappers/EmojiNft';
import { resolverStorageCell } from '../../../wrappers/EmojiResolverV2';
import { addrOf } from '../../../tests/_scale';


describe('R17-G cell bounds / masterchain / externals', () => {

    it('G0. no contract has an external entry point (grep + functional)', () => {
        const srcs = ['emoji_registrar_v4', 'emoji_nft_collection', 'emoji_nft_item', 'emoji_resolver_v2', 'dns_parent', 'dns_probe', 'mock_registrar'];
        for (const n of srcs) {
            // COMMENTS ARE STRIPPED FIRST. The bare `\bACCEPT\b` alternative
            // matched R20-4's prose — "(b) ACCEPT IT AS A TOP-UP. Rejected." —
            // in the item's decision note, and turned a bytecode property into
            // a spelling rule. A test that fails on a comment is a test people
            // learn to edit around, which is the opposite of what this one is
            // for. `ACCEPT` is the TVM mnemonic and Tolk emits it only from
            // `acceptExternalMessage()`, so the two remaining alternatives are
            // the real predicate; the mnemonic is kept for a hand-written asm
            // block, which is why the search is over CODE only.
            const src = readFileSync(`contracts/${n}.tolk`, 'utf-8')
                .replace(/\/\*[\s\S]*?\*\//g, ' ')      // block comments
                .replace(/\/\/[^\n]*/g, ' ');            // line comments
            const hasExt = /onExternalMessage|acceptExternalMessage|\bACCEPT\b/.test(src);
            console.log(`  ${padr(n, 24)} onExternalMessage/acceptExternalMessage present: ${hasExt}`);
            expect(hasExt).toBe(false);
        }
        // and the compiled bytecode: ACCEPT is opcode F800 in TVM. Search the code
        // cell tree for a byte pattern is unreliable, so assert the SOURCE instead
        // and note that Tolk emits ACCEPT only from acceptExternalMessage().
        console.log('  => nothing can be poked by an external message; gas_credit (10000) is unreachable.');
    });

    it('G1. root-cell occupancy of every stored structure (how close to 1023 bits / 4 refs)', async () => {
        const s = await deployStack({ fund: '2000' });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        // fill every optional slot the admin controls
        for (let i = 1; i <= 3; i++) {
            const rd = beginCell().storeSlice(resolverStorageCell({ admin: s.admin.address, registrar: s.registrar }).beginParse()).storeUint(i, 8).endCell();
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(contractAddress(0, { code: RES_CODE(), data: rd })) });
        }
        for (let i = 1; i <= 4; i++) await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(addrOf(6100 + i), 700) });
        for (let i = 1; i <= 3; i++) await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setReferrerRateBody(addrOf(6200 + i), 1000) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: initiateAdminTransferBody(addrOf(6300)) });

        const show = async (label: string, a: Address) => {
            const acct = await s.bc.getContract(a);
            const st: any = (acct.account?.account?.storage?.state as any)?.state;
            const d: Cell = st.data;
            const t = treeStats(d);
            console.log(`  ${padr(label, 22)} root ${pad(d.bits.length, 5)}/1023 bits  ${d.refs.length}/4 refs   tree ${t.cells}c ${t.bits}b depth ${t.maxDepth} maxBits ${t.maxBits} maxRefs ${t.maxRefs}`);
            for (let i = 0; i < d.refs.length; i++) {
                const r = d.refs[i];
                console.log(`      ref[${i}] ${pad(r.bits.length, 5)}/1023 bits  ${r.refs.length}/4 refs`);
                for (let j = 0; j < r.refs.length; j++) {
                    const rr = r.refs[j];
                    console.log(`          ref[${i}][${j}] ${pad(rr.bits.length, 5)}/1023 bits  ${rr.refs.length}/4 refs`);
                }
            }
        };
        console.log('\nc4 SHAPE — registrar with 3 resolvers, 4 partners, 3 KOL rates, a pending admin');
        await show('registrar', s.registrar);
        console.log('\nc4 SHAPE — collection');
        await show('collection', s.collection);

        // an item at its record cap
        const buyer = await s.bc.treasury('gb', { balance: GRAM('10000') });
        const nm = '\u{1F42C}\u{1F41F}';
        const h = regNameHash(nm), content = uriSuffixCell(nm), salt = 41n;
        await buyer.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
        s.bc.now! += 120;
        const ops = await registerOps(s.bc, s.registrar, nm);
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister', [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
        await buyer.send({ to: s.registrar, value: price + ops + GRAM('1'), body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address, name: nm, content, signature: attest(h, 2, content, s.signer.secretKey, undefined, s.registrar, buyer.address) }) });
        const ia = itemAddress(ITEM_CODE(), h, s.collection);
        const fatN = (n: number) => {
            let c = beginCell().storeBuffer(Buffer.alloc(126, 0xa0 + n)).storeUint(n, 8).storeUint(0x7f, 7).endCell();
            for (let i = 0; i < 3; i++) c = beginCell().storeBuffer(Buffer.alloc(126, 0xb0 + n)).storeUint(i * 16 + n, 8).storeUint(0x7f, 7).storeRef(c).endCell();
            return c;
        };
        for (let i = 1; i <= 8; i++) await buyer.send({ to: ia, value: GRAM('0.05'), body: itemSetRecordBody({ category: BigInt(i) * 0x2027n, record: fatN(i) }) });
        console.log('\nc4 SHAPE — item at the 8-record cap with maximum records');
        await show('item (8 max recs)', ia);
    });

    it('G2. can a caller overflow a cell (exit 8) or underflow a slice (exit 9)?', async () => {
        const s = await deployStack({ fund: '2000' });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const attacker = await s.bc.treasury('atk', { balance: GRAM('10000') });
        console.log('\nMALFORMED / OVERSIZED INPUT PROBES (looking for 8 / 9, and for exit 0 with a half-write)');
        const probes: [string, Cell][] = [
            ['Commit truncated (op only)', beginCell().storeUint(0x10, 32).endCell()],
            ['Commit body 32+63 bits', beginCell().storeUint(0x10, 32).storeUint(0, 63).endCell()],
            ['Reveal, op+queryId only', beginCell().storeUint(0x11, 32).storeUint(0, 64).endCell()],
            ['Reveal, no refs', beginCell().storeUint(0x11, 32).storeUint(0, 64).storeUint(1, 256).storeUint(1, 256).storeUint(2, 16).storeUint(1, 16).storeUint(0, 64).endCell()],
            ['PlaceBid truncated', beginCell().storeUint(0x41, 32).storeUint(0, 64).endCell()],
            ['SweepCommitment truncated', beginCell().storeUint(0x27, 32).endCell()],
            ['PushTerm truncated', beginCell().storeUint(0x28, 32).storeUint(0, 64).endCell()],
            ['op with 1 ref, 32 bits', beginCell().storeUint(0x10, 32).storeRef(beginCell().endCell()).endCell()],
            ['31-bit body (no opcode)', beginCell().storeUint(0, 31).endCell()],
        ];
        for (const [label, body] of probes) {
            const before = (await s.bc.getContract(s.registrar)).balance;
            let ph: any, err = '';
            try {
                const r = await attacker.send({ to: s.registrar, value: GRAM('1'), body });
                ph = phasesAt(r, s.registrar);
            } catch (e: any) { err = String(e?.message ?? e); }
            const after = (await s.bc.getContract(s.registrar)).balance;
            console.log(`  ${padr(label, 30)} exit ${pad(ph?.exit ?? err, 8)} actionOK ${pad(String(ph?.actionSuccess), 6)} regΔ ${g(after - before)}`);
        }
        // deep-ref name cell (the TON-DNS read_domain_from_comment class)
        const deepName = (() => { let c = beginCell().endCell(); for (let i = 0; i < 400; i++) c = beginCell().storeRef(c).endCell(); return c; })();
        console.log(`  deep name cell depth ${treeStats(deepName).maxDepth}: `);
        try {
            const r: any = await s.bc.runGetMethod(s.registrar, 'emojiUnitsOf', [{ type: 'cell', cell: deepName } as any]);
            console.log(`    emojiUnitsOf -> exit ${r.exitCode} gas ${r.gasUsed} (root has 0 data bits => 0 units, refs ignored)`);
        } catch (e: any) { console.log(`    emojiUnitsOf threw ${e.message}`); }
        try {
            const r: any = await s.bc.runGetMethod(s.registrar, 'checkName', [{ type: 'cell', cell: deepName } as any, { type: 'int', value: 1n } as any]);
            console.log(`    checkName -> exit ${r.exitCode} gas ${r.gasUsed}`);
        } catch (e: any) { console.log(`    checkName threw: ${/exit_code: (-?\d+)/.exec(e.message)?.[1] ?? e.message}`); }
    });

    it('G3. masterchain: which address inputs still accept workchain -1, and what does it cost?', async () => {
        const s = await deployStack({ fund: '5000' });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const MC = (i: number) => { const h = Buffer.alloc(32); h.writeUInt32BE(0x0badbeef, 0); h.writeUInt32BE(i, 28); return new Address(-1, h); };
        console.log('\nMASTERCHAIN ADDRESS INPUTS');
        const rows: string[] = [];

        // AddResolver (R16-3 guard)
        rows.push(`  AddResolver(mc)        exit ${exitOrRefusal(await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(MC(1)) }), s.registrar)}  (expect 461)`);
        // SetPartner (R7-17 guard)
        rows.push(`  SetPartner(mc)         exit ${exitOrRefusal(await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(MC(2), 500) }), s.registrar)}  (expect 461)`);
        // SetFeeDestination — DELIBERATELY unguarded per the contract comment
        rows.push(`  SetFeeDestination(mc)  exit ${exitOrRefusal(await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setFeeDestinationBody(MC(3)) }), s.registrar)}  (documented as deliberate)`);
        // InitiateAdminTransfer to a masterchain successor
        rows.push(`  InitiateAdminTransfer(mc) exit ${exitOrRefusal(await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: initiateAdminTransferBody(MC(4)) }), s.registrar)}`);
        // SetReferrerRate to a masterchain KOL (payout is silently skipped at reveal)
        rows.push(`  SetReferrerRate(mc)    exit ${exitOrRefusal(await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setReferrerRateBody(MC(5), 3300) }), s.registrar)}`);
        console.log(rows.join('\n'));

        // Reveal with newOwner on masterchain — the NFT owner ends up off-basechain
        const buyer = await s.bc.treasury('mcbuy', { balance: GRAM('10000') });
        const nm = '\u{1F995}\u{1F996}';
        const h = regNameHash(nm), content = uriSuffixCell(nm), salt = 61n;
        await buyer.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
        s.bc.now! += 120;
        const ops = await registerOps(s.bc, s.registrar, nm);
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister', [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
        const r = await buyer.send({ to: s.registrar, value: price + ops + GRAM('1'),
            body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: MC(9), name: nm, content,
                signature: attest(h, 2, content, s.signer.secretKey, undefined, s.registrar, buyer.address) }) });
        const ia = itemAddress(ITEM_CODE(), h, s.collection);
        let owner: any = 'n/a';
        try { const d = await s.bc.runGetMethod(ia, 'get_nft_data', []); d.stackReader.readBoolean(); d.stackReader.readBigNumber(); d.stackReader.readAddress(); owner = d.stackReader.readAddressOpt()?.toString(); } catch (e: any) { owner = 'threw'; }
        console.log(`  Reveal newOwner=masterchain: exit ${exitOrRefusal(r, s.registrar)}  registry owner wc ${(await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any])).stackReader.readAddress().workChain}  item owner ${owner}`);
        console.log('  (the ITEM then refuses AskTransfer to a non-basechain newOwner with 333, and the mc owner cannot be reached by any basechain-only guard)');

        // PlaceBid from masterchain (R16V-1 guard)
        const single = '\u{1F31F}';
        const hs = regNameHash(single);
        const opsA = (await s.bc.runGetMethod(s.registrar, 'registerOpsBudget', [{ type: 'int', value: 0n } as any])).stackReader.readBigNumber();
        await s.admin.send({ to: s.registrar, value: opsA + GRAM('0.4'),
            body: startAuctionBody({ nameHash: hs, emojiCount: 1, numYears: 1, startBid: MIN_AUCTION_START_BID, duration: 21600, name: single, content: uriSuffixCell(single), signature: attest(hs, 1, uriSuffixCell(single), s.signer.secretKey, undefined, s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        const rb = await s.bc.sendMessage(internal({ from: MC(11), to: s.registrar, value: GRAM('200'), body: placeBidBody(hs) }));
        console.log(`  PlaceBid from masterchain: exit ${exitOrRefusal(rb, s.registrar)}  (expect a 461 refund)`);

        // measure the ACTUAL fwd-fee gap the guards exist for
        const d = configDict(s.bc);
        for (const id of [24, 25] as const) {
            const sl = d.get(id)!.beginParse(); sl.loadUint(8);
            console.log(`  param ${id} (${id === 24 ? 'masterchain' : 'basechain'} fwd): lump ${sl.loadUintBig(64)} bit ${sl.loadUintBig(64)} cell ${sl.loadUintBig(64)}`);
        }
    });

    it('G4. the transfer relay chain at MAX_RESOLVERS: does NOTIFY_VALUE actually fund it?', async () => {
        const s = await deployStack({ fund: '5000' });
        legacyFees(s.bc);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const resolvers: Address[] = [];
        for (let i = 1; i <= 3; i++) {
            const rd = beginCell().storeSlice(resolverStorageCell({ admin: s.admin.address, registrar: s.registrar }).beginParse()).storeUint(i, 8).endCell();
            const ra = contractAddress(0, { code: RES_CODE(), data: rd });
            await s.bc.sendMessage(internal({ from: s.admin.address, to: ra, value: GRAM('5'), body: beginCell().endCell(), stateInit: { code: RES_CODE(), data: rd } }));
            await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(ra) });
            resolvers.push(ra);
        }
        const seller = await s.bc.treasury('sell', { balance: GRAM('10000') });
        const buyer = await s.bc.treasury('buy', { balance: GRAM('10000') });
        const nm = '\u{1F41A}\u{1F41B}';
        const h = regNameHash(nm), content = uriSuffixCell(nm), salt = 71n;
        await seller.send({ to: s.registrar, value: GRAM('0.05'), body: commitBody(commitmentHash(h, salt, seller.address)) });
        s.bc.now! += 120;
        const ops = await registerOps(s.bc, s.registrar, nm);
        const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister', [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
        await seller.send({ to: s.registrar, value: price + ops, body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: seller.address, name: nm, content, signature: attest(h, 2, content, s.signer.secretKey, undefined, s.registrar, seller.address) }) });
        const ia = itemAddress(ITEM_CODE(), h, s.collection);

        console.log('\nTRANSFER RELAY at 3 resolvers, funded at the item\'s own asserted minimum (0.21 GRAM)');
        const regBefore = (await s.bc.getContract(s.registrar)).balance;
        const r = await seller.send({ to: ia, value: GRAM('0.21') + 1n,
            body: transferBody({ newOwner: buyer.address, responseDestination: seller.address, forwardTonAmount: 0n }) });
        const regAfter = (await s.bc.getContract(s.registrar)).balance;
        for (const [label, a] of [['item', ia], ['collection', s.collection], ['registrar', s.registrar]] as [string, Address][]) {
            const ph = phasesAt(r, a);
            console.log(`  ${padr(label, 12)} exit ${pad(ph?.exit, 5)} gas ${pad(ph?.gasUsed, 8)} actions ${pad(ph?.totalActions, 3)} skipped ${pad(ph?.skipped, 3)} actionOK ${ph?.actionSuccess}`);
        }
        console.log(`  registrar balance Δ across the relay: ${g(regAfter - regBefore)}  (negative = the contract subsidised the fan-out)`);
        // did every resolver actually get bound?
        let bound = 0;
        for (const ra of resolvers) {
            try {
                const rr = await s.bc.runGetMethod(ra, 'name_owner', [{ type: 'int', value: h } as any]);
                const a = rr.stackReader.readAddressOpt();
                if (a && a.equals(buyer.address)) bound++;
                console.log(`  resolver ${ra.toString().slice(0, 10)}… name_owner -> ${a?.toString().slice(0, 12) ?? 'null'} ${a && a.equals(buyer.address) ? '(BUYER ok)' : '(NOT the buyer)'}`);
            } catch (e: any) { console.log(`  resolver getter threw: ${e.message}`); }
        }
        console.log(`  resolvers correctly following the sale: ${bound}/3`);
    });
});
