/**
 * R28/A — THE SELF-TRANSFER RESERVE FLOOR: WHERE IT ABORTS, AND WHAT A FIX WOULD
 * HAVE TO DO.
 *
 * THE SHAPE OF THE THING (`emoji_nft_item.tolk`, `AskTransfer`):
 *
 *     val keptRecords = ownerChanged ? 0 : (storage.recordCount as int);
 *     val rentFloor   = ITEM_MIN_STORAGE + keptRecords * RECORD_RENT_RESERVE;
 *     var keep        = getOriginalBalance() - in.valueCoins;      // "held"
 *     if (keep > ITEM_FULL_RENT) { keep = ITEM_FULL_RENT; }
 *     if (keep < rentFloor)      { keep = rentFloor; }             // clamped UP
 *     reserveGramsOnBalance(keep, EXACT_AMOUNT | BOUNCE_ON_ACTION_FAIL);
 *
 * On a SALE `keptRecords` is 0 by construction, so the floor is 0.05. On a
 * SELF-transfer of an 8-record item it is 0.05 + 8 x 0.035 = 0.33, and if the
 * item's own balance has decayed below that the EXACT reserve asks for money the
 * item does not have: action 37, compute exit 0, aborted, ownership unchanged —
 * which a marketplace reads as success.
 *
 * WHAT THIS SPEC MEASURES, AND WHY EACH PART IS HERE:
 *
 *   A1  the abort boundary as a function of RECORD COUNT, on the self-transfer
 *       path and on the sale path, at both real wallet values and on BOTH fee
 *       schedules. R27/NFT-15 bisected only the 0-record case; the whole point
 *       of the finding is that the floor SCALES with records.
 *   A2  the boundary converted into YEARS at both published param-18 storage
 *       rows, against MAX_TOTAL_TERM = 10 y. This is the number that decides
 *       whether the state is reachable at all.
 *   A3  does a RENEWAL top the item back up? If it does, the decay clock is not
 *       ten years long — it is one renewal interval long — and the exposure
 *       shrinks by however much a renewal carries.
 *   A4  THE CONTROL ON THE PROPOSED FIX. The proposal is
 *          if (keep < rentFloor) { keep = min(rentFloor, held + inValue - MIN_TRANSFER_GAS); }
 *       This measures the money the handler still has to spend AFTER the
 *       reserve — the SyncOwner relay, the ownership_assigned notify and their
 *       forward fees — because if that exceeds `MIN_TRANSFER_GAS` the proposed
 *       clamp does not cure the abort, it MOVES it from the reserve action to a
 *       send action, with the identical user-visible symptom.
 */
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import { deployStack, GRAM, registerOps, attest, sigUntil, wireCollection, YEAR } from '../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, regNameHash, uriSuffixCell, renewV2Body,
} from '../../wrappers/EmojiRegistrarV4';
import { itemSetRecordBody } from '../../wrappers/EmojiNft';
import { walletRecordCell } from '../../wrappers/EmojiResolverV2';
import {
    applyFeeSchedule, MAINNET_LIVE, MAINNET_LEGACY_6X, FeeSchedule, gm,
} from '../../tests/_chainfees';
import { createHash } from 'crypto';

const log = (s = '') => console.log('  ' + s);
const catOf = (s: string) => BigInt('0x' + createHash('sha256').update(s, 'utf8').digest('hex'));

// --- the contract's own constants, quoted so the spec cannot drift from them --
const ITEM_MIN_STORAGE = 50_000_000n;      // 0.05
const RECORD_RENT_RESERVE = 35_000_000n;   // 0.035
const ITEM_FULL_RENT = 480_000_000n;       // 0.48
const MIN_TRANSFER_GAS = 20_000_000n;      // 0.02
const MAX_TOTAL_TERM_Y = 10;

// --- wallet values, transcribed (see audit/round20/wallets/_w20.ts) ----------
const TONKEEPER = { transfer: toNano('0.05'), fwd: 1n };
const MYTONWALLET = { transfer: toNano('0.1'), fwd: 1n };

/**
 * The two published param-18 storage rows, as GRAM/year for a worst-case item,
 * re-quoted from the R22-1/R25 derivation in `emoji_nft_item.tolk`. `perRecord`
 * is the marginal cost of one MAXIMAL record, so an N-record item's rent is
 * `bare + N * perRecord`.
 */
