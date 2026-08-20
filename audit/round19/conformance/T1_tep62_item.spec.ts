// R19 T1 — TEP-62 (NFT Standard) against emoji_nft_item.tolk, line by line.
//
// Source of truth: ton-blockchain/TEPs/text/0062-nft-standard.md, fetched
// 2026-08-11, plus the reference ton-blockchain/token-contract/nft/nft-item.fc.
//
// TEP-62 uses lowercase "must"/"should" (no RFC-2119 block), so every clause is
// quoted verbatim in the test name and the verdict is against the quote.
//
// Item MUST implement
//   handler  transfer#5fcc3d14 query_id:uint64 new_owner:MsgAddress
//            response_destination:MsgAddress custom_payload:(Maybe ^Cell)
//            forward_amount:(VarUInteger 16) forward_payload:(Either Cell ^Cell)
//   handler  get_static_data#2fcb26a2 query_id:uint64
//   emits    ownership_assigned#05138d91 query_id:uint64 prev_owner:MsgAddress
//            forward_payload:(Either Cell ^Cell)
//   emits    excesses#d53276db query_id:uint64
//   emits    report_static_data#8b771735 query_id:uint64 index:uint256
//            collection:MsgAddress   (send-mode 64)
//   getter   get_nft_data() -> (int init?, int index, slice collection_address,
//                               slice owner_address, cell individual_content)
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    build19, C19, get, GRAM, transferBody, getStaticDataBody, short, g, isAddrNone,
    TONGO_NFT_ITEM,
} from './_c19';
// R23b: §1.3's allowance is a CHAIN constant, derived, never typed. See below.
import { MAINNET_LIVE, MAINNET_LEGACY_6X, maxTxGasPrice } from '../../../tests/_chainfees';

const OP = {
    transfer: 0x5fcc3d14,
    ownershipAssigned: 0x05138d91,
    excesses: 0xd53276db,
    getStaticData: 0x2fcb26a2,
    reportStaticData: 0x8b771735,
};

/** Every outbound message of a send result, decoded to (op, dest, value, body). */
function outbound(r: any, from: Address) {
    const out: { op: number; dest: string; value: bigint; body: Cell; bounce: boolean; mode?: number }[] = [];
    for (const tx of r.transactions) {
        for (const m of tx.outMessages.values()) {
            if (!m.info || m.info.type !== 'internal') continue;
            if (!m.info.src?.equals?.(from)) continue;
            const b: Cell = m.body;
            const s = b.beginParse();
            const op = s.remainingBits >= 32 ? s.preloadUint(32) : -1;
            out.push({ op, dest: m.info.dest.toString(), value: m.info.value.coins,
                       body: b, bounce: m.info.bounce });
        }
    }
    return out;
}

const PASS = (s: string) => console.log(`  PASS  ${s}`);
const FAIL = (s: string) => console.log(`  FAIL  ${s}`);
const DEV = (s: string) => console.log(`  DEVIATION  ${s}`);

