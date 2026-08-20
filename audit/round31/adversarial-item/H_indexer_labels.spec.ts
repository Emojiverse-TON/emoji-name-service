/**
 * R31 / H — WHAT AN EXPLORER PRINTS AFTER R31-1.
 *
 * R30/S5 transcribed the two classifiers that decide the action label for
 * `change_dns_record#4eb1f0f9`, and recorded that NEITHER asks the contract
 * what happened:
 *
 *   toncenter  indexer/events/blocks/dns.py ChangeDnsRecordMatcher
 *                has_value (remaining_refs > 0) -> 'change_dns'
 *                key == 0                       -> 'renew_dns'
 *                otherwise                      -> 'delete_dns'
 *              No interface gate, no ABI escape, no exit-code gate. dns.py:42
 *              fires on `block.opcode == 0x4eb1f0f9` alone, and S5's own note
 *              says "NO FIX EXISTS" on this side.
 *   tonapi     bath/dns.go DNSRenewStraw; Success = tx.success.
 *
 * R26-4 accepted this for ONE body (key == 0, no ref — Tonkeeper's Renew
 * button): exit 0 + refund, rendered as a green "Domain Renew". R31-1 converts
 * the WHOLE malformed-shape class to exit 0, so every one of those bodies is now
 * rendered as a green, successful DNS action for a record that was not written.
 *
 * The R12-3-GAP body is the one that matters: a front end that changed only the
 * opcode constant. R12-3's entire stated value was that it "turns that into a
 * LOUD failure on the first attempt".
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import {
    W, world, register, GRAM, log, banner, TAG, NAME_A, recordCount, walletRec, catOf,
    OP_CHANGE_DNS_RECORD,
} from './_r31';

/** indexer/events/blocks/dns.py ChangeDnsRecordMatcher, transcribed (R30/S5). */
function toncenterLabel(body: Cell, txSucceeded: boolean): string {
    const s = body.beginParse();
    if (s.remainingBits < 32) return '(no op)';
    const op = s.loadUint(32);
    if (op !== OP_CHANGE_DNS_RECORD) return '(not a dns op)';
    if (s.remainingBits < 64 + 256) return '(undecodable — matcher errors)';
    s.loadUint(64);
    const key = s.loadUintBig(256);
    const kind = s.remainingRefs > 0 ? 'change_dns' : (key === 0n ? 'renew_dns' : 'delete_dns');
    return `${kind}${txSucceeded ? ' [SUCCESS]' : ' [FAILED]'}`;
}

describe(`R31/H — explorer labels [${TAG}]`, () => {
    let w: W; let item: Address; let snap: any;

    beforeAll(async () => {
        banner();
        w = await world();
        item = (await register(w, { name: NAME_A, salt: 0x81n })).item;
        snap = w.bc.snapshot();
    }, 900_000);

    it('H1 — every change_dns_record body: what happened vs what the explorer says', async () => {
        const cat = catOf('wallet');
        const val = walletRec(w.alice.address);
        const rows: [string, Cell][] = [
            ['legit set (352b, 1 ref)', beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32)
                .storeUint(0, 64).storeUint(cat, 256).storeRef(val).endCell()],
            ['legit delete (352b, 0 ref)', beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32)
                .storeUint(0, 64).storeUint(cat, 256).endCell()],
            ['key=0 no ref (Renew)', beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32)
                .storeUint(0, 64).storeUint(0, 256).endCell()],
            ['R12-3-GAP: resolver shape 609b', beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32)
                .storeUint(0, 64).storeUint(cat, 256).storeUint(cat, 256).storeBit(true).storeRef(val).endCell()],
            ['value inline, no ref (368b)', beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32)
                .storeUint(0, 64).storeUint(cat, 256).storeUint(0x9fd3, 16).endCell()],
            ['no queryId (288b)', beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32)
                .storeUint(cat, 256).endCell()],
            ['TWO refs', beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32)
                .storeUint(0, 64).storeUint(cat, 256).storeRef(val).storeRef(val).endCell()],
            ['353 bits (one over)', beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32)
                .storeUint(0, 64).storeUint(cat, 256).storeBit(false).endCell()],
            ['NON-OWNER, legit shape', beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32)
                .storeUint(0, 64).storeUint(cat, 256).storeRef(val).endCell()],
        ];
        log('');
        log('body                              exit  wrote?  toncenter action label');
        for (const [n, body] of rows) {
            await w.bc.loadFrom(snap);
            const before = await recordCount(w.bc, item);
            const from = n.startsWith('NON-OWNER') ? w.mallory : w.alice;
            const res = await from.send({ to: item, value: GRAM('0.06'), body, sendMode: 1 });
            const tx = res.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(item));
            const d: any = tx?.description;
            const exit = d?.computePhase?.exitCode;
            const succeeded = !d?.aborted;
            const wrote = (await recordCount(w.bc, item)) > before;
            log(`${n.padEnd(33)} ${String(exit).padStart(4)}  ${String(wrote).padEnd(6)}  `
              + `${toncenterLabel(body, succeeded)}`);
        }
        log('');
        log('A row with wrote=false and a [SUCCESS] label is a green explorer entry');
        log('for a record change that did not happen.');
        expect(true).toBe(true);
    }, 1_800_000);

    it('H2 — the SetRecord (0x7e5a9c02) door: no standard matcher, so exit code is all a client has',
       async () => {
        const cat = catOf('wallet');
        const rows: [string, Cell][] = [
            ['legit', beginCell().storeUint(0x7e5a9c02, 32).storeUint(0, 64).storeUint(cat, 256)
                .storeBit(true).storeRef(walletRec(w.alice.address)).endCell()],
            ['352 bits (one short)', beginCell().storeUint(0x7e5a9c02, 32).storeUint(0, 64)
                .storeUint(cat, 256).endCell()],
            ['Maybe=1, 0 refs (R26-3)', beginCell().storeUint(0x7e5a9c02, 32).storeUint(0, 64)
                .storeUint(cat, 256).storeBit(true).endCell()],
            ['resolver shape 609b (R12-3)', beginCell().storeUint(0x7e5a9c02, 32).storeUint(0, 64)
                .storeUint(cat, 256).storeUint(cat, 256).storeBit(true)
                .storeRef(walletRec(w.alice.address)).endCell()],
        ];
        log('');
        log('body                              exit  wrote?  a client checking exit==0 concludes');
        for (const [n, body] of rows) {
            await w.bc.loadFrom(snap);
            const before = await recordCount(w.bc, item);
            const res = await w.alice.send({ to: item, value: GRAM('0.06'), body, sendMode: 1 });
            const tx = res.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(item));
            const exit = (tx?.description as any)?.computePhase?.exitCode;
            const wrote = (await recordCount(w.bc, item)) > before;
            log(`${n.padEnd(33)} ${String(exit).padStart(4)}  ${String(wrote).padEnd(6)}  `
              + `${exit === 0 ? 'SUCCEEDED' : 'FAILED'}${exit === 0 && !wrote ? '   <-- WRONG' : ''}`);
        }
        expect(true).toBe(true);
    }, 900_000);
});
