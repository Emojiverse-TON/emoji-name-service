// R19 T8 — the marketplace path, and the consolidated conformance matrix.
//
// GetGems' fix-price sale v3 is the contract that actually moves most TON NFTs.
// Transcribed from getgems-io/nft-contracts/packages/contracts/sources/
// nft-fixprice-sale-v3.fc, read 2026-08-11:
//
//   int min_gas_amount() asm "1000000000 PUSHINT";        // 1 TON
//   throw_unless(450, msg_value >= full_price + min_gas_amount());
//   ... op::transfer, new_owner = buyer, response = buyer,
//       .store_coins(30000000)   // forward 0.03 TON
//       .store_int(0, 1);        // empty forward_payload — exactly 1 bit
//   send_raw_message(nft_msg, 128);                       // carry all remaining
//   ... cancel path: throw_unless(457, msg_value >= min_gas_amount());
//       transfer with forward 0, empty payload, mode 64
//
// ===========================================================================
// R29 CORRECTION — THIS FILE READ THE WRONG CONTRACT, AND EVERY LATER ROUND
// INHERITED THE 1.0 FIGURE FROM HERE.
// ===========================================================================
// `nft-fixprice-sale-v3.fc` is filed under **"Deprecated sale contracts"** in
// getgems-io/nft-contracts' own readme.md. The two that readme lists as actual —
// `nft-fixprice-sale-v3r3` and `-v4r1` — both use `min_gas_amount = 0.1 TON`, so
// 1 TON has never been a leg our item could see in production.
//
// R29/GG-1 re-measured every leg against those contracts' hash-verified
// production bytecode (v3r3 24221FA5…CFA1EB4D, v4r1 6B95A641…FB1FEB86):
//
//   v3r3 buy 0.098933   v3r3 cancel 0.149257   v4r1 buy 0.148562
//   auction v3r3 settle 0.252130 / no-bid 0.248811
//
// The BODIES below are still right — v3r3 emits the same transfer shape — so
// this file's conformance conclusions stand. What does NOT stand is the
// clearance argument that used to be here ("~1 GRAM attached, clears our 0.21
// floor comfortably"). The real margin over the 0.070 this buy body needs is
// 0.028933, and on a storage-starved item it goes negative (R29/GG-7). The rows
// below still send 1 GRAM because they are R19's transcript and a transcript is
// not edited; the re-measurement at the real numbers is R29/GG-1..GG-7.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { build19, C19, get, GRAM, g, short, dnsresolve, internalName } from './_c19';

/** Tonkeeper Web nft-encoder.ts `nftTransferBase`. */
const TK_TRANSFER = GRAM('0.05');

const PASS = (s: string) => console.log(`  PASS  ${s}`);
const FAIL = (s: string) => console.log(`  FAIL  ${s}`);

/** GetGems nft-fixprice-sale-v3's purchase-path transfer body, byte for byte. */
const getgemsBuyTransfer = (buyer: Address) => beginCell()
    .storeUint(0x5fcc3d14, 32).storeUint(0n, 64)
    .storeAddress(buyer).storeAddress(buyer)
    .storeBit(false)
    .storeCoins(30000000n)      // 0.03 TON forward
    .storeBit(false)            // store_int(0,1) — empty forward_payload, 1 bit
    .endCell();

/** GetGems' cancel-path transfer body. */
const getgemsCancelTransfer = (seller: Address) => beginCell()
    .storeUint(0x5fcc3d14, 32).storeUint(0n, 64)
    .storeAddress(seller).storeAddress(seller)
    .storeBit(false).storeCoins(0n).storeBit(false)
    .endCell();

function itemTx(r: any, item: Address) {
    return r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(item));
}

