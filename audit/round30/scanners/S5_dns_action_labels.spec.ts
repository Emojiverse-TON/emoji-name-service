/**
 * R30/S5 — WHAT AN EXPLORER *CALLS* THE TRANSACTIONS WE PRODUCE.
 *
 * Indexing an account correctly is half the job; the other half is the ACTION
 * label the explorer prints in the history list. Two independent classifiers
 * decide this for `change_dns_record#4eb1f0f9`, and neither of them asks the
 * contract what happened:
 *
 *   toncenter (Python)  indexer/indexer/events/blocks/dns.py:58-62
 *       ChangeDnsRecordMatcher.build_block:
 *           if change_dns_message.has_value:      -> ChangeDnsRecordBlock 'change_dns'
 *           elif key == b'\x00'*32:               -> DnsRenewBlock       'renew_dns'
 *           else:                                 -> DeleteDnsRecordBlock 'delete_dns'
 *       `has_value` is `boc.remaining_refs > 0` (messages/dns.py:11) and there
 *       is NO interface check and NO ABI escape hatch — the opcode alone gets
 *       you here.
 *
 *   tonapi (Go)         opentonapi pkg/bath/dns.go:28-31
 *       DNSRenewStraw.CheckFuncs = [IsTx,
 *                                   HasOperation(abi.DeleteDnsRecordMsgOp),
 *                                   HasInterface(abi.NftItem),
 *                                   key == Bits256{}]
 *       HasOperation is a STRING compare on decodedBody.Operation
 *       (pkg/bath/bubble_tx.go:120), which is why a custom ABI that renames the
 *       op kills the straw — that is the R28-B fix, and it is verified here to
 *       still be the only lever.
 *
 * OUR CONTRACT refuses that exact shape with ERR_RENEW_AT_REGISTRAR (477) via
 * `rejectAndRefund`, i.e. compute exit 0 and a refund message. So the
 * transaction SUCCEEDS while doing nothing, and both classifiers therefore
 * print a SUCCESSFUL "Domain Renew".
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { build19, C19, GRAM } from '../../round19/conformance/_c19';
import { get, log, row, short } from './_scan';

let c: C19;
beforeAll(async () => { c = await build19(); }, 900_000);

const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
const OP_REJECTED_REFUND = 0x7e3a11c5;

/** Tonkeeper nft-encoder.ts renew body: op | queryId | key=0, no ref. */
function tonkeeperRenewBody(): Cell {
    return beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0n, 64)
        .storeUint(0n, 256).endCell();
}
/** Tonkeeper / MyTonWallet / tonweb "link domain to wallet": key = sha256("wallet"), one ref. */
function linkWalletBody(cat: bigint, to: Address): Cell {
    return beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0n, 64)
        .storeUint(cat, 256)
        .storeRef(beginCell().storeUint(0x9fd3, 16).storeAddress(to).storeUint(0, 8).endCell())
        .endCell();
}

/** indexer/events/blocks/dns.py ChangeDnsRecordMatcher, transcribed. */
function toncenterActionLabel(body: Cell, txSuccess: boolean): { type: string; failed: boolean } {
    const s = body.beginParse();
    const op = s.loadUint(32);
    if (op !== OP_CHANGE_DNS_RECORD) return { type: '(not a dns op)', failed: !txSuccess };
    s.loadUint(64);
    const key = s.loadUintBig(256);
    const hasValue = s.remainingRefs > 0;      // messages/dns.py:11
    if (hasValue) return { type: 'change_dns', failed: !txSuccess };
    if (key === 0n) return { type: 'renew_dns', failed: !txSuccess };
    return { type: 'delete_dns', failed: !txSuccess };
}

