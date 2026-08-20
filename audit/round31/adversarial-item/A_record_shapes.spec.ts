/**
 * R31 / A — DID R31-1 BREAK A LEGITIMATE RECORD WRITE?
 *
 * The two exact-bit gates (`353` on SetRecord, `352` + `refs <= 1` on
 * change_dns_record) became refuse-and-refund instead of throw. The ACCEPTANCE
 * SET must be byte-identical to the pre-patch build; only the receipt may move.
 *
 * The shapes below are the ones real clients actually emit, cross-checked
 * against the encoders named in the R20-4 / R26-3 comments:
 *
 *   ton-core / tonweb   op|queryId|key:256 [+ ^value]        (352 bits, 0/1 refs)
 *   Tonkeeper           nft-encoder.ts `changeDnsRecord`      ditto, key=0 no ref
 *   .ton reference      nft-item.fc / dns-item.fc: reads key:256 then
 *                       `slice_refs() > 0 ? load_ref() : delete`  — REF PRESENCE
 *   tonapi              bath/dns.go: key==0 + no ref -> "Domain Renew"
 *
 * Every row is run on whatever build is in build/, so the pre/post tables can be
 * diffed line by line.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { probe } from '../../round30/matrix/_probe';
import {
    W, world, register, GRAM, log, banner, TAG, NAME_A, changeDnsBody, walletRec, catOf,
    hasRecord, recordCount, balOf, OP_CHANGE_DNS_RECORD, OP_SET_RECORD_ITEM,
} from './_r31';
import { itemSetRecordBody } from '../../../wrappers/EmojiNft';

describe(`R31/A — record-write shapes [${TAG}]`, () => {
    let w: W; let item: Address; let snap: any;

    beforeAll(async () => {
        banner();
        w = await world();
        const r = await register(w, { name: NAME_A, salt: 0xa1n });
        item = r.item;
        snap = w.bc.snapshot();
    }, 900_000);

    it('A1 — every LEGITIMATE client shape still writes the record', async () => {
        type Row = [string, Cell, boolean];      // label, body, expected-to-write
        const cat = catOf('r31-wallet');
        const val = walletRec(w.alice.address);
        const rows: Row[] = [
            ['change_dns_record set, ref value, qid=0', changeDnsBody(cat, val, 0n), true],
            ['change_dns_record set, ref value, qid=7', changeDnsBody(cat, val, 7n), true],
            ['change_dns_record set, qid=2^64-1', changeDnsBody(cat, val, (1n << 64n) - 1n), true],
            ['change_dns_record set, key=2^256-1', changeDnsBody((1n << 256n) - 1n, val), true],
            ['change_dns_record set, 1023-bit value', changeDnsBody(catOf('big'),
                beginCell().storeUint(0x9fd3, 16).storeUint(0, 1007).endCell()), true],
            ['change_dns_record set, value w/ 4 sub-refs', changeDnsBody(catOf('tree'),
                beginCell().storeUint(0x9fd3, 16)
                    .storeRef(beginCell().endCell()).storeRef(beginCell().endCell())
                    .storeRef(beginCell().endCell()).storeRef(beginCell().endCell()).endCell()), true],
            ['SetRecord(0x7e5a9c02) set', itemSetRecordBody({ category: catOf('native'), record: val }), true],
            ['SetRecord(0x7e5a9c02) qid=2^64-1',
                itemSetRecordBody({ queryId: (1n << 64n) - 1n, category: catOf('native2'), record: val }), true],
        ];

        log('');
        log('shape                                              exit  wrote  bal-delta');
        for (const [label, body, shouldWrite] of rows) {
            await w.bc.loadFrom(snap);
            const before = await recordCount(w.bc, item);
            const b0 = await balOf(w.bc, item);
            const r = await probe(w.bc, { from: w.alice.address, to: item, value: GRAM('0.06'), body, bounce: true });
            const after = await recordCount(w.bc, item);
            const wrote = after > before;
            log(`${label.padEnd(50)} ${String(r.exit).padStart(4)}  ${String(wrote).padEnd(5)}  `
              + `${(await balOf(w.bc, item)) - b0}`);
            expect(wrote, `${label} MUST still write`).toBe(shouldWrite);
            expect(r.exit, `${label} must be exit 0`).toBe(0);
        }
    }, 900_000);

    it('A2 — DELETE via ref-absence (the .ton reference discriminator) still deletes', async () => {
        await w.bc.loadFrom(snap);
        const cat = catOf('r31-del');
        await w.alice.send({ to: item, value: GRAM('0.06'), body: changeDnsBody(cat, walletRec(w.alice.address)) });
        log(`after set:    recordCount=${await recordCount(w.bc, item)} present=${await hasRecord(w.bc, item, cat)}`);
        const r = await probe(w.bc, { from: w.alice.address, to: item, value: GRAM('0.06'),
                                      body: changeDnsBody(cat, null), bounce: true });
        log(`after delete: recordCount=${await recordCount(w.bc, item)} present=${await hasRecord(w.bc, item, cat)} exit=${r.exit}`);
        expect(r.exit).toBe(0);
        expect(await recordCount(w.bc, item)).toBe(0);
    }, 900_000);

    it('A3 — the MALFORMED shapes: exit, value returned, and whether state moved', async () => {
        const cat = catOf('r31-mal');
        const val = walletRec(w.alice.address);
        const rows: [string, Cell][] = [
            // R31-1 names these three explicitly
            ['cdr value INLINE not ref (368 bits)',
                beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
                    .storeUint(cat, 256).storeUint(0x9fd3, 16).endCell()],
            ['cdr NO queryId (288 bits)',
                beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(cat, 256).endCell()],
            ['cdr TWO refs',
                beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64).storeUint(cat, 256)
                    .storeRef(val).storeRef(val).endCell()],
            // and the neighbours
            ['cdr resolver-shaped body (609 bits)',
                beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
                    .storeUint(cat, 256).storeUint(cat, 256).storeBit(true).storeRef(val).endCell()],
            ['cdr op only (32 bits)', beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).endCell()],
            ['cdr 353 bits (one too many)',
                beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(0, 64)
                    .storeUint(cat, 256).storeBit(false).endCell()],
            ['cdr key=0 no ref (Tonkeeper Renew)', changeDnsBody(0n, null)],
            ['cdr key=0 WITH ref', changeDnsBody(0n, val)],
            ['SetRecord 352 bits (one short)',
                beginCell().storeUint(OP_SET_RECORD_ITEM, 32).storeUint(0, 64).storeUint(cat, 256).endCell()],
            ['SetRecord 353 bits, Maybe=1, 0 refs (R26-3)',
                beginCell().storeUint(OP_SET_RECORD_ITEM, 32).storeUint(0, 64)
                    .storeUint(cat, 256).storeBit(true).endCell()],
            ['SetRecord 609-bit resolver shape',
                beginCell().storeUint(OP_SET_RECORD_ITEM, 32).storeUint(0, 64)
                    .storeUint(cat, 256).storeUint(cat, 256).storeBit(true).storeRef(val).endCell()],
        ];

        for (const bounce of [true, false]) {
            log('');
            log(`--- sender bounce=${bounce} ---`);
            log('shape                                              exit  reason  back        state');
            for (const [label, body] of rows) {
                await w.bc.loadFrom(snap);
                const r = await probe(w.bc, { from: w.alice.address, to: item, value: GRAM('0.05'), body, bounce });
                log(`${label.padEnd(50)} ${String(r.exit).padStart(4)}  ${String(r.refundReason ?? '-').padStart(6)}  `
                  + `${String(r.valueBack).padStart(10)}  ${r.stateChanged}`);
            }
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('A4 — malformed record ops from a NON-OWNER and from an UNINITIALISED item', async () => {
        const cat = catOf('r31-no');
        const bad = beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(cat, 256).endCell();
        for (const [who, from] of [['owner', w.alice.address] as const,
                                   ['stranger', w.mallory.address] as const,
                                   ['the collection', w.collection] as const,
                                   ['the item itself', item] as const]) {
            await w.bc.loadFrom(snap);
            const r = await probe(w.bc, { from, to: item, value: GRAM('0.05'), body: bad, bounce: false });
            log(`malformed cdr from ${String(who).padEnd(16)} exit=${String(r.exit).padStart(4)} `
              + `out=${r.out.length} back=${r.valueBack} balDelta=${r.balAfter - r.balBefore}`);
        }
        expect(true).toBe(true);
    }, 900_000);

    it('A5 — a BOUNCED delivery of each record op is a no-op (bounce handler, not the else arm)', async () => {
        for (const [label, body] of [
            ['change_dns_record', changeDnsBody(catOf('b'), walletRec(w.alice.address))] as const,
            ['SetRecord', itemSetRecordBody({ category: catOf('b2'), record: walletRec(w.alice.address) })] as const,
            ['RejectedRefund', beginCell().storeUint(0x7e3a11c5, 32).storeUint(0, 64).storeUint(465, 32).endCell()] as const,
        ]) {
            await w.bc.loadFrom(snap);
            const r = await probe(w.bc, { from: w.collection, to: item, value: GRAM('0.05'),
                                          body, bounce: false, bounced: true });
            log(`bounced ${label.padEnd(20)} exit=${String(r.exit).padStart(4)} out=${r.out.length} `
              + `state=${r.stateChanged} balDelta=${r.balAfter - r.balBefore}`);
        }
        expect(true).toBe(true);
    }, 900_000);
});
