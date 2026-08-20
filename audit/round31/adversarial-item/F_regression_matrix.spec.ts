/**
 * R31 / F — THE UNINTENDED-CONSEQUENCE SWEEP.
 *
 * Every op on the three patched contracts x every sender class x every shape
 * neighbour, reduced to a one-line FINGERPRINT per row. The fingerprint
 * deliberately excludes exact nanoton amounts (gas moves by a few hundred
 * between two builds of the same logic) and keeps only what a client can
 * observe: exit code, action code, aborted, refund reason, how many messages
 * came out, whether storage moved, and whether the value went home.
 *
 * Run under both builds and `diff` the two logs. Any line that differs and is
 * not one of the six documented patch effects is an unintended consequence.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { probe, masterchainTwin, oneBitOff } from '../../round30/matrix/_probe';
import { ContractName, ops, structs, buildBody, truncate, extend } from '../../round30/matrix/_inventory';
import {
    W, world, register, GRAM, log, banner, TAG, NAME_A,
} from './_r31';

const SENTINEL = 'R31F';

/** exit|action|aborted|reason|nOut|state|refunded */
function fp(r: any, sent: bigint): string {
    const refunded = r.valueBack >= (sent * 8n) / 10n ? 'R' : r.valueBack > 0n ? 'p' : '-';
    return [
        r.computeSkipped ? 'skip' : String(r.exit),
        String(r.action ?? '-'),
        r.aborted ? 'A' : '.',
        String(r.refundReason ?? '-'),
        String(r.out.length),
        r.stateChanged ? 'S' : '.',
        refunded,
    ].join('|');
}

describe(`R31/F — full op x sender x shape sweep [${TAG}]`, () => {
    let w: W; let item: Address; let snap: any;

    beforeAll(async () => {
        banner();
        w = await world();
        item = (await register(w, { name: NAME_A, salt: 0xf1n })).item;
        snap = w.bc.snapshot();
    }, 900_000);

    const targets = (): [ContractName, Address][] => ([
        ['emoji_nft_item', item],
        ['emoji_nft_collection', w.collection],
        ['emoji_resolver_v2', w.resolver],
    ]);

    it('F1 — every op, every shape neighbour, from the OWNER/ADMIN class', async () => {
        for (const [cname, addr] of targets()) {
            const defs = structs(cname);
            log('');
            log(`### ${cname} — sender = admin/owner`);
            for (const o of ops(cname)) {
                const def = defs.get(o.name)!;
                const { cell, shape } = buildBody(def, { addr: w.alice.address, coins: GRAM('0.01') });
                const variants: [string, Cell][] = [
                    ['exact', cell],
                    ['-1bit', truncate(cell, shape.bits - 1, shape.refs)],
                    ['+1bit', extend(cell, 1, 0)],
                    ['-1ref', truncate(cell, shape.bits, Math.max(0, shape.refs - 1))],
                    ['+1ref', extend(cell, 0, 1)],
                    ['op only', beginCell().storeUint(o.opcode, 32).endCell()],
                ];
                for (const [vn, body] of variants) {
                    await w.bc.loadFrom(snap);
                    const val = GRAM('0.3');
                    const r = await probe(w.bc, { from: w.admin.address, to: addr, value: val,
                                                  body, bounce: false });
                    log(`${SENTINEL} ${cname.slice(6, 20).padEnd(15)} ${o.name.padEnd(22)} ${vn.padEnd(8)} ${fp(r, val)}`);
                }
            }
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('F2 — every op, EXACT shape, from every sender class', async () => {
        for (const [cname, addr] of targets()) {
            const defs = structs(cname);
            const senders: [string, Address][] = [
                ['admin', w.admin.address],
                ['owner', w.alice.address],
                ['stranger', w.mallory.address],
                ['registrar', w.registrar],
                ['collection', w.collection],
                ['resolver', w.resolver],
                ['item', item],
                ['self', addr],
                ['mc-twin', masterchainTwin(addr)],
                ['1-bit-off', oneBitOff(addr)],
            ];
            log('');
            log(`### ${cname} — exact body, every sender`);
            for (const o of ops(cname)) {
                const def = defs.get(o.name)!;
                const { cell } = buildBody(def, { addr: w.alice.address, coins: GRAM('0.01') });
                for (const [sn, from] of senders) {
                    await w.bc.loadFrom(snap);
                    const val = GRAM('0.3');
                    const r = await probe(w.bc, { from, to: addr, value: val, body: cell, bounce: false });
                    log(`${SENTINEL} ${cname.slice(6, 20).padEnd(15)} ${o.name.padEnd(22)} ${sn.padEnd(11)} ${fp(r, val)}`);
                }
            }
        }
        expect(true).toBe(true);
    }, 1_800_000);

    it('F3 — non-op bodies, bounced deliveries and op-0 top-ups, every contract x sender', async () => {
        const bodies: [string, Cell][] = [
            ['empty', beginCell().endCell()],
            ['1 bit', beginCell().storeUint(0, 1).endCell()],
            ['31 bits', beginCell().storeUint(0, 31).endCell()],
            ['32 zero bits (op 0)', beginCell().storeUint(0, 32).endCell()],
            ['op0 + comment', beginCell().storeUint(0, 32).storeStringTail('gm').endCell()],
            ['ref only, 0 bits', beginCell().storeRef(beginCell().storeUint(1, 8).endCell()).endCell()],
            ['unknown 0xdeadbeef', beginCell().storeUint(0xdeadbeef, 32).storeUint(0, 64).endCell()],
            ['0x7e3a11c5', beginCell().storeUint(0x7e3a11c5, 32).storeUint(0, 64).storeUint(465, 32).endCell()],
            ['0xd53276db excesses', beginCell().storeUint(0xd53276db, 32).storeUint(0, 64).endCell()],
            ['0x05138d91 ownassigned', beginCell().storeUint(0x05138d91, 32).storeUint(0, 64)
                .storeAddress(new Address(0, Buffer.alloc(32, 3))).storeBit(false).endCell()],
            ['0x2fcb26a2 static data', beginCell().storeUint(0x2fcb26a2, 32).storeUint(0, 64).endCell()],
        ];
        for (const [cname, addr] of targets()) {
            log('');
            log(`### ${cname} — non-op bodies`);
            for (const [bn, body] of bodies) {
                for (const [sn, from, bounced] of [
                    ['stranger', w.mallory.address, false] as const,
                    ['self', addr, false] as const,
                    ['collection', w.collection, false] as const,
                    ['stranger/BOUNCED', w.mallory.address, true] as const,
                ]) {
                    await w.bc.loadFrom(snap);
                    const val = GRAM('0.3');
                    const r = await probe(w.bc, { from, to: addr, value: val, body, bounce: false, bounced });
                    log(`${SENTINEL} ${cname.slice(6, 20).padEnd(15)} ${bn.padEnd(22)} ${sn.padEnd(18)} ${fp(r, val)}`);
                }
            }
        }
        expect(true).toBe(true);
    }, 1_800_000);
});