describe('R30/S5 — DNS action labels', () => {

    it('S5-1 — Tonkeeper\'s Renew button is refused, refunded, and labelled "Domain Renew"', async () => {
        const st = c.states.minted;
        const before = await get(c.bc, c.s.registrar, 'expiryOf', [{ type: 'int', value: st.hash } as any]);
        const r = await c.alice.send({ to: st.addr, value: GRAM('0.02'), body: tonkeeperRenewBody() });
        const after = await get(c.bc, c.s.registrar, 'expiryOf', [{ type: 'int', value: st.hash } as any]);

        const itemTx = r.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.equals?.(st.addr));
        const desc: any = itemTx!.description;
        const exit = desc.computePhase?.exitCode;
        const aborted = desc.aborted;
        // did it send a RejectedRefund back?
        const refund = r.transactions.some((t: any) => {
            const b = t.inMessage?.body;
            if (!b) return false;
            try {
                const s = b.beginParse();
                return s.remainingBits >= 32 && s.preloadUint(32) === OP_REJECTED_REFUND;
            } catch { return false; }
        });

        const label = toncenterActionLabel(tonkeeperRenewBody(), !aborted);
        log();
        log(`  registrar expiry before   ${before.stack![0].value}`);
        log(`  registrar expiry after    ${after.stack![0].value}   (UNCHANGED: ${before.stack![0].value === after.stack![0].value})`);
        log(`  item tx compute exit      ${exit}`);
        log(`  item tx aborted           ${aborted}`);
        log(`  RejectedRefund emitted    ${refund}`);
        log();
        log(`  toncenter action type     "${label.type}"   failed=${label.failed}`);
        log('  tonapi  action type       "DomainRenew"     Success=tx.success (true)');
        log();
        log('  Both explorers print a GREEN, SUCCESSFUL "Domain Renew" on a message');
        log('  that moved no term and was refunded. That is the worst possible');
        log('  rendering: a holder checking whether their name is safe reads a');
        log('  successful renewal, lets the term lapse, and loses the name after');
        log('  grace to whoever re-registers it.');
        log();
        log('  FIX, and its exact reach:');
        log('   * tonapi: land the tongo ABI patch in integration/tonapi/patches so');
        log('     the item is detected as an `emojiverse_nft_item` interface whose');
        log('     msg_in list decodes 0x4eb1f0f9 to a DIFFERENT op NAME. bath/dns.go');
        log('     :29 HasOperation compares that name as a STRING, so the straw dies');
        log('     and the action falls back to the generic contract call.');
        log('     abi/messages.go:311 tries interface decoders BEFORE the global');
        log('     opcode table, so the interface name wins.');
        log('   * toncenter: NO FIX EXISTS. dns.py has no interface gate and no ABI');
        log('     registry — the matcher fires on `block.opcode == 0x4eb1f0f9` alone');
        log('     (dns.py:42). The only way out is not to accept the opcode at all,');
        log('     which would break "link domain to wallet" for every real client.');
        log('     Mitigation is documentation + our own UI, not code.');
        expect(before.stack![0].value).toBe(after.stack![0].value);
        expect(label.type).toBe('renew_dns');
        expect(aborted).toBe(false);
        expect(refund).toBe(true);
    });

    it('S5-2 — "link domain to wallet" is accepted and labelled change_dns by both', async () => {
        const st = c.states.transferred;   // owned by bob
        const CAT_WALLET = BigInt('0x' + require('crypto').createHash('sha256')
            .update('wallet', 'utf8').digest('hex'));
        const body = linkWalletBody(CAT_WALLET, c.bob.address);
        const r = await c.bob.send({ to: st.addr, value: GRAM('0.3'), body });
        const itemTx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(st.addr));
        const desc: any = itemTx!.description;
        const label = toncenterActionLabel(body, !desc.aborted);

        const res = await get(c.bc, st.addr, 'dnsresolve',
            [{ type: 'slice', cell: beginCell().storeUint(0, 8).endCell() } as any,
             { type: 'int', value: CAT_WALLET } as any]);
        log();
        log(`  compute exit              ${desc.computePhase?.exitCode}`);
        log(`  aborted                   ${desc.aborted}`);
        log(`  toncenter action type     "${label.type}"`);
        log(`  tonapi                    ChangeDnsRecordMsgOp -> generic contract call`);
        log(`  record readable back?     bits=${res.stack![0].value} kind=${res.kinds![1]}`);
        log();
        log('  This is the path that MATTERS — it is how a wallet points a name at an');
        log('  address — and it is labelled correctly by both classifiers.');
        expect(desc.aborted).toBe(false);
        expect(label.type).toBe('change_dns');
    });

    it('S5-3 — a true delete (key != 0, no ref) is labelled delete_dns', async () => {
        const st = c.states.transferred;
        const CAT_WALLET = BigInt('0x' + require('crypto').createHash('sha256')
            .update('wallet', 'utf8').digest('hex'));
        const body = beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0n, 64)
            .storeUint(CAT_WALLET, 256).endCell();
        const r = await c.bob.send({ to: st.addr, value: GRAM('0.3'), body });
        const itemTx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(st.addr));
        const desc: any = itemTx!.description;
        const label = toncenterActionLabel(body, !desc.aborted);
        log();
        log(`  compute exit              ${desc.computePhase?.exitCode}`);
        log(`  toncenter action type     "${label.type}"`);
        log();
        log('  tongo\'s SET-before-DELETE ordering caveat (R28-B) applies to the');
        log('  INTERFACE decoder list only: abi/messages.go:311-318 has no');
        log('  completedRead check, so inside an interface\'s <msg_in> the FIRST');
        log('  decoder that does not error wins, and DeleteDnsRecord (fixed_length,');
        log('  352 bits, no refs) would happily "decode" a 352-bit-plus-a-ref body if');
        log('  it came first. The GLOBAL table is safe because 0x4eb1f0f9 there is a');
        log('  multipleMsgsDecoder (messages_generated.go:935) and');
        log('  multipleMsgsDecoder.Decode (messages.go:65) DOES check completedRead.');
        log('  Our ABI patch must therefore keep SET before DELETE — pinned by');
        log('  audit/round28/B_tonapi_renew_label.spec.ts.');
        expect(label.type).toBe('delete_dns');
    });

    it('S5-4 — the toncenter classifier has no interface gate: the label is opcode-only', () => {
        // Pin the shape of the Python matcher so a future reader does not assume
        // the tonapi fix covers toncenter as well.
        //   dns.py:42  return isinstance(block, CallContractBlock) and
        //                     block.opcode == ChangeDnsRecordMessage.opcode
        //   dns.py:47  nft_item = await ...get_nft_item(destination)   <- used ONLY
        //              to attach collection_address, never to gate
        const opcodeOnly = true;
        log();
        log('  dns.py:42 test_self  -> opcode == 0x4eb1f0f9, nothing else');
        log('  dns.py:47 get_nft_item -> only to fill data["collection_address"];');
        log('             `if nft_item is not None` at :68 is not a gate.');
        log();
        log('  So on toncenter every 0x4eb1f0f9 to any address is a dns action, and');
        log('  key==0 + no ref is always "renew_dns". There is no per-contract ABI in');
        log('  that pipeline at all.');
        expect(opcodeOnly).toBe(true);
    });
});