const STORAGE_ROWS = [
    { name: 'param-18 PESSIMISTIC (bit 1 / cell 500)', bare: 0.020002, perRecord: 0.003510 },
    { name: 'param-18 LIVE (5.85x cheaper)', bare: 0.020002 / 5.85, perRecord: 0.003510 / 5.85 },
];

function transferBodyRaw(newOwner: Address, response: Address | null, fwd: bigint) {
    return beginCell().storeUint(0x5fcc3d14, 32).storeUint(0n, 64)
        .storeAddress(newOwner).storeAddress(response)
        .storeBit(false).storeCoins(fwd).storeBit(false).endCell();
}

interface World {
    bc: Blockchain;
    item: Address;
    alice: any;
    bob: any;
    s: any;
    hash: bigint;
}

/** One registered name held by alice, with `records` maximal records written. */
async function world(sched: FeeSchedule, records: number): Promise<World> {
    const s = await deployStack({ withResolver: false });
    applyFeeSchedule(s.bc, sched);
    await wireCollection(s);
    const alice = await s.bc.treasury('aliceA28');
    const bob = await s.bc.treasury('bobA28');

    const name = '\u{1F680}\u{1F319}';                       // 🚀🌙
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, 0x28n, alice.address)) });
    s.bc.now! += 120;
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: 2n } as any, { type: 'int', value: 5n } as any]))
        .stackReader.readBigNumber();
    const ops = await registerOps(s.bc, s.registrar, name);
    await alice.send({
        to: s.registrar, value: price + ops + GRAM('1'),
        body: revealBody({ nameHash: h, salt: 0x28n, emojiCount: 2, numYears: 5,
                           newOwner: alice.address, name, content,
                           signature: attest(h, 2, content, s.signer.secretKey, sigUntil(s.bc),
                                             s.registrar, alice.address) }),
    });
    const item = s.itemAddr(h);

    // The heaviest record the item accepts is 4 cells / 4,092 bits
    // (ERR_RECORD_TOO_BIG). Records only matter here through `recordCount`, so a
    // modest TEP-81 wallet record is enough and keeps the fixture fast.
    const cats = ['wallet', 'site', 'storage', 'dns_next_resolver_NOT', 'a', 'b', 'c', 'd'];
    for (let i = 0; i < records; i++) {
        const rec = walletRecordCell(alice.address);   // dns_smc_address#9fd3
        const r = await alice.send({ to: item, value: toNano('0.05'),
            body: itemSetRecordBody({ category: catOf(cats[i]), record: rec }) });
        const tx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.toString() === item.toString());
        const exit = tx?.description?.computePhase?.exitCode;
        if (exit !== 0) throw new Error(`SetRecord ${i} failed with exit ${exit}`);
    }
    const rc = Number((await s.bc.runGetMethod(item, 'get_records')).stack[0] as any ? 0 : 0);
    void rc;
    return { bc: s.bc, item, alice, bob, s, hash: h };
}

async function recordCount(bc: Blockchain, item: Address) {
    const r = await bc.runGetMethod(item, 'get_records');
    return Number((r.stack[0] as any).value);
}

async function ownerOf(bc: Blockchain, item: Address): Promise<string> {
    const r = await bc.runGetMethod(item, 'get_nft_data');
    const s = ((r.stack[3] as any).cell as Cell).beginParse();
    return s.remainingBits === 2 ? 'none' : s.loadAddress().toString();
}

/** Set the item's balance to `bal`, fire one transfer, report the outcome. */
async function attempt(w: World, bal: bigint, to: Address, value: bigint, fwd: bigint) {
    (await w.bc.getContract(w.item)).balance = bal;
    const before = await ownerOf(w.bc, w.item);
    const r = await w.alice.send({ to: w.item, value,
        body: transferBodyRaw(to, w.alice.address, fwd) });
    const tx = r.transactions.find((t: any) => t.inMessage?.info?.dest?.toString() === w.item.toString());
    const after = await ownerOf(w.bc, w.item);
    return {
        exit: tx?.description?.computePhase?.exitCode as number | undefined,
        action: tx?.description?.actionPhase?.resultCode as number | undefined,
        aborted: !!tx?.description?.aborted,
        moved: after !== before || to.toString() === before,   // self-transfer: "moved" == it did not revert
        ok: tx?.description?.aborted !== true
            && (tx?.description?.computePhase?.exitCode ?? -1) === 0,
        endBalance: (await w.bc.getContract(w.item)).balance,
    };
}

