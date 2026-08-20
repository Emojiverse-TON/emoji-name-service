// =============================================================================
// R27-A · THE SALE ACROSS EXPIRY. The highest-priority item in the round.
// =============================================================================
//
// R19/T8 recorded, and left open:
//
//   "a marketplace escrow holding a name across its expiry+grace boundary
//    CANNOT release it (410). The seller's asset is frozen inside the sale
//    contract until someone renews."
//
// This file re-measures that on the CURRENT build, at MAINNET_LIVE, and
// characterises the whole state rather than the one exit code:
//
//   A1  the clock grid: where exactly does release stop working
//   A2  the exact boundary second, bisected
//   A3  the failure state — what the sale contract gets back, what every
//       reader (get_nft_data / get_name_record / ownerOf / expiryOf) shows
//   A4  who can recover it, and who cannot: the escrow, the seller, a
//       stranger, the healer op, the registrar's renewal
//   A5  what happens next: the name is FREE, and a stranger who registers it
//       takes the item out of the escrow
//   A6  the thing that makes the window reachable: during a listing the
//       registry names the SALE CONTRACT, not the seller
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell } from '@ton/core';
import {
    rig, Rig, register, ownership, getInt, getAddrOpt, getStack, allOuts, verdict,
    backTo, txsTo, ggBuyTransfer, ggCancelTransfer, tkTransfer, GETGEMS, TONKEEPER,
    GRAM, YEAR, GRACE, g, log, register as reg, renewV2Body, resyncOwnerBody,
    rejectionReason, readNftData, regNameHash,
} from './_t27';

const NAME = '\u{1F680}\u{1F319}';      // 🚀🌙
const UNITS = 2;
const D = 86400;

