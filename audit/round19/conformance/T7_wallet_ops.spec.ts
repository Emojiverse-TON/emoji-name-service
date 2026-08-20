// R19 T7 — WALLET-SHAPED OPERATIONS.
//
// Every message here is built the way the client that would send it builds it,
// with the VALUE that client attaches, transcribed from source read 2026-08-11:
//
//   Tonkeeper Web  packages/core/src/service/ton-blockchain/encoder/nft-encoder.ts
//     nftTransferBase          = toNano('0.05')
//     nftTransferForwardAmount = 1n
//     nftLinkAmount            = toNano('0.02')
//     nftRenewAmount           = toNano('0.02')
//     body: op|query_id|new_owner|response|0 bit|coins|storeMaybeRef(payload)
//
//   MyTonWallet    src/api/chains/ton/constants.ts
//     NFT_TRANSFER_AMOUNT          = 100_000_000n   (0.1 TON)
//     NFT_TRANSFER_FORWARD_AMOUNT  = 1n
//     TON_GAS.changeDns            = 15_000_000n    (0.015 TON)
//
// The value is not a detail. This item asserts
//   in.valueCoins >= forwardTonAmount + NOTIFY_VALUE(0.16) + MIN_TRANSFER_GAS(0.05)
// i.e. a 0.21 GRAM floor, and both wallets are under it.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { createHash } from 'crypto';
import {
    build19, C19, get, GRAM, g, short, dnsresolve, itemSetRecordBody, CAT_WALLET,
} from './_c19';
import { renewV2Body, decodeUriSuffix } from '../../../wrappers/EmojiRegistrarV4';

const PASS = (s: string) => console.log(`  PASS  ${s}`);
const FAIL = (s: string) => console.log(`  FAIL  ${s}`);

const TK = { transfer: toNano('0.05'), fwd: 1n, link: toNano('0.02'), renew: toNano('0.02') };
const MTW = { transfer: toNano('0.1'), fwd: 1n, changeDns: toNano('0.015') };

/** Tonkeeper's nftTransferBody, transcribed line for line. */
const tkTransfer = (newOwner: Address, response: Address, fwd: bigint, payload: Cell | null) => {
    const b = beginCell().storeUint(0x5fcc3d14, 32).storeUint(0n, 64)
        .storeAddress(newOwner).storeAddress(response)
        .storeBit(false).storeCoins(fwd);
    if (payload) b.storeBit(true).storeRef(payload); else b.storeBit(false);
    return b.endCell();
};

function itemTx(r: any, item: Address) {
    return r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(item));
}
function outs(r: any, from: Address) {
    const o: { op: number; dest: string; value: bigint; body: Cell }[] = [];
    for (const tx of r.transactions)
        for (const m of tx.outMessages.values())
            if (m.info?.type === 'internal' && m.info.src?.equals?.(from))
                o.push({ op: m.body.beginParse().remainingBits >= 32 ? m.body.beginParse().preloadUint(32) : -1,
                         dest: m.info.dest.toString(), value: m.info.value.coins, body: m.body });
    return o;
}