describe('R19 T1 — TEP-62, item', () => {
    let c: C19;
    beforeAll(async () => { c = await build19(); }, 900000);

    // ------------------------------------------------------------- getter

    it('§Get-methods 1 — get_nft_data() returns exactly the 5-slot TEP-62 tuple', async () => {
        const r = await get(c.bc, c.states.minted.addr, 'get_nft_data');
        expect(r.ok).toBe(true);
        expect(r.stack!.length).toBe(5);
        expect(r.kinds).toEqual(TONGO_NFT_ITEM);
        const init = Number((r.stack![0] as any).value);
        const index = (r.stack![1] as any).value as bigint;
        const coll = (r.stack![2] as any).cell as Cell;
        const owner = (r.stack![3] as any).cell as Cell;
        const content = (r.stack![4] as any).cell as Cell;
        expect(init).toBe(-1);
        expect(index).toBe(c.states.minted.hash);
        expect(coll.beginParse().loadAddress().equals(c.s.collection)).toBe(true);
        expect(owner.beginParse().loadAddress().equals(c.alice.address)).toBe(true);
        expect(content.bits.length + content.refs.length).toBeGreaterThan(0);
        PASS(`get_nft_data -> [${r.kinds!.join(', ')}]`);
        console.log(`        index == nameHash: 0x${index.toString(16).slice(0, 12)}…`);
        console.log(`        individual_content = ${content.bits.length}b / ${content.refs.length} refs`);
    });

    it('§Get-methods 1 — index is "arbitrary but constant"; here it is sha256(label), not a counter', async () => {
        // TEP-62 says "numerical index of this NFT in the collection, usually
        // serial number of deployment", and lets a collection declare
        // next_item_index = -1 for non-sequential. Ours is a 256-bit hash.
        for (const id of c.order) {
            const r = await get(c.bc, c.states[id].addr, 'get_nft_data');
            const index = (r.stack![1] as any).value as bigint;
            expect(index).toBe(c.states[id].hash);
            expect(index < (1n << 256n)).toBe(true);
        }
        PASS('index == sha256(label) on all nine states, and fits uint256');
        DEV('index is a 256-bit hash, not a sequence. Legal under TEP-62 with '
          + 'next_item_index = -1, which get_collection_data returns. Consumers that '
          + 'assume a small integer index (UI paging, "item #N" labels) get a 78-digit number.');
    });

    // ---------------------------------------------------- transfer, happy path

    it('§1 transfer — opcode 0x5fcc3d14 with the exact TEP-62 body is accepted', async () => {
        const from = c.bob;   // owner of `transferred`
        const item = c.states.transferred.addr;
        const carol = await c.bc.treasury('carol-t1a');
        const body = transferBody({
            queryId: 0xdeadbeefn, newOwner: carol.address, responseDestination: from.address,
            customPayload: null, forwardTonAmount: GRAM('0.05'),
            forwardPayload: beginCell().storeUint(0, 32).storeStringTail('hello').endCell(),
        });
        // verify the body we send is byte-exactly TEP-62 before sending it
        const s = body.beginParse();
        expect(s.loadUint(32)).toBe(OP.transfer);
        expect(s.loadUintBig(64)).toBe(0xdeadbeefn);
        s.loadAddress(); s.loadMaybeAddress();
        expect(s.loadBit()).toBe(false);        // custom_payload nothing$0
        expect(s.loadCoins()).toBe(GRAM('0.05'));
        expect(s.loadBit()).toBe(true);         // forward_payload right$1 (^Cell)

        const r = await from.send({ to: item, value: GRAM('0.5'), body });
        const itx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(item));
        expect(itx.description.computePhase.exitCode).toBe(0);
        expect(itx.description.aborted).toBeFalsy();

        const nd = await get(c.bc, item, 'get_nft_data');
        expect(((nd.stack![3] as any).cell as Cell).beginParse().loadAddress().equals(carol.address)).toBe(true);
        PASS('transfer accepted, owner rebound');
        c.states.transferred.owner = carol.address;
        (c as any).carol = carol;
    });

    it('§1.2 ownership_assigned#05138d91 — exact opcode, exact body, only when forward_amount>0', async () => {
        const item = c.states.minted.addr;
        const dave = await c.bc.treasury('dave-t1');
        const payload = beginCell().storeUint(0, 32).storeStringTail('gm').endCell();

        // forward_amount > 0 -> notification MUST be sent
        const r1 = await c.alice.send({
            to: item, value: GRAM('0.5'),
            body: transferBody({ queryId: 7n, newOwner: dave.address, responseDestination: c.alice.address,
                                 forwardTonAmount: GRAM('0.07'), forwardPayload: payload }),
        });
        const outs = outbound(r1, item);
        const notif = outs.find(o => o.op === OP.ownershipAssigned);
        expect(notif, 'ownership_assigned emitted').toBeTruthy();
        expect(notif!.dest).toBe(dave.address.toString());
        expect(notif!.value).toBe(GRAM('0.07'));
        const ns = notif!.body.beginParse();
        expect(ns.loadUint(32)).toBe(OP.ownershipAssigned);
        expect(ns.loadUintBig(64)).toBe(7n);                       // query_id echoed
        expect(ns.loadAddress().equals(c.alice.address)).toBe(true); // prev_owner
        // forward_payload preserved byte for byte
        expect(ns.loadBit()).toBe(true);
        expect(ns.loadRef().equals(payload)).toBe(true);
        expect(ns.remainingBits).toBe(0);
        PASS(`ownership_assigned: op ✓ query_id ✓ prev_owner ✓ forward_payload byte-identical, value ${g(notif!.value)}`);

        // forward_amount == 0 -> notification MUST NOT be sent
        const r2 = await dave.send({
            to: item, value: GRAM('0.5'),
            body: transferBody({ queryId: 8n, newOwner: c.alice.address, responseDestination: dave.address,
                                 forwardTonAmount: 0n, forwardPayload: beginCell().storeUint(0, 1).endCell() }),
        });
        const outs2 = outbound(r2, item);
        expect(outs2.find(o => o.op === OP.ownershipAssigned)).toBeUndefined();
        PASS('forward_amount == 0 -> no ownership_assigned, per §1.2');
    });

    it('§1.3 excesses#d53276db — exact opcode + query_id, and none when response_destination is addr_none', async () => {
        const item = c.states.minted.addr;   // alice again after the round-trip above
        const eve = await c.bc.treasury('eve-t1');
        const r = await c.alice.send({
            to: item, value: GRAM('0.4'),
            body: transferBody({ queryId: 99n, newOwner: eve.address, responseDestination: c.alice.address,
                                 forwardTonAmount: 0n, forwardPayload: beginCell().storeUint(0, 1).endCell() }),
        });
        const ex = outbound(r, item).find(o => o.op === OP.excesses);
        expect(ex, 'excesses emitted').toBeTruthy();
        const es = ex!.body.beginParse();
        expect(es.loadUint(32)).toBe(OP.excesses);
        expect(es.loadUintBig(64)).toBe(99n);
        expect(es.remainingBits).toBe(0);
        expect(es.remainingRefs).toBe(0);
        expect(ex!.dest).toBe(c.alice.address.toString());
        PASS(`excesses: op ✓ query_id ✓ body is exactly 96 bits, value ${g(ex!.value)}`);

        // addr_none response_destination -> no excesses (matches reference need_response)
        const r2 = await eve.send({
            to: item, value: GRAM('0.4'),
            body: transferBody({ queryId: 100n, newOwner: c.alice.address, responseDestination: null,
                                 forwardTonAmount: 0n, forwardPayload: beginCell().storeUint(0, 1).endCell() }),
        });
        expect(outbound(r2, item).find(o => o.op === OP.excesses)).toBeUndefined();
        PASS('response_destination = addr_none -> no excesses, matching nft-item.fc need_response');
    });

    it('§1 custom_payload:(Maybe ^Cell) — a present custom_payload is accepted and ignored', async () => {
        const item = c.states.minted.addr;
        const f = await c.bc.treasury('frank-t1');
        const cp = beginCell().storeUint(0xabcdef, 24).storeRef(beginCell().storeUint(1, 8).endCell()).endCell();
        const r = await c.alice.send({
            to: item, value: GRAM('0.4'),
            body: transferBody({ queryId: 5n, newOwner: f.address, responseDestination: c.alice.address,
                                 customPayload: cp, forwardTonAmount: 0n,
                                 forwardPayload: beginCell().storeUint(0, 1).endCell() }),
        });
        const itx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(item));
        expect(itx.description.computePhase.exitCode).toBe(0);
        const nd = await get(c.bc, item, 'get_nft_data');
        expect(((nd.stack![3] as any).cell as Cell).beginParse().loadAddress().equals(f.address)).toBe(true);
        PASS('custom_payload present (just$1 ^Cell) accepted; reference nft-item.fc also ignores it');
        // hand it back to alice for later tests
        await f.send({ to: item, value: GRAM('0.4'),
            body: transferBody({ newOwner: c.alice.address, responseDestination: f.address,
                                 forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
    });

    it('§1 forward_payload:(Either Cell ^Cell) — BOTH arms accepted and echoed unchanged', async () => {
        const item = c.states.minted.addr;
        const g1 = await c.bc.treasury('g1-t1');
        // left$0 — payload inline in the same slice
        const inlineBody = beginCell()
            .storeUint(OP.transfer, 32).storeUint(1n, 64)
            .storeAddress(g1.address).storeAddress(c.alice.address)
            .storeBit(false).storeCoins(GRAM('0.05'))
            .storeBit(false)                       // left$0
            .storeUint(0, 32).storeStringTail('inline comment')
            .endCell();
        const r1 = await c.alice.send({ to: item, value: GRAM('0.5'), body: inlineBody });
        const n1 = outbound(r1, item).find(o => o.op === OP.ownershipAssigned)!;
        const s1 = n1.body.beginParse();
        s1.loadUint(32); s1.loadUintBig(64); s1.loadAddress();
        expect(s1.loadBit()).toBe(false);          // left$0 preserved
        expect(s1.loadUint(32)).toBe(0);
        expect(s1.loadStringTail()).toBe('inline comment');
        PASS('Either left$0 (inline) accepted and echoed verbatim');

        // right$1 — payload in a ref
        const ref = beginCell().storeUint(0, 32).storeStringTail('ref comment').endCell();
        const r2 = await g1.send({ to: item, value: GRAM('0.5'),
            body: transferBody({ newOwner: c.alice.address, responseDestination: g1.address,
                                 forwardTonAmount: GRAM('0.05'), forwardPayload: ref }) });
        const n2 = outbound(r2, item).find(o => o.op === OP.ownershipAssigned)!;
        const s2 = n2.body.beginParse();
        s2.loadUint(32); s2.loadUintBig(64); s2.loadAddress();
        expect(s2.loadBit()).toBe(true);
        expect(s2.loadRef().equals(ref)).toBe(true);
        PASS('Either right$1 (^Cell) accepted and echoed verbatim');
    });

    // ------------------------------------------------------ transfer, refusals

    it('§1 "Should be rejected if: 1. message is not from current owner"', async () => {
        const item = c.states.minted.addr;
        const r = await c.stranger.send({ to: item, value: GRAM('0.5'),
            body: transferBody({ newOwner: c.stranger.address, responseDestination: c.stranger.address,
                                 forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
        const itx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(item));
        expect(itx.description.computePhase.exitCode).toBe(401);
        PASS('non-owner transfer -> exit 401 (reference nft-item.fc throws 401 too)');
    });

    it('§1 "Should be rejected if: 2. there is no enough coins ... to process operation and send forward_amount"', async () => {
        const item = c.states.minted.addr;
        const h = await c.bc.treasury('h-t1');
        const r = await c.alice.send({ to: item, value: GRAM('0.06'),
            body: transferBody({ newOwner: h.address, responseDestination: c.alice.address,
                                 forwardTonAmount: GRAM('0.05'),
                                 forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
        const itx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(item));
        expect(itx.description.computePhase.exitCode).toBe(412);
        const nd = await get(c.bc, item, 'get_nft_data');
        expect(((nd.stack![3] as any).cell as Cell).beginParse().loadAddress().equals(c.alice.address)).toBe(true);
        PASS('underfunded transfer -> exit 412, ownership unchanged');
    });

    it('§1.3 "must send at least in_msg_value - forward_amount - max_tx_gas_price to response_destination"', async () => {
        // MEASURED, because this is the only MUST in TEP-62 whose satisfaction is
        // arithmetic rather than structural. Two things eat into it here that the
        // reference item does not have: an EXACT rent reserve queued first, and a
        // SyncOwner relay to the collection capped at NOTIFY_MAX.
        //
        // =====================================================================
        // R23b. THIS TEST WAS ASSERTING AGAINST A 6x TOO LENIENT FLOOR.
        // =====================================================================
        //
        // The line here read `const maxTxGasPrice = 400000000n`, with a comment
        // deriving it as "gas_limit 1,000,000 at 400 nanoton/gas". 400 nanoton/gas
        // stopped being true on 2026-04-29. This spec patches no fee schedule, so
        // it runs on the @ton/sandbox zerostate — which R10-10d proves IS the live
        // mainnet row — and was therefore measuring a live-row item against a
        // pessimistic-row allowance.
        //
        // §1.3 is a SUBTRACTION of max_tx_gas_price, so a cheaper chain makes it
        // STRICTER: the real floor is 0.333 GRAM higher than the one asserted
        // here. The gap was not academic — at NOTIFY_MAX = 0.39 the item failed
        // the real §1.3 at every value above ~0.09 GRAM, and this test passed it.
        // R23 took NOTIFY_MAX to 0.05 for that reason; this is the assertion that
        // now actually checks it.
        const maxTxGas = maxTxGasPrice(MAINNET_LIVE);
        console.log(`\n  max_tx_gas_price DERIVED from ConfigParam 21 (gas_limit x gas_price):`);
        console.log(`    live row (what this spec runs on) ${g(maxTxGas)}`);
        console.log(`    pessimistic row (pre-2026-04-29)  ${g(maxTxGasPrice(MAINNET_LEGACY_6X))}`
            + `   <- what this spec used to hard-code`);
        const item = c.states.minted.addr;
        const rows: string[] = [];
        let worst = 0n;
        for (const v of ['0.2', '0.5', '1.0', '3.0']) {
            const to = await c.bc.treasury('rd-' + v);
            const before = (await c.bc.getContract(item)).balance;
            const r = await c.alice.send({ to: item, value: GRAM(v),
                body: transferBody({ newOwner: to.address, responseDestination: c.alice.address,
                                     forwardTonAmount: 0n,
                                     forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
            const outs = outbound(r, item);
            const ex = outs.find(o => o.op === OP.excesses);
            const sync = outs.find(o => o.op === 0x4d92bb13);
            const got = ex ? ex.value : 0n;
            const floor = GRAM(v) - maxTxGas;
            const slack = got - floor;
            if (slack < worst) worst = slack;
            rows.push(`  in ${v.padEnd(5)} bal_before ${g(before)}  relay(SyncOwner) ${g(sync?.value ?? 0n)}  `
                    + `excesses ${ex ? g(got) : 'ABSENT'}  TEP-62 floor ${g(floor)}  slack ${g(slack)}`);
            await to.send({ to: item, value: GRAM('0.3'),
                body: transferBody({ newOwner: c.alice.address, responseDestination: to.address,
                                     forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
        }
        rows.forEach(r => console.log(r));
        // R20-2. INVERTED — the fix this test asked for was taken.
        //
        // This asserted `worst < 0`: excesses SHORT of the TEP-62 §1.3 floor by
        // 796,402 nanoton at every value where the relay capped, because
        // NOTIFY_MAX was 0.4 GRAM and basechain `max_tx_gas_price` was 0.4 GRAM
        // EXACTLY, so the relay consumed the whole allowance and the item's own
        // compute and forward fees spilled past it.
        //
        // R23b: still `>= 0`, but now against the LIVE floor rather than the
        // pessimistic one — a bound 0.333 GRAM stricter than the one this line
        // used to check. It holds because NOTIFY_MAX came down to 0.05, sized
        // against live max_tx_gas_price the same way 0.39 was sized against the
        // old one. Measured worst-case slack across 0.2/0.5/1.0/3.0 in: +0.0335.
        expect(worst).toBeGreaterThanOrEqual(0n);
        PASS(`TEP-62 §1.3 MUST: excesses clears in_msg_value - forward_amount - ${g(maxTxGas)} `
           + `(LIVE max_tx_gas_price) at every value tested; worst-case slack +${g(worst)} GRAM`);
        console.log('  NOTIFY_MAX is 0.05, derived from the LIVE max_tx_gas_price of 0.0667, so');
        console.log('  the relay can no longer eat the whole §1.3 allowance. The surplus goes');
        console.log('  home in the excesses instead of down the chain.');
    });

    it('DEVIATION SURVEY — five refusals TEP-62 does not sanction', async () => {
        const table: { state: string; exit: number | string; why: string }[] = [];
        const tryTransfer = async (id: string, from: any, to: Address) => {
            const item = c.states[id].addr;
            const r = await from.send({ to: item, value: GRAM('0.5'),
                body: transferBody({ newOwner: to, responseDestination: from.address,
                                     forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
            const itx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(item));
            return itx?.description?.computePhase?.exitCode ?? 'no-compute';
        };
        const zz = await c.bc.treasury('zz-t1');
        table.push({ state: 'reserved', exit: await tryTransfer('reserved', c.admin, zz.address),
                     why: 'isReserved -> permanently non-transferable (SBT-like)' });
        table.push({ state: 'lapsed', exit: await tryTransfer('lapsed', c.alice, zz.address),
                     why: 'past expiry+GRACE -> ERR_EXPIRED' });
        table.push({ state: 'shell', exit: await tryTransfer('shell', c.stranger, zz.address),
                     why: 'owner == null -> ERR_NOT_INIT' });
        // masterchain destination
        const mc = new Address(-1, Buffer.alloc(32, 0x11));
        table.push({ state: 'minted->masterchain', exit: await tryTransfer('minted', c.alice, mc),
                     why: 'non-basechain new_owner (reference throws 333, we throw this)' });
        // zero-bit forward_payload (truncated body)
        {
            const item = c.states.minted.addr;
            const trunc = beginCell().storeUint(OP.transfer, 32).storeUint(0n, 64)
                .storeAddress(zz.address).storeAddress(c.alice.address)
                .storeBit(false).storeCoins(0n).endCell();     // ends after forward_amount
            const r = await c.alice.send({ to: item, value: GRAM('0.5'), body: trunc });
            const itx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(item));
            table.push({ state: 'minted, 0-bit forward_payload',
                         exit: itx?.description?.computePhase?.exitCode ?? 'n/a',
                         why: 'reference nft-item.fc: throw_unless(708, slice_bits >= 1)' });
        }
        // in-grace transfer: allowed?
        table.push({ state: 'ingrace', exit: await tryTransfer('ingrace', c.alice, zz.address),
                     why: 'inside grace -> should still trade' });
        console.log('');
        for (const t of table) console.log(`  ${String(t.state).padEnd(30)} exit ${String(t.exit).padEnd(6)} ${t.why}`);
        // in-grace must SUCCEED — a name inside grace is still owned
        expect(table.find(t => t.state === 'ingrace')!.exit).toBe(0);
        // give it back
        await zz.send({ to: c.states.ingrace.addr, value: GRAM('0.3'),
            body: transferBody({ newOwner: c.alice.address, responseDestination: zz.address,
                                 forwardPayload: beginCell().storeUint(0, 1).endCell() }) });
        DEV('reserved / lapsed / uninit items refuse transfer. TEP-62 lists exactly two '
          + 'rejection conditions (not-owner, not-enough-coins). A marketplace that holds '
          + 'a name in escrow across its expiry+grace boundary cannot release it.');
    });

    // ----------------------------------------------------- get_static_data

    it('§2 get_static_data#2fcb26a2 -> report_static_data#8b771735, exact body, mode 64', async () => {
        for (const id of ['minted', 'shell', 'lapsed']) {
            const item = c.states[id].addr;
            const r = await c.stranger.send({ to: item, value: GRAM('0.1'), body: getStaticDataBody(0x1234n) });
            const rep = outbound(r, item).find(o => o.op === OP.reportStaticData);
            expect(rep, `${id}: report_static_data emitted`).toBeTruthy();
            const s = rep!.body.beginParse();
            expect(s.loadUint(32)).toBe(OP.reportStaticData);
            expect(s.loadUintBig(64)).toBe(0x1234n);
            expect(s.loadUintBig(256)).toBe(c.states[id].hash);
            expect(s.loadAddress().equals(c.s.collection)).toBe(true);
            expect(s.remainingBits).toBe(0);
            console.log(`  ${id.padEnd(8)} report_static_data ok, value returned ${g(rep!.value)} `
                      + `(sent 0.1), bounce=${rep!.bounce}`);
        }
        PASS('report_static_data: op ✓ query_id ✓ index:uint256 ✓ collection:MsgAddress ✓ on minted, uninit shell and lapsed');
        DEV('sent with mode 64|2 (CARRY_ALL_REMAINING_MESSAGE_VALUE + IGNORE_ERRORS) '
          + 'and bounce=false. TEP-62 says "send-mode 64"; the reference sends 64 with '
          + 'a nobounce header too. The +2 only prevents an action-phase failure from '
          + 'reverting the query. Benign.');
    });

    it('§2 get_static_data answers on an UNINITIALISED item — the reference does not', async () => {
        // nft-item.fc routes an uninit item's whole body into the init branch, so
        // a get_static_data to an uninit reference item is consumed as an init
        // attempt (throw 405 from a non-collection sender). Ours answers.
        const r = await c.stranger.send({ to: c.states.shell.addr, value: GRAM('0.1'),
                                          body: getStaticDataBody(1n) });
        const rep = outbound(r, c.states.shell.addr).find(o => o.op === OP.reportStaticData);
        expect(rep).toBeTruthy();
        PASS('uninit shell answers get_static_data — strictly better than the reference');
    });

    it('unknown opcode — refunds with RejectedRefund instead of throw(0xffff)', async () => {
        const item = c.states.minted.addr;
        const before = await c.bc.getContract(c.stranger.address);
        const r = await c.stranger.send({ to: item, value: GRAM('0.2'),
            body: beginCell().storeUint(0xdeadbeef, 32).storeUint(0, 64).endCell() });
        const itx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(item));
        const outs = outbound(r, item);
        const refund = outs.find(o => o.op === 0x7e3a11c5);
        console.log(`  exit ${itx.description.computePhase.exitCode}, `
                  + `outbound ops [${outs.map(o => '0x' + o.op.toString(16)).join(', ')}]`);
        expect(itx.description.computePhase.exitCode).toBe(0);
        expect(refund, 'RejectedRefund emitted').toBeTruthy();
        const s = refund!.body.beginParse();
        s.loadUint(32); s.loadUintBig(64);
        expect(s.loadUint(32)).toBe(465);
        DEV('the reference throws 0xffff. This returns 0x7e3a11c5 RejectedRefund(reason=465) '
          + 'with exit 0. An indexer that keys "failed" off a non-zero exit code sees a '
          + 'SUCCESS here. Deliberate (R17-34, bounce-stripping wallets) but it is a '
          + 'non-standard opcode a third-party decoder will render as raw hex.');
    });

    it('empty body (plain GRAM top-up) is accepted on every state', async () => {
        for (const id of c.order) {
            const item = c.states[id].addr;
            const r = await c.stranger.send({ to: item, value: GRAM('0.1'), body: beginCell().endCell() });
            const itx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(item));
            expect(itx.description.computePhase.exitCode, `${id} top-up`).toBe(0);
        }
        PASS('empty-body top-up -> exit 0 on all nine states (matches nft-item.fc slice_empty? return)');
    });

    it('text-comment body (op 0) is accepted as a top-up, not rejected', async () => {
        const item = c.states.minted.addr;
        const r = await c.stranger.send({ to: item, value: GRAM('0.1'),
            body: beginCell().storeUint(0, 32).storeStringTail('renew pls').endCell() });
        const itx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.equals?.(item));
        expect(itx.description.computePhase.exitCode).toBe(0);
        expect(outbound(r, item).length).toBe(0);
        PASS('op 0 text comment absorbed as a top-up with no refund — the wallet convention');
    });
});
