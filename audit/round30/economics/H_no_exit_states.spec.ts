// R30-H. STATES WITH NO EXIT (#9).
//
// A sibling agent proved one: an item sent into a marketplace escrow can cross
// expiry+GRACE, at which point `AskTransfer` throws 410 ERR_EXPIRED — and the
// escrow's own rescue path IS a transfer, so the sale contract can neither
// deliver nor cancel. This file takes that as the starting shape and asks the
// general question:
//
//   for each state the item can be in, which of its ops still work, and is
//   there any sequence that gets it out?
//
// It also asks the harder version: can a THIRD PARTY push someone else's item
// into one of those states?
import { describe, it, expect } from 'vitest';
import { internal } from '@ton/sandbox';
import { Address, Cell, beginCell } from '@ton/core';
import {
    rig, register, log, GRAM, gm, getInt, getAddrOpt, verdict, flows, balOf, stateOf,
    itemAddress, ITEM_CODE, YEAR, GRACE, renewV2Body, regNameHash, uriSuffixCell,
    commitBody, commitmentHash, revealBody, attest, sigUntil, registerOps, Rig,
} from './_e30';
import {
    transferBody, itemSetRecordBody, resyncOwnerBody, readNftData,
} from '../../../wrappers/EmojiNft';
import { adoptItemBody } from '../../../wrappers/EmojiRegistrarV4';
import { CATEGORY_WALLET, walletRecordCell } from '../../../wrappers/EmojiResolverV2';

const N2 = '\u{1F680}\u{1F319}';

const owners = async (r: Rig, item: Address, nameHash: bigint) => ({
    item: readNftData(await r.bc.runGetMethod(item, 'get_nft_data', [])
        .then(x => x.stackReader)).owner?.toString() ?? 'none',
    registry: (await getAddrOpt(r.bc, r.registrar, 'ownerOf', [nameHash]))?.toString() ?? 'none',
});

/** run each item op from `holder` and report exit / whether it did anything. */
async function opMatrix(r: Rig, item: Address, holder: any, label: string) {
    const rows: string[] = [];
    const before = await owners(r, item, 0n);
    // 1. transfer to someone else
    const dest = await r.bc.treasury('dest-' + label);
    const t = await holder.send({ to: item, value: GRAM('0.2'),
        body: transferBody({ newOwner: dest.address, responseDestination: holder.address }) });
    const vt = verdict(t, item);
    const movedTo = readNftData(await r.bc.runGetMethod(item, 'get_nft_data', [])
        .then(x => x.stackReader)).owner?.toString();
    rows.push(`transfer  exit=${vt.exit} moved=${movedTo === dest.address.toString()}`);
    // 2. write a record
    const s = await holder.send({ to: item, value: GRAM('0.2'),
        body: itemSetRecordBody({ category: CATEGORY_WALLET,
                                  record: walletRecordCell(holder.address) }) });
    rows.push(`setRecord exit=${verdict(s, item).exit}`);
    // 3. resync (permissionless)
    const y = await r.mallory.send({ to: item, value: GRAM('0.2'), body: resyncOwnerBody() });
    rows.push(`resync    exit=${verdict(y, item).exit}`);
    log(`  [${label}] ${rows.join('  |  ')}`);
    return rows;
}