describe('R19 T7 — wallet-shaped operations', () => {
    let c: C19;
    beforeAll(async () => { c = await build19(); }, 900000);

    it('FIXED (R20-1) — both dominant wallets clear the transfer floor, and here is where it now sits', async () => {
        // R20-1. INVERTED. THIS TEST WAS THE LAUNCH BLOCKER AND IT IS ALSO WHY
        // THREE TESTS BELOW IT WENT RED.
        //
        // As written it asserted `exit 412` for Tonkeeper's 0.05 and
        // MyTonWallet's 0.1. When the floor came down those asserts started
        // FAILING — and because they fail AFTER the transfer they describe has
        // already succeeded, the throw left `states.minted` owned by `t7-dest`
        // for the rest of the file. Every later test in this describe then hit
        // 401 NOT_OWNER. The three "transfer with a … forward_payload" failures
        // were that, not a contract regression: each passes in isolation
        // (`vitest -t "forward_payload"`), and the record-write test's 401 print
        // is the same fixture, one step further along.
        //
        // The lesson is in the shape, not the values: an inverted assertion that
        // MUTATES SHARED STATE has to hand the state back before it throws, or
        // the round that fixes the finding cannot tell its own fix from a
        // regression. Every row below returns the item to alice.
        const item = c.states.minted.addr;
        const dest = await c.bc.treasury('t7-dest');
        const handBack = async () => {
            const nd = await get(c.bc, item, 'get_nft_data');
            const owner = ((nd.stack![3] as any).cell as Cell).beginParse().loadAddress();
            if (owner.equals(c.alice.address)) return;
            await dest.send({ to: item, value: GRAM('0.3'),
                body: tkTransfer(c.alice.address, dest.address, 0n,
                                 beginCell().storeUint(0, 1).endCell()) });
        };
        console.log('');
        const rows: [string, bigint][] = [
            ['Tonkeeper Web  nftTransferBase', TK.transfer],
            ['MyTonWallet    NFT_TRANSFER_AMOUNT', MTW.transfer],
            ['0.03 (under the new floor)', GRAM('0.03')],
            ['0.04 (the new asserted floor)', GRAM('0.04')],
            ['0.15', GRAM('0.15')],
            ['0.21 (the OLD floor)', GRAM('0.21')],
            ['0.25 (comfortable)', GRAM('0.25')],
        ];
        for (const [who, value] of rows) {
            const r = await c.alice.send({ to: item, value,
                body: tkTransfer(dest.address, c.alice.address, 1n, null) });
            const tx = itemTx(r, item);
            const exit = tx?.description?.computePhase?.exitCode;
            const nd = await get(c.bc, item, 'get_nft_data');
            const owner = ((nd.stack![3] as any).cell as Cell).beginParse().loadAddress();
            const moved = owner.equals(dest.address);
            console.log(`  ${who.padEnd(36)} ${g(value)}  exit ${String(exit).padEnd(5)} ownership moved: ${moved}`);
            await handBack();
        }
        // THE FIX, AS THE ASSERTION. Both wallets' hardcoded amounts now work.
        const r1 = await c.alice.send({ to: item, value: TK.transfer,
            body: tkTransfer(dest.address, c.alice.address, 1n, null) });
        expect(itemTx(r1, item).description.computePhase.exitCode).toBe(0);
        await handBack();
        const r2 = await c.alice.send({ to: item, value: MTW.transfer,
            body: tkTransfer(dest.address, c.alice.address, 1n, null) });
        expect(itemTx(r2, item).description.computePhase.exitCode).toBe(0);
        await handBack();
        // and the floor is still a floor — it did not become "anything goes"
        const under = await c.alice.send({ to: item, value: GRAM('0.03'),
            body: tkTransfer(dest.address, c.alice.address, 1n, null) });
        expect(itemTx(under, item).description.computePhase.exitCode).toBe(412);
        await handBack();

        // the exact practical minimum, found by scan
        let lo = GRAM('0.02'), hi = GRAM('0.06');
        while (hi - lo > 100000n) {
            const mid = (lo + hi) / 2n;
            const rr = await c.alice.send({ to: item, value: mid,
                body: tkTransfer(dest.address, c.alice.address, 1n, null) });
            const ok = itemTx(rr, item)?.description?.computePhase?.exitCode === 0;
            if (ok) { hi = mid; await handBack(); } else lo = mid;
        }
        await handBack();
        console.log(`\n  MEASURED practical minimum transfer value: ${g(hi)} GRAM (was 0.210938)`);
        console.log(`  Tonkeeper sends ${g(TK.transfer)} = ${(Number(TK.transfer) / Number(hi)).toFixed(1)}x the minimum.`);
        console.log(`  MyTonWallet sends ${g(MTW.transfer)} = ${(Number(MTW.transfer) / Number(hi)).toFixed(1)}x.`);
        expect(hi).toBeLessThan(TK.transfer);
        console.log('');
        PASS('LAUNCH BLOCKER CLEARED. The floor is forwardTonAmount + NOTIFY_VALUE(0.02) + '
           + 'MIN_TRANSFER_GAS(0.02) = 0.04 GRAM, against a reference nft-item.fc floor of '
           + 'min_tons_for_storage(0.05) + fwd_fees — so this item is now CHEAPER to move '
           + 'than the contract every wallet was calibrated against.');
        console.log('  What the 0.16 -> 0.02 NOTIFY_VALUE cut costs, stated: the multi-resolver');
        console.log('  fan-out headroom V7-1 bought. The shipping config has ZERO resolvers');
        console.log('  (registrar `resolvers: []`, preflight D-1 FAILs on resolverCount() != 0),');
        console.log('  so the fan-out being funded is a single collection hop. At three resolvers');
        console.log('  the registrar subsidises the shortfall from its own balance rather than');
        console.log('  skipping a sync — measured both ways in audit/round20/wallets/W3.');
        // ownership is back where the rest of this file expects it
        const nd = await get(c.bc, item, 'get_nft_data');
        expect(((nd.stack![3] as any).cell as Cell).beginParse().loadAddress()
            .equals(c.alice.address)).toBe(true);
    });

    it('transfer with an EMPTY forward_payload — Tonkeeper\'s storeMaybeRef(null) shape', async () => {
        const item = c.states.minted.addr;
        const to = await c.bc.treasury('t7-empty');
        // storeMaybeRef(null) writes exactly one 0 bit -> Either left$0 with 0 content.
        // TEP-62 requires >= 1 bit after forward_amount, and this is exactly 1.
        const body = tkTransfer(to.address, c.alice.address, 1n, null);
        const s = body.beginParse();
        s.loadUint(32); s.loadUintBig(64); s.loadAddress(); s.loadMaybeAddress();
        s.loadBit(); s.loadCoins();
        expect(s.remainingBits).toBe(1);
        const r = await c.alice.send({ to: item, value: GRAM('0.3'), body });
        const tx = itemTx(r, item);
        expect(tx.description.computePhase.exitCode).toBe(0);
        const notif = outs(r, item).find(o => o.op === 0x05138d91)!;
        const ns = notif.body.beginParse();
        ns.loadUint(32); ns.loadUintBig(64); ns.loadAddress();
        expect(ns.remainingBits).toBe(1);
        expect(ns.loadBit()).toBe(false);
        console.log(`  forward_amount 1 nanoton -> ownership_assigned value ${g(notif.value)}, `
                  + `payload = 1 bit (left$0, empty), decodable`);
        PASS('the exact Tonkeeper wire shape works once the value is sufficient');
        await to.send({ to: item, value: GRAM('0.3'),
            body: tkTransfer(c.alice.address, to.address, 0n, beginCell().storeUint(0, 1).endCell()) });
    });

    it('transfer with a TEXT COMMENT forward_payload', async () => {
        const item = c.states.minted.addr;
        const to = await c.bc.treasury('t7-comment');
        const comment = beginCell().storeUint(0, 32).storeStringTail('for coffee ☕').endCell();
        const r = await c.alice.send({ to: item, value: GRAM('0.3'),
            body: tkTransfer(to.address, c.alice.address, GRAM('0.02'), comment) });
        expect(itemTx(r, item).description.computePhase.exitCode).toBe(0);
        const notif = outs(r, item).find(o => o.op === 0x05138d91)!;
        const ns = notif.body.beginParse();
        ns.loadUint(32); ns.loadUintBig(64); ns.loadAddress();
        expect(ns.loadBit()).toBe(true);
        const p = ns.loadRef().beginParse();
        expect(p.loadUint(32)).toBe(0);
        const txt = p.loadStringTail();
        console.log(`  comment relayed verbatim: "${txt}" to ${short(to.address)} with ${g(notif.value)}`);
        expect(txt).toBe('for coffee ☕');
        PASS('TEP-62 §"forward_payload format": the 0x00000000 text-comment prefix survives intact');
        await to.send({ to: item, value: GRAM('0.3'),
            body: tkTransfer(c.alice.address, to.address, 0n, beginCell().storeUint(0, 1).endCell()) });
    });

    it('transfer with an UNKNOWN-OP forward_payload (a marketplace escrow instruction)', async () => {
        const item = c.states.minted.addr;
        const to = await c.bc.treasury('t7-unknownop');
        const payload = beginCell().storeUint(0x0fe0ede0, 32).storeUint(1n, 64)
            .storeCoins(GRAM('12')).storeAddress(c.alice.address).endCell();
        const r = await c.alice.send({ to: item, value: GRAM('0.35'),
            body: tkTransfer(to.address, c.alice.address, GRAM('0.05'), payload) });
        expect(itemTx(r, item).description.computePhase.exitCode).toBe(0);
        const notif = outs(r, item).find(o => o.op === 0x05138d91)!;
        const ns = notif.body.beginParse();
        ns.loadUint(32); ns.loadUintBig(64);
        const prev = ns.loadAddress();
        expect(ns.loadBit()).toBe(true);
        expect(ns.loadRef().equals(payload)).toBe(true);
        console.log(`  arbitrary 0x0fe0ede0 payload forwarded byte-identical; prev_owner ${short(prev)}`);
        PASS('a marketplace/escrow instruction rides through unmodified — the whole point of forward_payload');
        await to.send({ to: item, value: GRAM('0.3'),
            body: tkTransfer(c.alice.address, to.address, 0n, beginCell().storeUint(0, 1).endCell()) });
    });

    it('a record WRITE and a record DELETE, from the owner wallet, with our own opcode', async () => {
        const item = c.states.transferred.addr;
        const owner = c.bob;
        const rec = beginCell().storeUint(0x9fd3, 16).storeAddress(owner.address).storeUint(0, 8).endCell();
        // write
        const w = await owner.send({ to: item, value: GRAM('0.2'),
            body: itemSetRecordBody({ category: CAT_WALLET, record: rec }) });
        expect(itemTx(w, item).description.computePhase.exitCode).toBe(0);
        const on = await dnsresolve(c.bc, item, Buffer.from([0]), CAT_WALLET);
        expect(on.kind).toBe('VmStkCell');
        // what does a FIRST record cost on an item swept to the rent floor?
        // (a freshly transferred item is left at exactly ITEM_MIN_STORAGE)
        const swept = c.states.minted.addr;
        const bal = (await c.bc.getContract(swept)).balance;
        const cat = BigInt('0x' + 'a1'.padStart(64, '0'));
        const cheap = await c.alice.send({ to: swept, value: GRAM('0.015'),
            body: itemSetRecordBody({ category: cat, record: rec }) });
        const cheapExit = itemTx(cheap, swept)?.description?.computePhase?.exitCode;
        const rich = await c.alice.send({ to: swept, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: cat, record: rec }) });
        const richExit = itemTx(rich, swept)?.description?.computePhase?.exitCode;
        console.log(`  item balance ${g(bal)}; first-record write with MyTonWallet's 0.015 -> exit ${cheapExit}`);
        console.log(`  same write with 0.05 -> exit ${richExit}`);
        // R20-5. INVERTED. Both of these were 412 when this test was written: a
        // freshly transferred item sat at exactly ITEM_MIN_STORAGE and the
        // R17-10 rent assert wanted 0.05 + 0.035 per record, which neither
        // wallet's hardcoded amount can supply. The charge moved to the mint and
        // the AskTransfer reserve now carries the budget across a sale, so a
        // wallet-driven link works on a bought name at the wallet's own value.
        expect(cheapExit).toBe(0);
        expect(richExit).toBe(0);
        expect(bal).toBeGreaterThanOrEqual(GRAM('0.48'));   // R22-1, was 0.36
        // delete
        const d = await owner.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: CAT_WALLET, record: null }) });
        expect(itemTx(d, item).description.computePhase.exitCode).toBe(0);
        const off = await dnsresolve(c.bc, item, Buffer.from([0]), CAT_WALLET);
        expect(off.kind).toBe('VmStkNull');
        const rc = Number(((await get(c.bc, item, 'get_records')).stack![0] as any).value);
        expect(rc).toBe(0);
        PASS('write then delete both clean; delete needs no rent and returns the category slot');
        PASS('and the write lands at MyTonWallet\'s TON_GAS.changeDns (0.015) on a transferred '
           + 'item, because the R17-10 rent is prepaid at the mint (ITEM_FULL_RENT 0.48) and '
           + 'carried across the sale by AskTransfer\'s reserve rather than swept back to the '
           + 'seller. An item the mint did NOT fund still answers 412 — see '
           + 'audit/round20/item/M1_mint_funding_and_rent.spec.ts.');
    });

    it('a RENEWAL — where it goes, and what a wallet would have to know', async () => {
        const h = c.states.expired.hash;
        const before = Number((await c.bc.runGetMethod(c.s.registrar, 'expiryOf',
            [{ type: 'int', value: h } as any])).stackReader.readBigNumber());
        const price = (await c.bc.runGetMethod(c.s.registrar, 'priceRenew',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any])).stackReader.readBigNumber();
        const r = await c.alice.send({ to: c.s.registrar, value: price + GRAM('0.5'),
            body: renewV2Body({ nameHash: h, numYears: 1 }) });
        const rtx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(c.s.registrar));
        const after = Number((await c.bc.runGetMethod(c.s.registrar, 'expiryOf',
            [{ type: 'int', value: h } as any])).stackReader.readBigNumber());
        const nr = await get(c.bc, c.states.expired.addr, 'get_name_record');
        console.log(`  RenewName exit ${rtx.description.computePhase.exitCode}, price ${g(price)}`);
        console.log(`  registrar expiry ${before} -> ${after} (+${after - before}s)`);
        console.log(`  item expiry now ${Number((nr.stack![0] as any).value)}, inGrace ${Number((nr.stack![2] as any).value)}`);
        expect(after).toBeGreaterThan(before);
        PASS('renewal works and propagates registrar -> collection -> item');
        // R20-4. THE DECISION, MEASURED HERE RATHER THAN ASSERTED AWAY.
        //
        // Renewal is still a REGISTRAR op and every wallet's renew button still
        // aims `change_dns_record` (key 0, no ref) at the ITEM. What changed is
        // the item's answer: 477 ERR_RENEW_AT_REGISTRAR, a code that means one
        // thing only, instead of exit-0-and-nothing-happened.
        const renewBody = beginCell().storeUint(0x4eb1f0f9, 32).storeUint(1n, 64)
            .storeUint(0, 256).endCell();
        const rr = await c.alice.send({ to: c.states.minted.addr, value: TK.renew, body: renewBody });
        const rex = itemTx(rr, c.states.minted.addr)?.description?.computePhase?.exitCode;
        // R26-4. THE DECISION IS UNCHANGED; THE DELIVERY MOVED — and the reason is
        // the sentence below about "100% of real renew clicks". If every real
        // click lands on this arm, how it returns the money is not a detail.
        //
        //     pre-R26, throw:        bounceable 0.019764 back · NON-bounceable 0.000000
        //     R26, rejectAndRefund:  both return the attachment
        //
        // R8-12 measured a real wallet stripping the bounce bit, and R17-35 — the
        // rule the item applies to four other arms — says a refusal to a
        // WALLET-ORIGINATED message must be `rejectAndRefund` for exactly that
        // reason. This was the most predictable wallet-originated refusal in the
        // contract and the one that kept the throw. The refusal is no less
        // legible: 477 now rides in a RejectedRefund body, which is the shape the
        // registrar has used for every refusal since R10-1.
        const rejBody = rr.transactions
            .flatMap((t: any) => [...t.outMessages.values()])
            .find((m: any) => m.info?.type === 'internal'
                && m.info.src?.equals?.(c.states.minted.addr)
                && m.body.beginParse().preloadUint(32) === 0x7e3a11c5);
        const rs = rejBody!.body.beginParse(); rs.loadUint(32); rs.loadUint(64);
        const reason = rs.loadUint(32);
        console.log(`\n  Tonkeeper's renew button, at the ITEM, at nftRenewAmount ${g(TK.renew)}: `
                  + `exit ${rex}, RejectedRefund reason ${reason}`);
        expect(rex).toBe(0);
        expect(reason).toBe(477);
        FAIL('renewal is NOT reachable from a wallet, and this is the shipped decision rather '
           + 'than an open gap. Option (a) — an item-side key==0 arm relaying up to the '
           + 'registrar — was refused on measurement: the value that arrives is the wallet\'s '
           + 'hardcoded 0.02 against a 0.75 GRAM floor, so 100% of real renew clicks would '
           + 'travel four hops to be refunded, and tonapi\'s bath/dns.go renders exactly this '
           + 'body shape as a "Domain Renew" action — so the holder would see the word '
           + '"renewed" in the one surface they check, for a term that did not move. '
           + 'A LEGIBLE REFUSAL beats a four-hop refund that lies on the way past.');
        console.log('  Also: the price depends on emojiCount, which a wallet cannot know without');
        console.log('  calling emojiCountOf(nameHash) and then priceRenew(count, years) — two');
        console.log('  registrar get-methods no generic wallet will ever call. That is the second');
        console.log('  reason a relay could not have been honest: the item cannot price the op.');
    });

    it('"WHAT DO I OWN" — can a wallet list a holder\'s names from get-methods alone?', async () => {
        console.log('');
        console.log('  Enumeration primitives available on chain:');
        const total = Number(((await get(c.bc, c.s.registrar, 'totalNames')).stack![0] as any).value);
        console.log(`    registrar.totalNames()            -> ${total}   (a COUNT, not a list)`);
        console.log('    registrar.ownerOf(nameHash)       -> needs the hash you are trying to find');
        console.log('    collection.get_nft_address_by_index(hash) -> needs the hash');
        console.log('    item.get_nft_data()               -> needs the address');
        const gd = await get(c.bc, c.states.minted.addr, 'get_domain');
        const gfd = await get(c.bc, c.states.minted.addr, 'get_full_domain');
        console.log(`    item.get_domain()                 -> ${gd.ok ? 'present' : 'ABSENT (' + gd.error + ')'}`);
        console.log(`    item.get_full_domain()            -> ${gfd.ok ? 'present' : 'ABSENT (' + gfd.error + ')'}`);
        // R20-7. INVERTED: both are served now. They do not answer "what do I
        // own" — nothing on chain does, and TEP-62 says so — but they close the
        // OTHER direction, address -> name, which is what MyTonWallet's
        // verifyTonDnsLinkedAddress needs and what the metadata URI could not
        // supply for a repaired orphan.
        expect(gd.ok).toBe(true);
        expect(gfd.ok).toBe(true);
        console.log('');
        console.log('  Answer: NO. There is no owner index and no name enumeration, so listing a');
        console.log('  holder\'s names requires an INDEXER (tonapi /v2/accounts/{id}/nfts filtered');
        console.log('  by collection). That is normal and conformant — TEP-62 §"Unresolved');
        console.log('  questions" says so explicitly — but it makes tonapi indexing a hard');
        console.log('  dependency of the product, not an enhancement.');
        console.log('');
        // recovering the NAME from an item, which IS possible
        const nd = await get(c.bc, c.states.minted.addr, 'get_nft_data');
        const content = (nd.stack![4] as any).cell as Cell;
        const suffix = content.beginParse().loadBuffer(content.bits.length / 8).toString('ascii');
        console.log(`  Recovering the name from the TEP-64 suffix: individual_content = "${suffix}"`);
        console.log(`  ...which since R20-6 is PERCENT-ENCODED ASCII, so it needs decoding first:`);
        console.log(`     decodeUriSuffix(...) = "${decodeUriSuffix(suffix)}"`);
        expect(decodeUriSuffix(suffix)).toBe(c.states.minted.name);
        PASS('item -> name is recoverable from the TEP-64 suffix — with a percent-decoder, and '
           + 'only when the item has a suffix at all');
        const ndA = await get(c.bc, c.states.adopted.addr, 'get_nft_data');
        const cA = (ndA.stack![4] as any).cell as Cell;
        console.log(`  ...except on an AdoptItem-repaired item, whose content is ${cA.bits.length} bits: "${''}"`);
        expect(cA.bits.length).toBe(0);
        // and get_domain, which is stored rather than derived, gives a reader
        // something the URI cannot: a name CHECKABLE against the item's index.
        const dom = ((gd.stack![0] as any).cell as Cell).beginParse();
        const label = dom.loadBuffer(dom.remainingBits / 8);
        const digest = createHash('sha256').update(label).digest('hex');
        console.log(`  item.get_domain() = "${label.toString('utf8')}" and `
                  + `sha256(it) == index: ${BigInt('0x' + digest) === c.states.minted.hash}`);
        expect(BigInt('0x' + digest)).toBe(c.states.minted.hash);
        PASS('R20-7: address -> name is served by `get_domain` (the .ton reference shape, a bare '
           + 'UTF-8 slice) and `get_full_domain` (the telemint shape, TEP-81 internal form). '
           + 'The suffix is no longer the only route, which matters because R20-6 made it '
           + 'percent-encoded.');
        FAIL('RESIDUAL, unchanged: an AdoptItem-repaired orphan still has neither, because the '
           + 'registry stores sha256(name) and not the name, so a permissionless repair has no '
           + 'truthful source. The collection\'s admin Mint supplies both afterwards.');
    });

    it('DEEP LINKS / QR — does anything in the contract constrain them?', async () => {
        // ton://transfer/<addr>?amount=<nano>&bin=<base64url body>  (TON Connect / tonkeeper)
        const item = c.states.minted.addr;
        const body = itemSetRecordBody({ category: CAT_WALLET,
            record: beginCell().storeUint(0x9fd3, 16).storeAddress(c.alice.address).storeUint(0, 8).endCell() });
        const bin = body.toBoc({ idx: false }).toString('base64');
        const binUrl = bin.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        const link = `ton://transfer/${item.toString({ urlSafe: true, bounceable: true })}`
                   + `?amount=200000000&bin=${binUrl}`;
        console.log(`  body BOC: ${body.toBoc().length} bytes -> ${bin.length} base64 chars`);
        console.log(`  deep link length: ${link.length} chars`);
        console.log(`  ${link.slice(0, 110)}…`);
        // QR: version 40 alphanumeric caps at 4296 chars; byte mode at 2953.
        expect(link.length).toBeLessThan(2953);
        PASS(`the largest routine body (SetRecord, 353 bits + 1 ref) fits a QR comfortably `
           + `(${link.length} of 2953 byte-mode chars)`);
        // the transfer body with a big forward payload is the other end
        const bigPayload = beginCell().storeUint(0, 32).storeStringTail('x'.repeat(400)).endCell();
        const tbody = tkTransfer(c.alice.address, c.alice.address, GRAM('0.05'), bigPayload);
        const tlink = `ton://transfer/${item.toString({ urlSafe: true })}?amount=300000000&bin=`
                    + tbody.toBoc().toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        console.log(`  a transfer carrying a 400-char comment: ${tlink.length} chars — still fine`);
        expect(tlink.length).toBeLessThan(2953);
        console.log('');
        console.log('  The contract constrains deep links in exactly two ways, both value-side:');
        console.log('   1. amount= must be >= 0.21 GRAM for a transfer, or the link produces a 412.');
        console.log('      A generic "scan to transfer" QR generated by a wallet will be wrong.');
        console.log('   2. amount= must satisfy the rent assert for a record write on a floor-funded');
        console.log('      item (>= ~0.035 above the floor per NEW category).');
        console.log('  Nothing in the BODY shapes is a problem: no oversized cells, no ragged');
        console.log('  slices, nothing that needs a non-standard encoder.');
        FAIL('a `ton://` deep link that omits `amount` (or uses a wallet default) fails. Any '
           + 'link we publish must set amount explicitly, and third-party generators will not.');
    });
});