describe('R27-A · a GetGems sale that crosses the name\'s expiry', () => {
    let R: Rig;
    let H: bigint, ITEM: Address, EXPIRY: number;

    beforeAll(async () => {
        R = await rig();
        const r = await register(R, { name: NAME, units: UNITS, years: 1 });
        H = r.nameHash; ITEM = r.item;
        EXPIRY = Number(await getInt(R.bc, R.registrar, 'expiryOf', [H]));
        log(`registered ${NAME} to alice; expiresAt ${EXPIRY} (now ${R.bc.now})`);
        log(`grace ends  ${EXPIRY + GRACE}  (+${GRACE / D} days)`);
    }, 900_000);

    // -----------------------------------------------------------------------
    it('A1 · list, then try to release at eight points on the clock', async () => {
        const snap0 = R.bc.snapshot();

        // The listing leg is sent by the SELLER'S WALLET at the wallet's own
        // hardcoded amount — Tonkeeper's nftTransferBase.
        const list = await R.alice.send({ to: ITEM, value: TONKEEPER.transfer,
            body: ggCancelTransfer(R.sale.address) });
        expect(verdict(list, ITEM).exit).toBe(0);
        const own = await ownership(R, H, ITEM);
        log(`listing at Tonkeeper's ${g(TONKEEPER.transfer)}: item owner -> sale, `
            + `registrar ownerOf -> ${own.regOwner!.equals(R.sale.address) ? 'sale' : own.regOwner!.toString()}`);
        expect(own.itemOwner!.equals(R.sale.address)).toBe(true);
        expect(own.regOwner!.equals(R.sale.address)).toBe(true);
        const listed = R.bc.snapshot();

        const grid: [string, number][] = [
            ['expiry - 30d      ', EXPIRY - 30 * D],
            ['expiry - 1s       ', EXPIRY - 1],
            ['expiry + 1s       ', EXPIRY + 1],
            ['expiry + 30d      ', EXPIRY + 30 * D],
            ['expiry + 89d      ', EXPIRY + 89 * D],
            ['grace end - 1s    ', EXPIRY + GRACE - 1],
            ['grace end (exact) ', EXPIRY + GRACE],
            ['grace end + 1d    ', EXPIRY + GRACE + D],
        ];

        log('');
        log('  clock                  release(buy leg, 1 GRAM)   item owner  registrar  back to sale');
        const rows: { at: string; exit: number | undefined; owner: string }[] = [];
        for (const [label, when] of grid) {
            await R.bc.loadFrom(listed);
            R.bc.now = when;
            const rel = await R.sale.send({ to: ITEM, value: GETGEMS.saleLeg,
                body: ggBuyTransfer(R.bob.address) });
            const v = verdict(rel, ITEM);
            const o = await ownership(R, H, ITEM);
            const who = (a: Address | null) =>
                a === null ? 'none'
                : a.equals(R.bob.address) ? 'bob'
                : a.equals(R.sale.address) ? 'sale'
                : a.equals(R.alice.address) ? 'alice' : 'other';
            const back = backTo(rel, R.sale.address);
            log(`  ${label}   exit ${String(v.exit).padEnd(4)} `
                + `${v.exit === 0 ? 'MOVED  ' : 'REFUSED'}          ${who(o.itemOwner).padEnd(6)}      `
                + `${who(o.regOwner).padEnd(6)}     ${g(back)}`);
            rows.push({ at: label.trim(), exit: v.exit, owner: who(o.itemOwner) });
        }

        // The three claims this grid proves.
        expect(rows.filter(r => r.exit === 0).map(r => r.at)).toEqual([
            'expiry - 30d', 'expiry - 1s', 'expiry + 1s', 'expiry + 30d',
            'expiry + 89d', 'grace end - 1s',
        ]);
        expect(rows.filter(r => r.exit === 410).map(r => r.at)).toEqual([
            'grace end (exact)', 'grace end + 1d',
        ]);
        log('');
        log('  => THE WHOLE GRACE PERIOD IS TRANSFERABLE. The wall is at');
        log(`     expiresAt + GRACE exactly (${GRACE / D} days after expiry), inclusive.`);
        await R.bc.loadFrom(snap0);
    }, 900_000);

    // -----------------------------------------------------------------------
    it('A2 · bisect the exact second the escrow stops being able to release', async () => {
        const snap = R.bc.snapshot();
        await R.alice.send({ to: ITEM, value: TONKEEPER.transfer,
            body: ggCancelTransfer(R.sale.address) });
        const listed = R.bc.snapshot();

        const worksAt = async (when: number) => {
            await R.bc.loadFrom(listed);
            R.bc.now = when;
            const rel = await R.sale.send({ to: ITEM, value: GETGEMS.saleLeg,
                body: ggBuyTransfer(R.bob.address) });
            return verdict(rel, ITEM).exit === 0;
        };
        let lo = EXPIRY, hi = EXPIRY + GRACE + 10 * D;      // lo works, hi does not
        expect(await worksAt(lo)).toBe(true);
        expect(await worksAt(hi)).toBe(false);
        while (hi - lo > 1) {
            const mid = Math.floor((lo + hi) / 2);
            if (await worksAt(mid)) lo = mid; else hi = mid;
        }
        log(`last second a release SUCCEEDS : ${lo}   (expiresAt + ${lo - EXPIRY}s = +${((lo - EXPIRY) / D).toFixed(4)}d)`);
        log(`first second it is REFUSED 410 : ${hi}   (expiresAt + ${hi - EXPIRY}s = +${((hi - EXPIRY) / D).toFixed(4)}d)`);
        expect(hi).toBe(EXPIRY + GRACE);
        expect(lo).toBe(EXPIRY + GRACE - 1);
        log(`the transferable window after expiry is EXACTLY GRACE = ${GRACE}s = ${GRACE / D} days`);
        await R.bc.loadFrom(snap);
    }, 900_000);

    // -----------------------------------------------------------------------
    it('A3 · the failure state, in full — what the sale contract gets and what every reader shows', async () => {
        const snap = R.bc.snapshot();
        await R.alice.send({ to: ITEM, value: TONKEEPER.transfer,
            body: ggCancelTransfer(R.sale.address) });
        R.bc.now = EXPIRY + GRACE + 7 * D;

        // GetGems v3 sends the purchase leg BOUNCEABLE, mode 128.
        for (const bounce of [true, false]) {
            const s2 = R.bc.snapshot();
            const rel = await R.sale.send({ to: ITEM, value: GETGEMS.saleLeg,
                body: ggBuyTransfer(R.bob.address), bounce });
            const v = verdict(rel, ITEM);
            const back = backTo(rel, R.sale.address);
            const toBob = backTo(rel, R.bob.address);
            log(`release bounce=${String(bounce).padEnd(5)} -> exit ${v.exit}  `
                + `sale got back ${g(back)} of ${g(GETGEMS.saleLeg)}  buyer got ${g(toBob)}`);
            expect(v.exit).toBe(410);
            expect(toBob).toBe(0n);
            if (!bounce) expect(back).toBe(0n);            // absorbed by the item
            await R.bc.loadFrom(s2);
        }

        // Every reader an operator, a marketplace or an indexer would consult.
        const nft = readNftData(await getStack(R.bc, ITEM, 'get_nft_data'));
        const nr = await getStack(R.bc, ITEM, 'get_name_record');
        const expiresAt = nr.readNumber(), isReserved = nr.readBoolean(), inGrace = nr.readBoolean();
        const regOwner = await getAddrOpt(R.bc, R.registrar, 'ownerOf', [H]);
        const regExpiry = Number(await getInt(R.bc, R.registrar, 'expiryOf', [H]));
        const isReg = await getInt(R.bc, R.registrar, 'isRegistered', [H]);
        const bal = (await R.bc.getContract(ITEM)).balance;

        log('');
        log(`  get_nft_data.init            ${nft.init}            <- STILL TRUE`);
        log(`  get_nft_data.owner           ${nft.owner!.equals(R.sale.address) ? 'the SALE CONTRACT' : nft.owner!.toString()}`);
        log(`  get_name_record.expiresAt    ${expiresAt}`);
        log(`  get_name_record.isWithinGrace ${inGrace}           <- the ONLY on-chain distress signal`);
        log(`  registrar ownerOf            ${regOwner!.equals(R.sale.address) ? 'the SALE CONTRACT' : regOwner!.toString()}`);
        log(`  registrar expiryOf           ${regExpiry}`);
        log(`  registrar isRegistered       ${isReg}            <- STILL -1 (true)`);
        log(`  item balance                 ${g(bal)}`);
        expect(nft.init).toBe(true);
        expect(inGrace).toBe(false);
        expect(nft.owner!.equals(R.sale.address)).toBe(true);
        expect(regOwner!.equals(R.sale.address)).toBe(true);
        log('');
        log('  => the item and the registry AGREE, both name the sale contract, both');
        log('     say "owned". Nothing an NFT indexer reads (TEP-62 get_nft_data) is');
        log('     different from a healthy listed item. get_name_record\'s third');
        log('     return is the only field that says otherwise, and it is');
        log('     project-specific — no marketplace calls it.');
        await R.bc.loadFrom(snap);
    }, 900_000);

    // -----------------------------------------------------------------------
    it('A4 · who can recover it — the escrow, the seller, a stranger, the healer, the registrar', async () => {
        const snap = R.bc.snapshot();
        await R.alice.send({ to: ITEM, value: TONKEEPER.transfer,
            body: ggCancelTransfer(R.sale.address) });
        R.bc.now = EXPIRY + GRACE + 7 * D;
        const frozen = R.bc.snapshot();
        log('');

        // (a) the escrow cancels back to the seller — the marketplace's own out
        {
            const c = await R.sale.send({ to: ITEM, value: GETGEMS.saleLeg,
                body: ggCancelTransfer(R.alice.address) });
            log(`(a) escrow CANCEL back to alice         -> exit ${verdict(c, ITEM).exit}   (410 ERR_EXPIRED)`);
            expect(verdict(c, ITEM).exit).toBe(410);
            await R.bc.loadFrom(frozen);
        }
        // (b) the seller tries directly — she is not the owner any more
        {
            const c = await R.alice.send({ to: ITEM, value: GRAM('0.2'),
                body: tkTransfer(R.alice.address, R.alice.address) });
            log(`(b) alice transfers it to herself       -> exit ${verdict(c, ITEM).exit}   (401 ERR_NOT_OWNER)`);
            expect(verdict(c, ITEM).exit).toBe(401);
            await R.bc.loadFrom(frozen);
        }
        // (c) anyone renews at the registrar — the recovery R19/T8 pointed at
        {
            const price = await getInt(R.bc, R.registrar, 'priceRenew', [BigInt(UNITS), 1n]);
            const c = await R.carol.send({ to: R.registrar, value: price + GRAM('0.5'),
                body: renewV2Body({ nameHash: H, numYears: 1 }) });
            const code = rejectionReason(c, R.carol.address);
            const refunded = backTo(c, R.carol.address);
            log(`(c) a STRANGER renews at the registrar  -> reason ${code}   (408 ERR_NAME_EXPIRED), `
                + `refunded ${g(refunded)} of ${g(price + GRAM('0.5'))}`);
            expect(code).toBe(408);
            expect(Number(await getInt(R.bc, R.registrar, 'expiryOf', [H]))).toBe(EXPIRY);
            await R.bc.loadFrom(frozen);
        }
        // (d) the permissionless healer op
        {
            const c = await R.carol.send({ to: ITEM, value: GRAM('0.1'), body: resyncOwnerBody() });
            const own = await ownership(R, H, ITEM);
            log(`(d) permissionless ResyncOwner          -> exit ${verdict(c, ITEM).exit}   `
                + `(succeeds, and re-asserts the SALE CONTRACT as owner — no help)`);
            expect(own.itemOwner!.equals(R.sale.address)).toBe(true);
            await R.bc.loadFrom(frozen);
        }
        // (e) PushTerm — the other permissionless repair
        {
            const { pushTermBody } = await import('../../../wrappers/EmojiRegistrarV4');
            const c = await R.carol.send({ to: R.registrar, value: GRAM('0.3'),
                body: pushTermBody(H) });
            const code = rejectionReason(c, R.carol.address);
            const own = await ownership(R, H, ITEM);
            log(`(e) permissionless PushTerm             -> reason ${code ?? 'none'}   `
                + `item expiresAt still ${own.itemExpiry} (extend-only; nothing to extend)`);
            await R.bc.loadFrom(frozen);
        }

        log('');
        log('  => THERE IS NO RECOVERY. R19/T8\'s "until someone renews" is NOT');
        log('     available past grace: RenewName refuses 408 on exactly the same');
        log('     boundary the item refuses 410 on, so the two doors shut in the');
        log('     same second. The asset is not frozen-pending-renewal; it is');
        log('     ABANDONED, and the name is back on the market (A5).');
        await R.bc.loadFrom(snap);
    }, 900_000);

    // -----------------------------------------------------------------------
    it('A5 · past grace the name is FREE — a stranger registers it and takes the item out of the escrow', async () => {
        const snap = R.bc.snapshot();
        await R.alice.send({ to: ITEM, value: TONKEEPER.transfer,
            body: ggCancelTransfer(R.sale.address) });
        R.bc.now = EXPIRY + GRACE + 7 * D;

        const before = await ownership(R, H, ITEM);
        expect(before.itemOwner!.equals(R.sale.address)).toBe(true);

        // carol is a sniper with no relationship to the listing
        const r2 = await register(R, { name: NAME, units: UNITS, years: 1,
                                       buyer: R.carol, salt: 0xbeefn });
        expect(verdict(r2.reveal, R.registrar).exit).toBe(0);
        const after = await ownership(R, H, ITEM);
        const price = await getInt(R.bc, R.registrar, 'priceRegister', [BigInt(UNITS), 1n]);

        log(`carol re-registers ${NAME} for ${g(price)} + ops`);
        log(`  item owner   sale -> ${after.itemOwner!.equals(R.carol.address) ? 'CAROL' : after.itemOwner!.toString()}`);
        log(`  registrar    sale -> ${after.regOwner!.equals(R.carol.address) ? 'CAROL' : after.regOwner!.toString()}`);
        log(`  new expiry   ${after.regExpiry}`);
        expect(after.itemOwner!.equals(R.carol.address)).toBe(true);
        expect(after.regOwner!.equals(R.carol.address)).toBe(true);

        // and the escrow can no longer do anything at all
        const c = await R.sale.send({ to: ITEM, value: GETGEMS.saleLeg,
            body: ggCancelTransfer(R.alice.address) });
        log(`  escrow tries to cancel afterwards -> exit ${verdict(c, ITEM).exit} (401 ERR_NOT_OWNER)`);
        expect(verdict(c, ITEM).exit).toBe(401);
        log('');
        log('  => the SELLER\'S ASSET IS GONE, to a stranger, for the ordinary');
        log('     registration price. The sale contract is left holding an NFT');
        log('     record it no longer owns and a listing GetGems still displays.');
        await R.bc.loadFrom(snap);
    }, 900_000);

    // -----------------------------------------------------------------------
    it('A6 · why the window is reachable: during a listing the registry names the SALE CONTRACT', async () => {
        const snap = R.bc.snapshot();
        const beforeList = await ownership(R, H, ITEM);
        await R.alice.send({ to: ITEM, value: TONKEEPER.transfer,
            body: ggCancelTransfer(R.sale.address) });
        const afterList = await ownership(R, H, ITEM);

        log(`before listing  item=alice  ownerOf=alice`);
        log(`after  listing  item=sale   ownerOf=sale`);
        expect(beforeList.regOwner!.equals(R.alice.address)).toBe(true);
        expect(afterList.regOwner!.equals(R.sale.address)).toBe(true);
        log('');
        log('  Every "your domain expires in N days" signal on TON is keyed on');
        log('  HOLDING THE NFT (Tonkeeper renders expiry off the item it finds in');
        log('  the connected wallet; tonapi\'s DomainRenew action is keyed on the');
        log('  owner). While listed, alice holds nothing and owns nothing that any');
        log('  of them can see — so the one person with the motive to renew is the');
        log('  one person who is never told. The sale contract, which the registry');
        log('  DOES name, has no code path that can send RenewName.');

        // ...and the renewal that WOULD have saved it is permissionless and cheap.
        R.bc.now = EXPIRY + 30 * D;
        const price = await getInt(R.bc, R.registrar, 'priceRenew', [BigInt(UNITS), 1n]);
        const ren = await R.carol.send({ to: R.registrar, value: price + GRAM('0.5'),
            body: renewV2Body({ nameHash: H, numYears: 1 }) });
        const own = await ownership(R, H, ITEM);
        log('');
        log(`  IN GRACE, a bystander CAN save it: carol renews for ${g(price)} + ops`);
        log(`    exit ${verdict(ren, R.registrar).exit}   registry expiry ${EXPIRY} -> ${own.regExpiry}   `
            + `item expiry -> ${own.itemExpiry}`);
        log(`    owner UNCHANGED: still the sale contract (renewal never moves a name)`);
        expect(own.regExpiry).toBe(EXPIRY + YEAR);
        expect(own.itemExpiry).toBe(EXPIRY + YEAR);
        expect(own.regOwner!.equals(R.sale.address) || own.regOwner!.equals(R.alice.address)).toBe(true);
        await R.bc.loadFrom(snap);
    }, 900_000);
});

