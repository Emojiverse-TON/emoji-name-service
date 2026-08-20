import { announceMinterBody } from '../wrappers/EmojiNft';
// R17 REFUTATION PASS — CANDIDATES 2 and 3.
//
// C2  "SetNftCollection(registrar) is silent, self-locking and unrecoverable"
// C3  "refundAndStop is self-amplifying: 317 transactions per GRAM"
//
// They share one mechanism (`RejectedRefund` 0x7e3a11c5 is not a member of the
// registrar's `IncomingMessage` union) so they are measured in one file.
// Re-derived from contracts/emoji_registrar_v4.tolk:1663 / :3929 / :2951.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    deployStack, GRAM, YEAR, legacyFees, Labels, printSends, phases, num, bal, accType,
    register, wire, itemAddress, ITEM_CODE, regOwner, exitOrRefusal, registerOps, attest,
    sigUntil, ATT_PURPOSE, regNameHash, uriSuffixCell, setNftCollectionBody, adoptItemBody,
    pushTermBody, ADOPT_ITEM_MIN_VALUE, PUSH_TERM_MIN_VALUE, adminImportBody, addResolverBody,
    commitBody, commitmentHash, revealBody,
} from '../bounce/_r17';

const NAME  = '\u{1F680}\u{1F319}';
const NAME2 = '\u{1F680}\u{1F41B}';
const short = (a: any) => (a ? a.toString().slice(0, 10) + '…' : 'null');

/** the three OUTBOUND-ONLY opcodes the registrar can emit but not parse */
const OUT_ONLY = {
    RejectedRefund: 0x7e3a11c5,
    OutbidNotification: 0x557cea20,
    SweepBounty: 0x5be3a077,
    MintFwd: 0x1f04537a,
    SyncNameOwnerFwd: 0xb2033a58,
};

const txCount = (r: any) => r.transactions.length;

