/**
 * R28/A5 — THE CONTROL THAT DECIDES CANDIDATE A.
 *
 * A4 priced the money the `AskTransfer` handler must still spend AFTER the
 * reserve — 0.030284370 at the live fee row, 0.031303398 at the pessimistic one
 * — against the 0.02 `MIN_TRANSFER_GAS` the proposed clamp
 *
 *      if (keep < rentFloor) { keep = min(rentFloor, held + inValue - MIN_TRANSFER_GAS); }
 *
 * leaves behind. It is SHORT by 0.0103 / 0.0113 GRAM. This spec is the
 * end-to-end demonstration of what that arithmetic means: run identically
 * against the SHIPPED item and against a build carrying the clamp, and the
 * user-visible outcome is the same — compute exit 0, action 37, aborted,
 * ownership unchanged. The clamp does not cure the abort; it MOVES it from the
 * `reserveGramsOnBalance` action to the `SyncOwner` send action.
 *
 * MEASURED, both transcripts produced by this file:
 *   audit/round28/A5-shipped-61C10A364B38EF07.txt   the shipping item
 *   audit/round28/A5-variant-clamp-16E76332C7A69824.txt   the clamp applied
 *
 * Both transcripts are R28-era and their last two rows are labelled
 * "GetGems 1.0" — the figure R29 retracted. They are kept verbatim because they
 * are a comparison between two BUILDS at one moment, and rewriting a transcript
 * is how a measurement stops being one; the rows below supersede those two.
 *
 * The two are identical in every column that a user or a marketplace can see.
 * The ONLY thing that moved is `act#`, the index of the action that failed:
 *
 *   8 rec, SELF, balance 0.20, Tonkeeper 0.05
 *     shipped   exit 0, action 37, aborted, act# -   (the RESERVE fails)
 *     variant   exit 0, action 37, aborted, act# 1   (the SyncOwner SEND fails)
 *
 * That is the whole effect of the proposed fix: the reserve now fits and the
 * relay does not. Note the shipped build ALREADY fails at act# 1 at balance
 * 0.31 — near the boundary the send is the binding constraint even today, which
 * is why relaxing only the reserve cannot help.
 *
 * THE LAST ROWS SETTLE THE SEVERITY, AND R29 CORRECTED WHAT THEY SAY.
 *
 * This file used to reason from `min_gas_amount = 1.0` GRAM, transcribed from
 * `nft-fixprice-sale-v3.fc` — a contract getgems' own readme.md files under
 * "Deprecated sale contracts". The two it lists as ACTUAL, v3r3 and v4r1, both
 * use 0.1 TON, and R29/GG-1 measured against their hash-verified production
 * bytecode what each leg really delivers to our item:
 *
 *   v3r3 buy 0.098933   v3r3 cancel 0.149257   v4r1 buy 0.148562
 *   auction v3r3 settle 0.252130 / no-bid 0.248811
 *
 * The old conclusion — "a 1.0 leg clears even the 0.33 eight-record floor FROM A
 * ZERO BALANCE, so no marketplace leg can reach this failure at all" — was
 * derived from a number 10x the real one, and it does not survive the real one.
 * At a ZERO balance the v3r3 buy leg ABORTS (exit 0, action 37) in every shape,
 * and R29/GG-7 bisected the boundary through the real sale contract: aborts at
 * <= 0.030 of pre-existing item balance, works at >= 0.035, and at 0.030 the
 * seller is paid 9.049727731 while the NFT never moves.
 *
 * The rows below now carry BOTH — the real v3r3 buy leg AND the stale 1.0, so
 * the difference is visible rather than silently corrected — and the assertions
 * pin the real ones. What is still true, and is why Candidate A stays not-taken,
 * is that a leg into a FUNDED item clears with margin (0.098933 against the
 * 0.070 that body needs) and items are minted at ITEM_FULL_RENT 0.48, so 0.030
 * is ~0.45 GRAM of storage decay away.
 *
 * The "a marketplace reads the abort as success" concern belongs to the SALE row
 * of the table (floor 0.05, boundary 0.031201171 at Tonkeeper's 0.05), not to the
 * self-transfer row the proposed fix targets.
 *
 * IT ALSO MEASURES WHAT THE HOLDER ACTUALLY LOSES, which is the other half of
 * the verdict. `RESERVE_MODE_BOUNCE_ON_ACTION_FAIL` (+16) is set on the reserve
 * and on both sends precisely so an action-phase failure BOUNCES instead of
 * absorbing the attachment (R8-12 / R17-35). The refund column below is that
 * rule working: the transfer fails, and the value goes home.
 *
 * The assertions pin the SHIPPED build, so this stays green in CI. The variant
 * numbers live in the transcript, not in an assertion — pinning a build that
 * does not exist is how a fix becomes a red CI run (audit/QUARANTINE.md).
 */
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import { deployStack, GRAM, registerOps, attest, sigUntil, wireCollection } from '../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, regNameHash, uriSuffixCell,
} from '../../wrappers/EmojiRegistrarV4';
import { itemSetRecordBody } from '../../wrappers/EmojiNft';
import { walletRecordCell } from '../../wrappers/EmojiResolverV2';
import { applyFeeSchedule, MAINNET_LIVE, MAINNET_LEGACY_6X, FeeSchedule, gm } from '../../tests/_chainfees';
import { createHash } from 'crypto';