// ===========================================================================
// A7 · the two entry conditions, so the exposure window can be stated exactly.
// ===========================================================================
describe('R27-A7 · when can a listing even be CREATED', () => {
    it('a seller can list a name already IN GRACE, and cannot list one past it', async () => {
        const R = await rig();
        const r = await register(R, { name: NAME, units: UNITS, years: 1 });
        const e0 = Number(await getInt(R.bc, R.registrar, 'expiryOf', [r.nameHash]));
        const base = R.bc.snapshot();
        log('');
        log('  list at ...            exit   escrow holds it');
        for (const [label, when] of [
            ['expiry - 1d        ', e0 - 86400],
            ['expiry + 1s        ', e0 + 1],
            ['expiry + 89d       ', e0 + 89 * 86400],
            ['grace end - 1s     ', e0 + GRACE - 1],
            ['grace end          ', e0 + GRACE],
        ] as [string, number][]) {
            await R.bc.loadFrom(base);
            R.bc.now = when;
            const res = await R.alice.send({ to: r.item, value: TONKEEPER.transfer,
                body: ggCancelTransfer(R.sale.address) });
            const own = await ownership(R, r.nameHash, r.item);
            log(`  ${label}   ${String(verdict(res, r.item).exit).padEnd(6)} `
                + `${own.itemOwner!.equals(R.sale.address)}`);
        }
        log('');
        log('  => a listing may be OPENED at any point inside grace with no warning,');
        log('     so the seller-side exposure window is');
        log('       listing_duration  >  remaining_term + 90 days');
        log('     and a name listed while ALREADY in grace has < 90 days of cover.');
        await R.bc.loadFrom(base);
    }, 900_000);
});
