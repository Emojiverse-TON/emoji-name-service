/**
 * R30/M3 — THE ITEM'S STATE AXIS x ITS SEVEN OPS x FIVE SENDER CLASSES.
 *
 * The state list is read off `ItemStorage` field by field, not off the docs:
 *
 *   owner        null (deployed shell) | set | set-then-transferred
 *   expiresAt    0 (never) | future | past-but-in-grace | past-grace | 0xFFFFFFFF
 *   isReserved   true | false
 *   syncNonce    0 (no issuance sanctioned it) | >0
 *   records      empty | 1 | at the 8-category cap
 *   balance      above the reserve floor | below it
 *
 * Every reachable combination is built through the REAL path that produces it
 * (a reveal, an admin Mint, a clock warp, a forced balance) so nothing here is a
 * state the chain could not actually be in.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { probe, Outcome, masterchainTwin } from './_probe';
import {
    World, baseWorld, register, deployBareItem, writeRecords, adminMintItem,
    importReserved, warp, setBalance, GRAM, YEAR, GRACE, NAME, NAME2, SINGLE,
} from './_world';
import {
    transferBody, itemSetRecordBody, resyncOwnerBody, getStaticDataBody,
    itemUpdateExpiryBody, initOrReassignBody, itemAddress,
} from '../../../wrappers/EmojiNft';
import { walletRecordCell, catId } from '../../../wrappers/EmojiResolverV2';
import { regNameHash } from '../../../wrappers/EmojiRegistrarV4';
import { ITEM_CODE } from '../../../tests/_fixture';

const log = (s = '') => console.log('  ' + s);

interface Cell1 { state: string; op: string; sender: string; exit: any; refund: any; back: bigint; state2: boolean; }

describe('R30/M3 — item state x op x sender', () => {
    let w: World;
    let snaps: Record<string, any> = {};
    let addrs: Record<string, Address> = {};
    let owners: Record<string, Address> = {};

    beforeAll(async () => {
        w = await baseWorld();

        // --- s1 active: a normally registered name, alice, +2y, nonce 1, 0 records
        const r = await register(w, { name: NAME, salt: 1n });
        addrs.active = r.item; owners.active = w.alice.address;
        snaps.active = w.bc.snapshot();

        // --- s2 records1 / s3 records8
        await writeRecords(w, r.item, w.alice, 1);
        addrs.records1 = r.item; owners.records1 = w.alice.address;
        snaps.records1 = w.bc.snapshot();
        await writeRecords2(w, r.item, w.alice, 1, 8);
        addrs.records8 = r.item; owners.records8 = w.alice.address;
        snaps.records8 = w.bc.snapshot();

        // --- s4 grace: past expiry, inside the 90-day grace
        await w.bc.loadFrom(snaps.active);
        warp(w, 2 * YEAR + 10);
        addrs.grace = r.item; owners.grace = w.alice.address;
        snaps.grace = w.bc.snapshot();

        // --- s5 lapsed: past expiry + grace
        await w.bc.loadFrom(snaps.active);
        warp(w, 2 * YEAR + GRACE + 10);
        addrs.lapsed = r.item; owners.lapsed = w.alice.address;
        snaps.lapsed = w.bc.snapshot();

        // --- s6 lowbal: active, item balance forced under ITEM_MIN_STORAGE
        await w.bc.loadFrom(snaps.active);
        await setBalance(w.bc, r.item, 30_000_000n);          // 0.03 < 0.05 floor
        addrs.lowbal = r.item; owners.lowbal = w.alice.address;
        snaps.lowbal = w.bc.snapshot();

        // --- s7 bare: a deployed but never-issued shell (owner == null)
        await w.bc.loadFrom(snaps.active);
        addrs.bare = await deployBareItem(w, 0xba7e1n);
        owners.bare = w.alice.address;                        // nobody, really
        snaps.bare = w.bc.snapshot();

        // --- s8 orphan0: collection-admin Mint, syncNonce 0, never sanctioned
        await w.bc.loadFrom(snaps.active);
        addrs.orphan0 = await adminMintItem(w, 0x0f1n,
                                            w.alice.address, w.bc.now! + YEAR);
        owners.orphan0 = w.alice.address;
        snaps.orphan0 = w.bc.snapshot();

        // --- s9 reserved: a reserved permanent single held by alice
        await w.bc.loadFrom(snaps.active);
        const res = await importReserved(w, SINGLE, w.alice.address);
        addrs.reserved = res.item; owners.reserved = w.alice.address;
        snaps.reserved = w.bc.snapshot();

        // --- s10 neverExpires: admin Mint at the collection with expiresAt == 0
        await w.bc.loadFrom(snaps.active);
        addrs.neverExpires = await adminMintItem(w, 0x0e0n, w.alice.address, 0);
        owners.neverExpires = w.alice.address;
        snaps.neverExpires = w.bc.snapshot();
    }, 900_000);

    async function writeRecords2(ww: World, item: Address, o: any, from: number, to: number) {
        for (let i = from; i < to; i++) {
            await o.send({ to: item, value: GRAM('0.05'),
                body: itemSetRecordBody({ category: catId('r30-cat-' + i), record: walletRecordCell(o.address) }) });
        }
    }

    it('the full item matrix', async () => {
        const states = Object.keys(snaps);
        const bodies: [string, (s: string) => Cell][] = [
            ['transfer', () => transferBody({ newOwner: w.bob.address, responseDestination: w.alice.address })],
            ['get_static_data', () => getStaticDataBody()],
            ['resync_owner', () => resyncOwnerBody()],
            ['set_record', () => itemSetRecordBody({ category: catId('probe'), record: walletRecordCell(w.bob.address) })],
            ['set_record delete', () => itemSetRecordBody({ category: catId('r30-cat-0'), record: null })],
            ['change_dns_record', () => beginCell().storeUint(0x4eb1f0f9, 32).storeUint(0, 64)
                .storeUint(catId('wallet'), 256).storeRef(walletRecordCell(w.bob.address)).endCell()],
            ['change_dns key0 (renew)', () => beginCell().storeUint(0x4eb1f0f9, 32).storeUint(0, 64)
                .storeUint(0, 256).endCell()],
            ['init_or_reassign', () => initOrReassignBody({
                owner: w.bob.address, expiresAt: w.bc.now! + YEAR, isReserved: false,
                emojiCount: 2, syncNonce: 9, content: beginCell().storeStringTail('x').endCell(),
                authoritative: true, adopt: false })],
            ['update_expiry', () => itemUpdateExpiryBody({
                newExpiresAt: w.bc.now! + 3 * YEAR, authoritative: true, syncNonce: 1 })],
            ['empty body', () => beginCell().endCell()],
            ['comment op0', () => beginCell().storeUint(0, 32).storeStringTail('hello').endCell()],
            ['unknown op', () => beginCell().storeUint(0xabcd1234, 32).storeUint(0, 64).endCell()],
        ];
        const rows: Cell1[] = [];
        for (const st of states) {
            const item = addrs[st];
            const senders: [string, Address][] = [
                ['owner', owners[st]],
                ['stranger', w.mallory.address],
                ['collection', w.collection],
                ['registrar', w.registrar],
                ['self', item],
            ];
            log(''); log(`### state = ${st}`);
            for (const [opName, mk] of bodies) {
                for (const [sname, from] of senders) {
                    await w.bc.loadFrom(snaps[st]);
                    const r = await probe(w.bc, { from, to: item, value: GRAM('0.3'), body: mk(st), bounce: false });
                    rows.push({ state: st, op: opName, sender: sname, exit: r.exit,
                                refund: r.refundReason, back: r.valueBack, state2: r.stateChanged });
                    log(`  ${opName.padEnd(24)} ${sname.padEnd(11)} exit=${String(r.exit).padStart(5)} `
                        + `refund=${String(r.refund ?? r.refundReason ?? '-').padStart(5)} back=${r.valueBack}`
                        + `${r.stateChanged ? ' STATE' : ''}`);
                }
            }
        }
        // machine checks over the whole grid
        const exit9 = rows.filter((x) => x.exit === 9 && x.sender !== 'collection');
        log(''); log(`exit-9 rows from a non-collection sender: ${exit9.length}`);
        for (const e of exit9) log(`  ${e.state}/${e.op}/${e.sender}`);
        expect(exit9).toEqual([]);

        // a stranger must never move an item's storage
        const strangerWrote = rows.filter((x) => x.sender === 'stranger' && x.state2
            && !['resync_owner'].includes(x.op));
        log(`stranger-caused storage writes: ${strangerWrote.length}`);
        for (const e of strangerWrote) log(`  ${e.state}/${e.op}`);
        expect(strangerWrote).toEqual([]);

        // refusals that absorb, tabulated by (op, exit)
        const absorbed = new Map<string, number>();
        for (const x of rows) {
            if ((x.exit ?? 0) !== 0 && x.back === 0n) {
                const k = `${x.op} exit=${x.exit}`;
                absorbed.set(k, (absorbed.get(k) ?? 0) + 1);
            }
        }
        log(''); log('refusals that absorbed the whole attachment (non-bounceable):');
        for (const [k, n] of [...absorbed].sort()) log(`  ${k.padEnd(40)} ${n} rows`);
        expect(rows.length).toBeGreaterThan(400);
    }, 1_800_000);
});