const log = (s = '') => console.log('  ' + s);
const catOf = (s: string) => BigInt('0x' + createHash('sha256').update(s, 'utf8').digest('hex'));
const TONKEEPER = { transfer: toNano('0.05'), fwd: 1n };

function transferBodyRaw(newOwner: Address, response: Address | null, fwd: bigint) {
    return beginCell().storeUint(0x5fcc3d14, 32).storeUint(0n, 64)
        .storeAddress(newOwner).storeAddress(response)
        .storeBit(false).storeCoins(fwd).storeBit(false).endCell();
}

async function world(sched: FeeSchedule, records: number) {
    const s = await deployStack({ withResolver: false });
    applyFeeSchedule(s.bc, sched);
    await wireCollection(s);
    const alice = await s.bc.treasury('aliceA5');
    const bob = await s.bc.treasury('bobA5');
    const name = '\u{1F680}\u{1F319}';
    const h = regNameHash(name), content = uriSuffixCell(name);
    await alice.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, 0x5an, alice.address)) });
    s.bc.now! += 120;
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: 2n } as any, { type: 'int', value: 5n } as any]))
        .stackReader.readBigNumber();
    const ops = await registerOps(s.bc, s.registrar, name);
    await alice.send({ to: s.registrar, value: price + ops + GRAM('1'),
        body: revealBody({ nameHash: h, salt: 0x5an, emojiCount: 2, numYears: 5,
                           newOwner: alice.address, name, content,
                           signature: attest(h, 2, content, s.signer.secretKey, sigUntil(s.bc),
                                             s.registrar, alice.address) }) });
    const item = s.itemAddr(h);
    const cats = ['wallet', 'site', 'storage', 'w4', 'w5', 'w6', 'w7', 'w8'];
    for (let i = 0; i < records; i++) {
        await alice.send({ to: item, value: toNano('0.05'),
            body: itemSetRecordBody({ category: catOf(cats[i]), record: walletRecordCell(alice.address) }) });
    }
    return { s, bc: s.bc, item, alice, bob };
}

async function ownerOf(bc: Blockchain, item: Address) {
    const r = await bc.runGetMethod(item, 'get_nft_data');
    const sl = ((r.stack[3] as any).cell as Cell).beginParse();
    return sl.remainingBits === 2 ? 'none' : sl.loadAddress().toString();
}