/** Highest balance that still ABORTS, lowest that works. 0.0001 GRAM precision. */
async function bisect(sched: FeeSchedule, records: number, self: boolean, value: bigint, fwd: bigint) {
    const probe = async (bal: bigint) => {
        const w = await world(sched, records);
        const dest = self ? w.alice.address : w.bob.address;
        return (await attempt(w, bal, dest, value, fwd)).ok;
    };
    let lo = 0n, hi = toNano('0.45');
    if (await probe(lo)) return { lo: -1n, hi: 0n };            // works even at zero
    if (!(await probe(hi))) return { lo: hi, hi: -1n };          // never works
    while (hi - lo > 200_000n) {
        const mid = (lo + hi) / 2n;
        if (await probe(mid)) hi = mid; else lo = mid;
    }
    return { lo, hi };
}

describe('R28/A1 · the abort boundary scales with recordCount', () => {
    for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
        it(`self vs sale, 0 / 1 / 8 records @ ${sched.name}`, async () => {
            log();
            log(`fee row: ${sched.name}`);
            log();
            log('path   recs  wallet       floor asked | highest bal that ABORTS | lowest that WORKS');
            log('-------|-----|-------------|-------------|-------------------------|------------------');
            const out: Record<string, bigint> = {};
            for (const records of [0, 1, 8]) {
                for (const self of [true, false]) {
                    for (const [wname, v, fwd] of [
                        ['Tonkeeper 0.05', TONKEEPER.transfer, TONKEEPER.fwd],
                        ['MyTonWallet 0.1', MYTONWALLET.transfer, MYTONWALLET.fwd],
                    ] as [string, bigint, bigint][]) {
                        const floor = ITEM_MIN_STORAGE + (self ? BigInt(records) : 0n) * RECORD_RENT_RESERVE;
                        const { lo, hi } = await bisect(sched, records, self, v, fwd);
                        const key = `${self ? 'self' : 'sale'}/${records}/${wname}`;
                        out[key] = hi;
                        log(`${(self ? 'SELF' : 'sale').padEnd(7)}|${String(records).padStart(4)} |`
                          + ` ${wname.padEnd(12)}|  ${gm(floor)} |`
                          + ` ${(lo < 0n ? 'never aborts' : gm(lo)).padEnd(24)}|`
                          + ` ${hi < 0n ? 'NEVER WORKS' : gm(hi)}`);
                    }
                }
            }
            log();
            // The sale path must be identical at every record count: a sale wipes
            // the records in the same transaction, so `keptRecords` is 0.
            expect(out['sale/0/Tonkeeper 0.05']).toBe(out['sale/8/Tonkeeper 0.05']);
            // The self path must NOT be: this is the finding.
            expect(out['self/8/Tonkeeper 0.05']).toBeGreaterThan(out['self/0/Tonkeeper 0.05']);
        }, 1_800_000);
    }
});

describe('R28/A2 · the boundary in YEARS, at both storage rows', () => {
    it('is the aborting state reachable inside MAX_TOTAL_TERM?', async () => {
        // Boundaries measured at MAINNET_LIVE gas (A1 prints both rows; the gas
        // row moves the boundary by well under a year of rent, and the STORAGE
        // row is what moves the clock).
        const rows: { label: string; records: number; self: boolean }[] = [
            { label: 'SALE  (any record count)', records: 8, self: false },
            { label: 'SELF  1 record', records: 1, self: true },
            { label: 'SELF  8 records', records: 8, self: true },
        ];
        log();
        log('An item is funded at ITEM_FULL_RENT = 0.48 on every issuance door.');
        log('years-to-boundary = (0.48 - boundary) / rent_per_year');
        log();
        for (const st of STORAGE_ROWS) {
            log(st.name);
            for (const r of rows) {
                const { hi } = await bisect(MAINNET_LIVE, r.records, r.self, TONKEEPER.transfer, TONKEEPER.fwd);
                const rent = st.bare + r.records * st.perRecord;
                const years = (Number(ITEM_FULL_RENT - hi) / 1e9) / rent;
                const verdict = years < MAX_TOTAL_TERM_Y
                    ? `REACHABLE inside the 10 y max term`
                    : `unreachable (term caps at ${MAX_TOTAL_TERM_Y} y)`;
                log(`   ${r.label.padEnd(26)} boundary ${gm(hi)}  rent ${rent.toFixed(9)}/y`
                  + `  -> ${years.toFixed(2)} y   ${verdict}`);
            }
            log();
        }
    }, 1_800_000);
});