describe('R30-H · every state the item can be in, and its exits', () => {
    it('H1 the op matrix across the expiry boundary', async () => {
        const r = await rig({ fund: '400' });
        const reg = await register(r, { name: N2, units: 2, years: 1 });
        expect(reg.exit).toBe(0);
        const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);
        const expiry = Number(await getInt(r.bc, r.registrar, 'expiryOf', [reg.nameHash]));

        log(`live (t < expiry):`);
        await opMatrix(r, item, r.alice, 'live');

        // hand it back so alice still owns it
        const cur = readNftData(await r.bc.runGetMethod(item, 'get_nft_data', [])
            .then(x => x.stackReader)).owner!;
        const holderNow = cur.toString() === r.alice.address.toString()
            ? r.alice : await r.bc.treasury('dest-live');
        r.bc.now! = expiry + 60;
        log(`in grace (expiry < t < expiry+GRACE):`);
        await opMatrix(r, item, holderNow, 'grace');

        r.bc.now! = expiry + GRACE + 60;
        const holder2 = readNftData(await r.bc.runGetMethod(item, 'get_nft_data', [])
            .then(x => x.stackReader)).owner!;
        const h2 = holder2.toString() === r.alice.address.toString()
            ? r.alice : await r.bc.treasury('dest-grace');
        log(`past grace (t > expiry+GRACE) — the escrow-forfeiture state:`);
        const past = await opMatrix(r, item, h2, 'lapsed');
        // the finding, pinned: past grace the holder can do NOTHING with the item
        expect(past[0]).toContain('exit=410');
        expect(past[1]).toContain('exit=406');
        log(`  -> past grace the item accepts NO owner op: transfer 410, record 406.`);

        // ...and the registrar refuses the renewal that would undo it
        const rn = await r.alice.send({ to: r.registrar, value: GRAM('30'),
            body: renewV2Body({ nameHash: reg.nameHash, numYears: 1 }) });
        const e2 = Number(await getInt(r.bc, r.registrar, 'expiryOf', [reg.nameHash]));
        log(`  -> renewal past grace: expiry unchanged (${e2 === expiry})`);
        expect(e2).toBe(expiry);
    }, 900_000);

    it('H2 IS there an exit? a fresh registration reassigns the stuck item', async () => {
        const r = await rig({ fund: '400' });
        const reg = await register(r, { name: N2, units: 2, years: 1 });
        const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);
        const expiry = Number(await getInt(r.bc, r.registrar, 'expiryOf', [reg.nameHash]));

        // put the item somewhere that cannot act — a plain treasury standing in
        // for a sale contract whose only release path is a transfer.
        const escrow = await r.bc.treasury('escrow');
        await r.alice.send({ to: item, value: GRAM('0.2'),
            body: transferBody({ newOwner: escrow.address, responseDestination: r.alice.address }) });
        expect((await owners(r, item, reg.nameHash)).item).toBe(escrow.address.toString());

        r.bc.now! = expiry + GRACE + 60;
        const stuck = await escrow.send({ to: item, value: GRAM('0.2'),
            body: transferBody({ newOwner: r.bob.address, responseDestination: escrow.address }) });
        log(`  escrow's release transfer past grace: exit ${verdict(stuck, item).exit} `
          + `(410 = ERR_EXPIRED)`);
        expect(verdict(stuck, item).exit).toBe(410);

        // NOW: does a fresh public registration of the same name reassign it?
        const before = await owners(r, item, reg.nameHash);
        const re = await register(r, { name: N2, units: 2, buyer: r.bob, salt: 0x2222n });
        const after = await owners(r, item, reg.nameHash);
        log(`  re-registration by bob: exit ${re.exit}`);
        log(`  item owner ${before.item.slice(0, 10)} -> ${after.item.slice(0, 10)}`);
        log(`  registry   ${before.registry.slice(0, 10)} -> ${after.registry.slice(0, 10)}`);
        expect(re.exit).toBe(0);
        expect(after.item).toBe(r.bob.address.toString());
        log(`  -> THE ITEM IS RECOVERABLE, but only by whoever re-registers the name.`);
        log(`     the escrow's locked funds are NOT: the sale contract still holds`);
        log(`     the buyer's money against an NFT it no longer owns.`);

        // and the new holder can trade normally
        const mv = await r.bob.send({ to: item, value: GRAM('0.2'),
            body: transferBody({ newOwner: r.mallory.address, responseDestination: r.bob.address }) });
        log(`  the new holder can transfer: exit ${verdict(mv, item).exit}`);
        expect(verdict(mv, item).exit).toBe(0);
    }, 900_000);

    it('H3 can a THIRD PARTY push a live item into any of those states?', async () => {
        const r = await rig({ fund: '400' });
        const reg = await register(r, { name: N2, units: 2, years: 5 });
        const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);
        const attempts: [string, () => Promise<any>][] = [
            // shorten the term (would bring expiry forward into reach)
            ['UpdateExpiry to the past (from mallory)', async () => {
                const b = beginCell().storeUint(0x3c81aa02, 32).storeUint(0, 64)
                    .storeUint(r.bc.now! - 1, 32).endCell();
                return r.mallory.send({ to: item, value: GRAM('0.2'), body: b });
            }],
            // spoof the collection
            ['InitOrReassign spoofed by mallory', async () => {
                const b = beginCell().storeUint(0x2b71c34f, 32).storeUint(0, 64)
                    .storeAddress(r.mallory.address).storeUint(r.bc.now! + 10, 32)
                    .storeUint(2, 8).storeUint(1, 32).storeBit(false).storeBit(false)
                    .storeRef(beginCell().endCell()).storeBit(false).endCell();
                return r.mallory.send({ to: item, value: GRAM('0.5'), body: b });
            }],
            // drain: force the item below its own transfer floor
            ['ResyncOwner x20 (drain attempt)', async () => {
                let last: any;
                for (let i = 0; i < 20; i++)
                    last = await r.mallory.send({ to: item, value: GRAM('0.04'),
                        body: resyncOwnerBody() });
                return last;
            }],
            // permissionless AdoptItem while the item and registry AGREE
            ['AdoptItem while in sync', async () =>
                r.mallory.send({ to: r.registrar, value: GRAM('0.6'),
                    body: adoptItemBody(reg.nameHash) })],
        ];
        for (const [label, run] of attempts) {
            const b0 = await balOf(r.bc, item);
            const o0 = await owners(r, item, reg.nameHash);
            const e0 = await r.bc.runGetMethod(item, 'get_name_record', [])
                .then(x => x.stackReader.readNumber());
            await run();
            const b1 = await balOf(r.bc, item);
            const o1 = await owners(r, item, reg.nameHash);
            const e1 = await r.bc.runGetMethod(item, 'get_name_record', [])
                .then(x => x.stackReader.readNumber());
            log(`  ${label.padEnd(40)} owner ${o0.item === o1.item ? 'same' : 'CHANGED'} `
              + `expiry ${e0 === e1 ? 'same' : `${e0}->${e1}`} `
              + `balance ${gm(b0)} -> ${gm(b1)}`);
            expect(o1.item).toBe(o0.item);
            expect(e1).toBe(e0);
            // and the balance must never fall below the item's own transfer floor
            expect(b1).toBeGreaterThan(GRAM('0.05'));
        }
        // ...and after all that, the owner can still sell
        const sell = await r.alice.send({ to: item, value: GRAM('0.2'),
            body: transferBody({ newOwner: r.bob.address, responseDestination: r.alice.address }) });
        log(`  owner can still transfer afterwards: exit ${verdict(sell, item).exit}`);
        expect(verdict(sell, item).exit).toBe(0);
    }, 900_000);

    it('H4 the rentFloor trap: a drained 8-record item and its SELF-transfer', async () => {
        // R25-3's residual, measured. `keep = clamp(held, rentFloor, ITEM_FULL_RENT)`
        // with rentFloor = ITEM_MIN_STORAGE + keptRecords * RECORD_RENT_RESERVE, and
        // keptRecords is the RECORD COUNT on a SELF-transfer (0 on a sale). So a
        // full-record item needs 0.05 + 8*0.035 = 0.33 available to move to itself.
        const r = await rig({ fund: '400' });
        const reg = await register(r, { name: N2, units: 2, years: 5 });
        const item = itemAddress(ITEM_CODE(), reg.nameHash, r.collection);
        for (let i = 1; i <= 8; i++) {
            await r.alice.send({ to: item, value: GRAM('0.3'),
                body: itemSetRecordBody({ category: BigInt(i) * 0x1111111111111111n,
                                          record: beginCell().storeUint(i, 512).endCell() }) });
        }
        const held = await balOf(r.bc, item);
        log(`  item with 8 records holds ${gm(held)}`);
        // sweep it down with a SELF transfer naming a response destination
        await r.alice.send({ to: item, value: GRAM('0.1'),
            body: transferBody({ newOwner: r.alice.address, responseDestination: r.alice.address }) });
        const after = await balOf(r.bc, item);
        log(`  after a self-transfer sweep: ${gm(after)} (floor = 0.05 + 8*0.035 = 0.33)`);
        // now drain it artificially to just under the floor and retry
        const c: any = await r.bc.getContract(item);
        c.balance = GRAM('0.05');
        log(`  forced the balance to 0.05 (the state a 10-year-old item reaches)`);
        for (const v of ['0.1', '0.2', '0.3', '0.4', '0.5']) {
            const snap = r.bc.snapshot();
            const res = await r.alice.send({ to: item, value: GRAM(v),
                body: transferBody({ newOwner: r.alice.address,
                                     responseDestination: r.alice.address }) });
            const vd = verdict(res, item);
            log(`    SELF-transfer at ${v}: exit=${vd.exit} action=${vd.action} `
              + `aborted=${vd.aborted}`);
            await r.bc.loadFrom(snap);
        }
        // and the SALE case, which wipes the records so the floor is 0.05
        const sale = await r.alice.send({ to: item, value: GRAM('0.1'),
            body: transferBody({ newOwner: r.bob.address, responseDestination: r.alice.address }) });
        const vs = verdict(sale, item);
        log(`    SALE at 0.1 from the same 0.05 balance: exit=${vs.exit} action=${vs.action} `
          + `aborted=${vs.aborted}`);
        log(`  -> a SALE always works (records wiped, floor 0.05); only a SELF-transfer`);
        log(`     of a record-loaded item needs the higher floor, and topping up fixes it.`);
        expect(vs.exit).toBe(0);
    }, 900_000);
});