describe('R28/A5 · the aborting states, end to end', () => {
    for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
        it(`self-transfer of an 8-record item below its floor @ ${sched.name}`, async () => {
            log();
            log(`fee row: ${sched.name}`);
            log();
            log('case                                  bal    | exit action abort act# | owner moved | sender net | item after');
            log('--------------------------------------|-------|------------------------|-------------|------------|-----------');
            // The wallet value is Tonkeeper's 0.05 and its forward amount except
            // where a row says otherwise:
            // `[label, records, self, balance, value?, fwd?]`.
            const cases: [string, number, boolean, string, bigint?, bigint?][] = [
                ['8 rec, SELF, well below floor', 8, true, '0.20'],
                ['8 rec, SELF, just below floor', 8, true, '0.31'],
                ['8 rec, SELF, just above floor', 8, true, '0.32'],
                ['8 rec, SELF, at ITEM_FULL_RENT', 8, true, '0.48'],
                ['8 rec, SALE, well below floor', 8, false, '0.20'],
                ['0 rec, SALE, below 0.05 floor', 0, false, '0.02'],
                ['0 rec, SALE, at ITEM_FULL_RENT', 0, false, '0.48'],
                // R29 CORRECTION. `min_gas_amount` on the two sale contracts
                // getgems actually supports is 0.1 TON, not the 1.0 this file
                // transcribed from the deprecated v3. The real v3r3 buy leg
                // delivers 0.098933 with a 0.03 forward, measured against the
                // hash-verified production bytecode in R29/GG-1 — and at a ZERO
                // item balance it does NOT clear the reserve. The 1.0 rows are
                // kept underneath as the control that shows why the old
                // conclusion looked safe.
                ['8 rec, SELF, ZERO bal, v3r3 buy 0.0989', 8, true, '0', 98933n * 1000n, toNano('0.03')],
                ['8 rec, SALE, ZERO bal, v3r3 buy 0.0989', 8, false, '0', 98933n * 1000n, toNano('0.03')],
                ['0 rec, SALE, ZERO bal, v3r3 buy 0.0989', 0, false, '0', 98933n * 1000n, toNano('0.03')],
                // ...and at the funded balance an item is actually minted with,
                // the same leg is fine. That is the whole shape of the finding.
                ['0 rec, SALE, 0.48 bal, v3r3 buy 0.0989', 0, false, '0.48', 98933n * 1000n, toNano('0.03')],
                ['8 rec, SELF, ZERO bal, STALE 1.0 ctl', 8, true, '0', toNano('1')],
                ['8 rec, SALE, ZERO bal, STALE 1.0 ctl', 8, false, '0', toNano('1')],
            ];
            const results: Record<string, boolean> = {};
            for (const [label, recs, self, bal, value, fwd] of cases) {
                const val = value ?? TONKEEPER.transfer;
                const fw = fwd ?? TONKEEPER.fwd;
                const w = await world(sched, recs);
                (await w.bc.getContract(w.item)).balance = toNano(bal);
                const before = await ownerOf(w.bc, w.item);
                const dest = self ? w.alice.address : w.bob.address;
                const senderBefore = (await w.bc.getContract(w.alice.address)).balance;
                const r = await w.alice.send({ to: w.item, value: val,
                    body: transferBodyRaw(dest, w.alice.address, fw) });
                const tx = r.transactions.find((t: any) =>
                    t.inMessage?.info?.dest?.toString() === w.item.toString());
                const senderAfter = (await w.bc.getContract(w.alice.address)).balance;
                const after = await ownerOf(w.bc, w.item);
                const moved = self ? (tx?.description?.aborted !== true) : after !== before;
                const itemAfter = (await w.bc.getContract(w.item)).balance;
                results[label] = tx?.description?.aborted === true;
                log(`${label.padEnd(40)}${bal.padStart(6)} |`
                  + ` ${String(tx?.description?.computePhase?.exitCode).padStart(4)}`
                  + ` ${String(tx?.description?.actionPhase?.resultCode ?? '-').padStart(6)}`
                  + ` ${String(!!tx?.description?.aborted).padStart(6)}`
                  + ` ${String(tx?.description?.actionPhase?.resultArg ?? '-').padStart(4)} |`
                  + ` ${String(moved).padStart(11)} |`
                  + ` ${gm(senderBefore - senderAfter).padStart(10)} |`
                  + ` ${gm(itemAfter)}`);
            }
            log();
            log('"sender net" is what the holder is out of pocket. The +16');
            log('BOUNCE_ON_ACTION_FAIL on the reserve and on both sends means an aborted');
            log('transfer bounces: the attachment comes home and only fees are lost.');
            // The shipped build: below the floor a self-transfer of an 8-record
            // item aborts; a SALE at the same balance does not, because the sale
            // wipes the records and the floor drops to ITEM_MIN_STORAGE.
            expect(results['8 rec, SELF, well below floor']).toBe(true);
            expect(results['8 rec, SALE, well below floor']).toBe(false);
            expect(results['8 rec, SELF, at ITEM_FULL_RENT']).toBe(false);
            expect(results['0 rec, SALE, at ITEM_FULL_RENT']).toBe(false);
            // R29 CORRECTION, and the reason this file was rewritten. The claim
            // asserted here used to be `false` on both rows — "no marketplace leg
            // can reach the failure, 1.0 GRAM funds any floor". At the REAL leg a
            // zero-balance item aborts in every shape, including the 0-record SALE
            // that has no per-record floor at all, so the failure is reachable by a
            // marketplace and the money outcome is the worst in the audit: R29/GG-7
            // measured the seller paid 9.049727731 with the NFT still on the sale
            // contract. What bounds it is the item's own balance, not the leg.
            expect(results['8 rec, SELF, ZERO bal, v3r3 buy 0.0989']).toBe(true);
            expect(results['8 rec, SALE, ZERO bal, v3r3 buy 0.0989']).toBe(true);
            expect(results['0 rec, SALE, ZERO bal, v3r3 buy 0.0989']).toBe(true);
            // ...and the bound: at the balance an item is actually minted with, the
            // identical leg succeeds. Items start at ITEM_FULL_RENT 0.48 and the
            // abort boundary is 0.030 (R29/GG-7), so it takes ~0.45 GRAM of storage
            // decay to get there.
            expect(results['0 rec, SALE, 0.48 bal, v3r3 buy 0.0989']).toBe(false);
            // The control that shows why the old conclusion looked safe: at the
            // stale 1.0 figure the reserve IS met out of the message, on both rows.
            expect(results['8 rec, SELF, ZERO bal, STALE 1.0 ctl']).toBe(false);
            expect(results['8 rec, SALE, ZERO bal, STALE 1.0 ctl']).toBe(false);
        }, 900_000);
    }
});