describe('C2/C3 — self-pointed collection and the RejectedRefund loop', () => {

    it('C2-1 — SetNftCollection has no zero / workchain / self check', async () => {
        const s = await deployStack();
        const probes: [string, Address][] = [
            ['self (the registrar)', s.registrar],
            ['masterchain (wc -1)', new Address(-1, s.collection.hash)],
            ['wc 5 (unroutable)', new Address(5, s.collection.hash)],
            ['zero hash, wc 0', new Address(0, Buffer.alloc(32, 0))],
        ];
        for (const [label, addr] of probes) {
            const st = await deployStack();       // fresh registrar per probe
            const r = await st.admin.send({ to: st.registrar, value: GRAM('0.2'),
                body: setNftCollectionBody(addr) });
            const got = (await st.bc.runGetMethod(st.registrar, 'nftCollection', []))
                .stackReader.readAddressOpt();
            console.log(`  SetNftCollection(${label.padEnd(22)}) exit ${exitOrRefusal(r, st.registrar)}  ` +
                `nftCollection() -> ${short(got)}`);
            expect(exitOrRefusal(r, st.registrar)).toBe(0);
        }
        // addr_none as the destination: the struct field is `address`, not `address?`.
        const none = beginCell().storeUint(0x0000000a, 32).storeUint(0, 64).storeAddress(null).endCell();
        const rn = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: none });
        console.log(`  SetNftCollection(addr_none)              exit ${exitOrRefusal(rn, s.registrar)}   ` +
            `nftCollection() -> ${short((await s.bc.runGetMethod(s.registrar, 'nftCollection', [])).stackReader.readAddressOpt())}`);
    });

    it('C2-2 — a registration against a self-pointed collection: the loop, the money, the state', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        const L = new Labels().add(s.registrar, 'REGISTRAR').add(buyer.address, 'buyer');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.registrar) });

        const regBefore = await bal(s.bc, s.registrar);
        const buyBefore = await bal(s.bc, buyer.address);
        const { h, r } = await register(s, NAME, 2, buyer);
        const regAfter = await bal(s.bc, s.registrar);
        const spent = buyBefore - (await bal(s.bc, buyer.address));

        const selfTx = r.transactions.filter((t: any) =>
            t.address?.toString(16).padStart(64, '0') === s.registrar.hash.toString('hex'));
        const ops = selfTx.map((t: any) => {
            const b = t.inMessage?.body?.beginParse?.();
            return b && b.remainingBits >= 32 ? '0x' + b.preloadUint(32).toString(16).padStart(8, '0') : '(none)';
        });
        const hist: Record<string, number> = {};
        for (const o of ops) hist[o] = (hist[o] ?? 0) + 1;
        console.log(`\n  transactions in the Reveal: ${txCount(r)}   registrar-side: ${selfTx.length}`);
        console.log(`  opcode histogram at the registrar: ${JSON.stringify(hist)}`);
        console.log(`  buyer spent ${(Number(spent) / 1e9).toFixed(9)} GRAM`);
        console.log(`  registrar balance ${(Number(regBefore) / 1e9).toFixed(6)} -> ${(Number(regAfter) / 1e9).toFixed(6)} ` +
            `(delta ${(Number(regAfter - regBefore) / 1e9).toFixed(9)})`);
        console.log(`  totalNames=${await num(s.bc, s.registrar, 'totalNames')}  ` +
            `isRegistered=${await num(s.bc, s.registrar, 'isRegistered', [h])}  ` +
            `item account=${await accType(s.bc, itemAddress(ITEM_CODE(), h, s.collection))}`);
        expect(hist['0x7e3a11c5']).toBeGreaterThan(1);         // the loop is real
        expect(await num(s.bc, s.registrar, 'totalNames')).toBe(1n);

        // ---- repair
        const fix = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        console.log(`\n  SetNftCollection(real) to repair: exit ${exitOrRefusal(fix, s.registrar)} ` +
            `(405 = ERR_NAME_TAKEN; totalNames is monotone, so this NEVER reopens)`);
        expect(exitOrRefusal(fix, s.registrar)).toBe(405);

        const ad = await buyer.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.15'),
            body: adoptItemBody(h) });
        const pt = await buyer.send({ to: s.registrar, value: PUSH_TERM_MIN_VALUE + GRAM('0.15'),
            body: pushTermBody(h) });
        console.log(`  AdoptItem: ${txCount(ad)} transactions   PushTerm: ${txCount(pt)} transactions ` +
            `(both re-enter the loop; nothing is repaired)`);
        expect(await accType(s.bc, itemAddress(ITEM_CODE(), h, s.collection))).not.toBe('active');

        // ---- is AdminImport an escape? it does not touch cfg.nftCollection.
        const h2 = regNameHash(NAME2), c2 = uriSuffixCell(NAME2), until = sigUntil(s.bc);
        const imp = await s.admin.send({ to: s.registrar, value: GRAM('2'),
            body: adminImportBody({ nameHash: h2, owner: buyer.address, emojiCount: 2,
                expiresAt: s.bc.now! + YEAR, content: c2, name: NAME2, sigValidUntil: until,
                signature: attest(h2, 2, c2, s.signer.secretKey, until, s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport) }) });
        console.log(`  AdminImport into the SAME registrar: exit ${exitOrRefusal(imp, s.registrar)}, ` +
            `${txCount(imp)} transactions, nftCollection() still ` +
            `${short((await s.bc.runGetMethod(s.registrar, 'nftCollection', [])).stackReader.readAddressOpt())}`);
        console.log(`  => AdminImport is an escape only into a FRESH registrar (new address, new` +
            ` item addresses); it cannot heal this one.`);
    });

    it('C3-1 — who can drive the loop? external RejectedRefund vs registrar-to-self', async () => {
        const s = await deployStack();
        legacyFees(s.bc);
        const mal = await s.bc.treasury('mallory');
        const body = (op: number) => beginCell().storeUint(op, 32).storeUint(0, 64)
            .storeUint(465, 32).endCell();

        for (const [name, op] of Object.entries(OUT_ONLY)) {
            const r = await mal.send({ to: s.registrar, value: GRAM('1'), body: body(op) });
            const regTx = r.transactions.filter((t: any) =>
                t.address?.toString(16).padStart(64, '0') === s.registrar.hash.toString('hex'));
            console.log(`  EXTERNAL ${name.padEnd(19)} 0x${op.toString(16)}: ${txCount(r)} transactions, ` +
                `registrar-side ${regTx.length}, exit ${exitOrRefusal(r, s.registrar)}`);
            expect(txCount(r)).toBeLessThan(6);          // no amplification from outside
        }

        console.log(`\n  now the SAME body, but sent registrar -> registrar (only an admin` +
            ` misconfiguration puts the registrar in the sender slot):`);
        for (const v of ['0.01', '0.05', '0.2', '1']) {
            const st = await deployStack();
            legacyFees(st.bc);
            const before = await bal(st.bc, st.registrar);
            const r = await st.bc.sendMessage(internal({
                from: st.registrar, to: st.registrar, value: GRAM(v), bounce: true,
                body: beginCell().storeUint(OUT_ONLY.RejectedRefund, 32).storeUint(0, 64)
                    .storeUint(465, 32).endCell(),
            }));
            const after = await bal(st.bc, st.registrar);
            console.log(`    ${v.padStart(5)} GRAM injected -> ${String(txCount(r)).padStart(4)} transactions,` +
                ` registrar balance delta ${(Number(after - before) / 1e9).toFixed(9)} GRAM`);
        }
        console.log(`  (the injected value is NOT the registrar's own here — internal() credits it —` +
            `\n   so the delta shown is "how much of the injected value survived", i.e. ~0 = all burned)`);
    });

    it('C3-2 — is the registrar the only self-sender? enumerate the outbound legs', async () => {
        // Every registrar->X leg with a BODY. If X == registrar, the leg's opcode is
        // unparseable and the else arm answers with a RejectedRefund that is itself
        // unparseable. Legs with NO body land on the `< 32 bits` top-up return.
        const legs = [
            ['sendMint            -> cfg.nftCollection', 'MintFwd 0x1f04537a', 'SetNftCollection', 'YES — body'],
            ['UpdateExpiryReqFwd  -> cfg.nftCollection', '0x3c81aa02',         'SetNftCollection', 'YES — body'],
            ['syncAllResolvers    -> each resolver',     '0xb2033a58',         'AddResolver',      'YES — body'],
            ['refundAndStop       -> in.senderAddress',  'RejectedRefund',     '(the loop itself)','YES — body'],
            ['OutbidNotification  -> outbid bidder',     '0x557cea20',         'PlaceBid',         'YES — body'],
            ['SweepBounty         -> sweeper',           '0x5be3a077',         'SweepCommitment',  'YES — body'],
            ['WithdrawFees        -> cfg.feeDestination','(no body)',          'SetFeeDestination','no  — top-up'],
            ['payPartner          -> each partner',      '(no body)',          'SetPartner',       'no  — top-up'],
            ['refundExcess        -> payer',             '(no body)',          '-',                'no  — top-up'],
        ];
        console.log('\n  leg                                       body                admin lever         loops?');
        for (const [a, b, c, d] of legs)
            console.log(`  ${a.padEnd(41)} ${b.padEnd(19)} ${c.padEnd(19)} ${d}`);

        // Prove the AddResolver(self) variant, the one that is NOT candidate 2.
        const s = await deployStack();
        legacyFees(s.bc);
        const buyer = await s.bc.treasury('buyer');
        await wire(s);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.registrar) });
        const { h, r } = await register(s, NAME, 2, buyer);
        const selfTx = r.transactions.filter((t: any) =>
            t.address?.toString(16).padStart(64, '0') === s.registrar.hash.toString('hex'));
        console.log(`\n  AddResolver(self) + one registration: ${txCount(r)} transactions, ` +
            `${selfTx.length} at the registrar, item ` +
            `${await accType(s.bc, itemAddress(ITEM_CODE(), h, s.collection))}, ` +
            `registered=${await num(s.bc, s.registrar, 'isRegistered', [h])}`);
        console.log(`  => the SAME loop, from a DIFFERENT admin lever — and here the name is issued` +
            `\n     normally, so the loop is pure gas burn rather than a lost sale.`);
    });

    it('C3-3 — does the burn come out of the registrar\'s float, or only the injected value?', async () => {
        // The distinction that decides whether C3 is a griefing vector or noise.
        const s = await deployStack();
        legacyFees(s.bc);
        const mal = await s.bc.treasury('mallory');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.registrar) });
        const before = await bal(s.bc, s.registrar);
        // Mallory pays for the whole thing: a PushTerm on a non-existent name refunds
        // to Mallory (one hop, no loop). A real trigger needs a registrar->self body.
        const r = await mal.send({ to: s.registrar, value: GRAM('1'), body: pushTermBody(regNameHash(NAME)) });
        const after = await bal(s.bc, s.registrar);
        console.log(`\n  attacker-funded op on a self-pointed registrar: ${txCount(r)} transactions, ` +
            `registrar delta ${(Number(after - before) / 1e9).toFixed(9)} GRAM`);
        console.log(`  (mode 64 CARRY_ALL_REMAINING_MESSAGE_VALUE means each hop spends the MESSAGE's`);
        console.log(`   value, so the loop consumes whatever was pushed in and then dies.)`);
    });
});