describe('R19 T8 — marketplace path + matrix', () => {
    let c: C19;
    beforeAll(async () => { c = await build19(); }, 900000);

    it('GetGems fix-price sale v3: list, buy, cancel — all three at the values that contract sends', async () => {
        const item = c.states.minted.addr;
        const sale = await c.bc.treasury('gg-sale');       // stands in for the sale contract
        const buyer = await c.bc.treasury('gg-buyer');
        console.log('');

        // 1) seller lists: transfer NFT -> sale contract. This leg is sent by the
        //    SELLER'S WALLET, so it carries the wallet's amount, not GetGems'.
        //
        //    R20-1. INVERTED, and this test showed the same fixture hazard T7's
        //    BLOCKER did: the cheap listing now SUCCEEDS, so the follow-on
        //    `list at 0.25` was sent by alice on an item she no longer owned
        //    (401). The listing leg is asserted first, and the item is only
        //    moved once.
        const listCheap = await c.alice.send({ to: item, value: TK_TRANSFER,
            body: getgemsCancelTransfer(sale.address) });
        const cheapExit = itemTx(listCheap, item).description.computePhase.exitCode;
        console.log(`  list at Tonkeeper's 0.05 -> exit ${cheapExit}`);
        expect(cheapExit).toBe(0);
        // hand it back and re-list at a comfortable value, so the buy leg below
        // runs from a known state
        await sale.send({ to: item, value: GRAM('0.3'),
            body: getgemsCancelTransfer(c.alice.address) });
        const list = await c.alice.send({ to: item, value: GRAM('0.25'),
            body: getgemsCancelTransfer(sale.address) });
        console.log(`  list at 0.25             -> exit ${itemTx(list, item).description.computePhase.exitCode}`);
        expect(itemTx(list, item).description.computePhase.exitCode).toBe(0);

        // 2) buy: the SALE CONTRACT sends the transfer with mode 128, ~1 GRAM
        const buy = await sale.send({ to: item, value: GRAM('1'), body: getgemsBuyTransfer(buyer.address) });
        const btx = itemTx(buy, item);
        console.log(`  buy at the sale contract's ~1 GRAM -> exit ${btx.description.computePhase.exitCode}`);
        expect(btx.description.computePhase.exitCode).toBe(0);
        const nd = await get(c.bc, item, 'get_nft_data');
        expect(((nd.stack![3] as any).cell as Cell).beginParse().loadAddress().equals(buyer.address)).toBe(true);

        // 3) cancel path from a fresh listing
        const list2 = await buyer.send({ to: item, value: GRAM('0.25'), body: getgemsCancelTransfer(sale.address) });
        expect(itemTx(list2, item).description.computePhase.exitCode).toBe(0);
        const cancel = await sale.send({ to: item, value: GRAM('1'), body: getgemsCancelTransfer(buyer.address) });
        console.log(`  cancel at the deprecated-v3 1 GRAM -> exit ${itemTx(cancel, item).description.computePhase.exitCode}`);
        expect(itemTx(cancel, item).description.computePhase.exitCode).toBe(0);

        PASS('both legs clear the floor at the 1 GRAM this file transcribed from the '
           + 'DEPRECATED v3. R29/GG-1 re-ran them against v3r3/v4r1 production bytecode '
           + '(buy delivers 0.098933, cancel 0.149257): still exit 0, but the margin over '
           + 'the 0.070 this body needs is 0.028933, not 0.93.');
        PASS('and so does the LISTING leg, which is sent by the seller\'s WALLET at the '
           + 'wallet\'s own amount. R20-1 took the floor from 0.21 to 0.04, so a seller can '
           + 'list from Tonkeeper (0.05) or MyTonWallet (0.1). This was the same blocker as '
           + 'T7, one step earlier in the funnel, and it is closed at the same place.');
    });

    it('a name that LAPSES while held by a marketplace escrow', async () => {
        // The escrow is a contract; it cannot renew (renewal is a registrar op) and
        // it cannot release the name once grace ends.
        const item = c.states.ingrace.addr;
        const sale = await c.bc.treasury('gg-sale2');
        const list = await c.alice.send({ to: item, value: GRAM('0.25'),
            body: getgemsCancelTransfer(sale.address) });
        expect(itemTx(list, item).description.computePhase.exitCode).toBe(0);
        const nr = await get(c.bc, item, 'get_name_record');
        const expiry = Number((nr.stack![0] as any).value);
        const save = c.bc.now!;
        c.bc.now = expiry + 7776000 + 60;      // past grace
        const rel = await sale.send({ to: item, value: GRAM('1'),
            body: getgemsCancelTransfer(c.alice.address) });
        const e = itemTx(rel, item).description.computePhase.exitCode;
        console.log(`  escrow holds the name; grace ends; release -> exit ${e}`);
        expect(e).toBe(410);
        c.bc.now = save + 1;
        FAIL('a marketplace escrow holding a name across its expiry+grace boundary CANNOT '
           + 'release it (410). The seller\'s asset is frozen inside the sale contract until '
           + 'someone renews — and RenewName goes to the REGISTRAR, which will renew it for '
           + 'anyone who pays, so the recovery exists but nothing in any marketplace UI will '
           + 'ever suggest it. TEP-62 sanctions only two transfer refusals; this is a third.');
    });

    it('THE CONFORMANCE MATRIX', () => {
        const M: [string, string, string, string][] = [
            // standard, requirement, verdict, evidence
            ['TEP-62', 'item: transfer#5fcc3d14 exact opcode + body', 'PASS', 'T1: byte-parsed body accepted, owner rebound'],
            ['TEP-62', 'item: reject when not from current owner', 'PASS', 'T1: exit 401, same code as nft-item.fc'],
            ['TEP-62', 'item: reject when not enough coins', 'PASS', 'T1: exit 412'],
            ['TEP-62', 'item: excesses >= in_value - fwd - max_tx_gas_price', 'PASS (R20-2)', 'T1: NOTIFY_MAX 0.4 -> 0.39; slack >= 0 at every value (was -0.000796)'],
            ['TEP-62', 'item: ownership_assigned#05138d91 exact body', 'PASS', 'T1: op/query_id/prev_owner/payload byte-identical'],
            ['TEP-62', 'item: no notification when forward_amount == 0', 'PASS', 'T1'],
            ['TEP-62', 'item: excesses#d53276db exact body', 'PASS', 'T1: 96-bit body, query_id echoed'],
            ['TEP-62', 'item: no excesses when response_destination addr_none', 'PASS', 'T1: matches need_response'],
            ['TEP-62', 'item: custom_payload:(Maybe ^Cell) accepted', 'PASS', 'T1'],
            ['TEP-62', 'item: forward_payload Either BOTH arms', 'PASS', 'T1: left$0 and right$1 echoed verbatim'],
            ['TEP-62', 'item: get_static_data#2fcb26a2 -> 0x8b771735, mode 64', 'PASS', 'T1: +2 IGNORE_ERRORS added, benign'],
            ['TEP-62', 'item: get_nft_data 5-slot tuple, no TVM null', 'PASS', 'T4: 9/9 states'],
            ['TEP-62', 'item: unknown op', 'DEVIATION', 'T1: 0x7e3a11c5 refund at exit 0 instead of throw(0xffff)'],
            ['TEP-62', 'item: refusals beyond the two TEP-62 lists', 'DEVIATION', 'T1: 403 reserved, 410 expired, 405 uninit, 423 nonce-0, 333 masterchain'],
            ['TEP-62', 'collection: get_collection_data 3 slots', 'PASS', 'T2/T4: next_item_index -1, non-null owner'],
            ['TEP-62', 'collection: get_nft_address_by_index', 'PASS', 'T2: round-trips on 9/9 + an unminted index'],
            ['TEP-62', 'collection: get_nft_content', 'PASS', 'T2: identical to nft-collection.fc'],
            ['TEP-64', 'offchain 0x01 tag + snake, prefix dropped in refs', 'PASS', 'T2: tag 0x01, 2 cells, ref[0] == individual'],
            ['TEP-64', 'every cell a whole number of bytes', 'PASS', 'T2: 0 ragged cells across all 9 states'],
            ['TEP-64', '"The URI is encoded as ASCII"', 'PASS (R20-6)', 'T2/U1: 0 of 1,990 corpus names carry a byte >= 0x80; suffix is a <=3-cell snake chain'],
            ['TEP-64', 'commonContent ends in "/"', 'PASS', 'T2: probe returns .../item/XYZ'],
            ['TEP-66', 'collection: royalty_params() (num, den, dest), num<den', 'PASS', 'T2: 5/100, non-null dest'],
            ['TEP-66', 'collection: 0x693d3950 -> 0xa8cb00ad exact body, mode 64', 'PASS', 'T2: uint16/uint16/MsgAddress'],
            ['TEP-66', 'item does not answer royalty', 'PASS', 'T2: conformant, matches nft-item.fc'],
            ['TEP-81', 'dnsresolve get-method exists and works', 'PASS', 'T3: both hops, full walk closes'],
            ['TEP-81', '0 < m <= n and m is a whole byte count', 'PASS', 'T4: 72 probes, 0 violations'],
            ['TEP-81', 'not-resolved is (0, null)', 'PASS', 'T3: shell/lapsed/sub-subdomain'],
            ['TEP-81', 'never the empty-cell full match (tonapi HTTP 500)', 'PASS', 'T4: 72 probes, 0 occurrences'],
            ['TEP-81', 'ragged subdomain rejected', 'PASS', 'T3: exit 70 on both hops, matches reference'],
            ['TEP-81', 'leading "\\0" self-reference handled', 'PASS', 'T3'],
            ['TEP-81', 'partial resolution / subdomain delegation', 'DEVIATION', 'T3: (0,null); the .ton item returns (8, next_resolver)'],
            ['TEP-81', 'change_dns_record#4eb1f0f9 write path', 'PASS (R20-3)', 'T3: alias onto the SetRecord path; key==0/no-ref refused 477 (renew, not a link)'],
            ['tongo', 'get_nft_data stack gate, all 9 states', 'PASS', 'T4'],
            ['tongo', 'verified round-trip, all 9 states', 'PASS', 'T4'],
            ['tongo', 'get_collection_data / royalty_params gates', 'PASS', 'T4'],
            ['@ton/core', 'readAddress() on get_nft_data', 'FAIL (1/9)', 'T6: throws "Invalid address: 0" on the unminted shell; readAddressOpt() works'],
            ['@ton/core', 'readAddress()/readCell() on project getters', 'FAIL (6)', 'T6: get_records, handover, handover_content, handover_royalty, collection_resolver, pendingAdmin, auctionOf'],
            ['wallets', 'Tonkeeper NFT transfer at 0.05 GRAM', 'PASS (R20-1)', 'T7: exit 0; measured floor 0.040078 (was 0.210938)'],
            ['wallets', 'MyTonWallet NFT transfer at 0.1 GRAM', 'PASS (R20-1)', 'T7: exit 0'],
            ['wallets', 'GetGems sale contract legs (v3r3 buy 0.098933)', 'PASS', 'T8 at the deprecated-v3 1.0; R29/GG-1 at the real 0.0989'],
            ['wallets', 'GetGems LISTING leg (seller wallet amount)', 'PASS (R20-1)', 'T8: exit 0 at Tonkeeper\'s 0.05'],
            ['wallets', 'link wallet / set record from any wallet', 'PASS (R20-3/5)', 'T3/T7: written at 0.015 and 0.02; rent prepaid at the mint, carried across a sale'],
            ['wallets', 'renew from any wallet', 'FAIL (by decision, R20-4)', 'T7: registrar op; the item answers 477 rather than relaying 0.02 at a 0.75 floor'],
            ['wallets', 'address -> name back-resolution', 'PASS (R20-7)', 'T7/M3: get_domain (.ton shape) + get_full_domain (telemint shape); sha256(label)==index'],
            ['wallets', '"what do I own" from get-methods alone', 'N/A', 'T7: no owner index; conformant (TEP-62 says so) but needs an indexer'],
            ['wallets', 'deep link / QR body shapes', 'PASS', 'T7: 221-char link for a record write, 776 with a 400-char comment'],
        ];
        const w = [10, 52, 15];
        console.log('\n  ============================ CONFORMANCE MATRIX ============================');
        console.log(`  ${'standard'.padEnd(w[0])} ${'requirement'.padEnd(w[1])} ${'verdict'.padEnd(w[2])} evidence`);
        console.log('  ' + '-'.repeat(120));
        for (const [s, r, v, e] of M) {
            console.log(`  ${s.padEnd(w[0])} ${r.padEnd(w[1])} ${v.padEnd(w[2])} ${e}`);
        }
        // R20: nine rows moved. The counter keys on the PREFIX so a
        // "PASS (R20-1)" row counts as a pass and "FAIL (by decision, R20-4)"
        // still counts as a fail — a decision to refuse is not a pass, and
        // labelling it one is how a known gap disappears from a summary.
        const pass = M.filter(m => m[2].startsWith('PASS')).length;
        const fail = M.filter(m => m[2].startsWith('FAIL') || m[2].includes('BLOCKER')).length;
        const dev = M.filter(m => m[2] === 'DEVIATION').length;
        console.log('  ' + '-'.repeat(120));
        console.log(`  ${pass} PASS   ${fail} FAIL   ${dev} DEVIATION   ${M.length - pass - fail - dev} N/A`);
        console.log('  ============================================================================');
        expect(M.length).toBeGreaterThan(40);
    });
});