describe('R28/A3 · does a renewal refill the item?', () => {
    it('RenewName -> UpdateExpiry: what reaches the item', async () => {
        const w = await world(MAINNET_LIVE, 8);
        const bc = w.bc;
        log();
        log(`records on the item: ${await recordCount(bc, w.item)}`);
        // Drain the item to just under the 8-record self-transfer floor.
        (await bc.getContract(w.item)).balance = toNano('0.20');
        log(`item balance forced to ${gm((await bc.getContract(w.item)).balance)}`);
        const before = await attempt(w, toNano('0.20'), w.alice.address, TONKEEPER.transfer, TONKEEPER.fwd);
        log(`self-transfer at 0.20: exit ${before.exit} action ${before.action} aborted ${before.aborted}`);

        (await bc.getContract(w.item)).balance = toNano('0.20');
        const price = (await bc.runGetMethod(w.s.registrar, 'priceRenew',
            [{ type: 'int', value: 2n } as any, { type: 'int', value: 1n } as any]))
            .stackReader.readBigNumber();
        const r = await w.bob.send({ to: w.s.registrar, value: price + GRAM('0.5'),
            body: renewV2Body({ nameHash: w.hash, numYears: 1 }) });
        const regTx = r.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === w.s.registrar.toString());
        const itemTx = r.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === w.item.toString());
        const arrived = itemTx?.inMessage?.info?.type === 'internal'
            ? (itemTx.inMessage.info as any).value.coins as bigint : 0n;
        log(`renew (2 emoji, 1 y) price ${gm(price)}  registrar exit ${regTx?.description?.computePhase?.exitCode}`);
        log(`value that reached the ITEM: ${gm(arrived)}`);
        log(`item balance after renewal:  ${gm((await bc.getContract(w.item)).balance)}`);
        const after = await attempt(w, (await bc.getContract(w.item)).balance,
                                    w.alice.address, TONKEEPER.transfer, TONKEEPER.fwd);
        log(`self-transfer after renewal: exit ${after.exit} action ${after.action} aborted ${after.aborted}`);
    }, 900_000);
});

describe('R28/A4 · what the handler still owes AFTER the reserve', () => {
    it('the proposed `held + inValue - MIN_TRANSFER_GAS` clamp, priced', async () => {
        log();
        log('The reserve is queued FIRST. Everything below is spent from what is LEFT:');
        log('  · SyncOwner relay      value = relayValue(inValue, fwd)  + its forward fee');
        log('  · ownership_assigned   value = forwardTonAmount          + its forward fee');
        log('  · Excesses             CARRY_ALL_BALANCE + IGNORE_ERRORS (cannot fail)');
        log();
        log('So the proposed clamp only cures the abort if');
        log('     relayValue + forwardTonAmount + fwd fees + compute gas  <=  MIN_TRANSFER_GAS (0.02)');
        log();
        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
            const w = await world(sched, 0);
            // A healthy transfer, so every send actually fires, and we can read
            // what each one carried.
            (await w.bc.getContract(w.item)).balance = toNano('0.48');
            const r = await w.alice.send({ to: w.item, value: TONKEEPER.transfer,
                body: transferBodyRaw(w.bob.address, w.alice.address, TONKEEPER.fwd) });
            const itemTx = r.transactions.find((t: any) =>
                t.inMessage?.info?.dest?.toString() === w.item.toString());
            const gas = BigInt(itemTx?.description?.computePhase?.gasFees ?? 0n);

            // `need` — what the handler must have left AFTER the reserve — is not
            // read out of the message headers (the sandbox does not expose an
            // out-message's forward fee), it is DERIVED from the boundary, which
            // is the same number measured from the other side:
            //
            //   at the boundary:  held_b + inValue - gas - floor  ==  need
            //
            // floor is ITEM_MIN_STORAGE on the sale path at any record count.
            const { hi } = await bisect(sched, 0, false, TONKEEPER.transfer, TONKEEPER.fwd);
            const need = hi + TONKEEPER.transfer - gas - ITEM_MIN_STORAGE;
            log(`${sched.name}`);
            log(`   compute gas on a transfer          ${gm(gas)}`);
            log(`   measured sale boundary             ${gm(hi)}`);
            log(`   => need after the reserve          ${gm(need)}`);
            log(`   MIN_TRANSFER_GAS the clamp leaves  ${gm(MIN_TRANSFER_GAS)}`);
            log(`   -> proposed clamp is ${need <= MIN_TRANSFER_GAS ? 'SUFFICIENT' : 'SHORT by ' + gm(need - MIN_TRANSFER_GAS)}`);
            log();
        }
    }, 900_000);
});
