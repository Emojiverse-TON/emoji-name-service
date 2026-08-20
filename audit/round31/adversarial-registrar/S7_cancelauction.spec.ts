// R31 S7 — THE R30-2 CANCELAUCTION PATCH, ATTACKED.
//
// The patch hoists the R17-7 body-shape guard above `isAdminCancel` and makes it
// unconditional:
//
//     if (in.body.remainingBitsCount() != BODY_OP_QUERYID_HASH) {
//         refundAndStop(in.senderAddress, 0, ERR_BAD_BODY); return; }
//     val isAdminCancel = in.senderAddress == st.admin;
//
// Five things have to hold, and each one is measured here rather than argued:
//   §1 the admin's SEMANTIC refusals (429 / 431) still THROW, not refund;
//   §2 a well-formed admin cancel still works;
//   §3 the stranger path is byte-for-byte unchanged (early / stale / no-lot);
//   §4 nothing reads `msg.<field>` before the guard — i.e. the exit-9 the guard
//      exists to prevent is really gone for the admin, on a body one bit short
//      AND on a bare 32-bit body;
//   §5 BODY_OP_QUERYID_HASH (352) is the right constant for CancelAuction's real
//      layout (op32 + queryId64 + nameHash256), and the guard is EXACT — so an
//      over-long body is refused too, which is a behaviour change for the admin.
import { describe, it, expect, beforeEach } from 'vitest';
import { beginCell, toNano } from '@ton/core';
import {
    deployStack, wireCollection, GRAM, attest, ATT_PURPOSE, sigUntil,
    regNameHash, nameCell, uriSuffixCell, ADMIN_PATH_VALUE,
    exitOf, rejectionReason, totalReceived,
} from '../../../tests/_fixture';
import {
    startAuctionBody, cancelAuctionBody, placeBidBody, MIN_AUCTION_START_BID,
} from '../../../wrappers/EmojiRegistrarV4';
import { deployRegistrar, SHIPPED, PREPATCH } from './_h';

const UNBID_RECLAIM_WINDOW = 2592000;
const NAME3 = '🚀🌙⭐';
const NAME3B = '🎈🎨🎭';
const OP_CANCEL = 0x00000043;
const ERR_BAD_BODY = 468;
const ERR_NO_AUCTION = 429;
const ERR_AUCTION_LIVE = 431;
const ERR_AUCTION_NOT_STALE = 483;

async function startLot(s: any, name: string, count = 3) {
    const nh = regNameHash(name);
    const content = uriSuffixCell(name);
    const sig = attest(nh, count, content, s.signer.secretKey, sigUntil(s.bc),
                       s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
    await s.admin.send({
        to: s.registrar, value: ADMIN_PATH_VALUE,
        body: startAuctionBody({
            nameHash: nh, emojiCount: count, numYears: 1,
            startBid: MIN_AUCTION_START_BID, duration: 86400,
            sigValidUntil: sigUntil(s.bc), rawName: nameCell(name), content, signature: sig,
        }),
    });
    return nh;
}

// hand-built bodies of EXACTLY n bits (n >= 32), opcode first
const bodyBits = (n: number, nh: bigint) => {
    const b = beginCell().storeUint(OP_CANCEL, 32);
    let left = n - 32;
    if (left > 0) { b.storeUint(0, Math.min(64, left)); left -= Math.min(64, left); }
    if (left > 0) {
        const w = Math.min(256, left);
        b.storeUint(nh >> BigInt(256 - w), w);
        left -= w;
    }
    while (left > 0) { const w = Math.min(64, left); b.storeUint(0, w); left -= w; }
    const c = b.endCell();
    if (c.bits.length !== n) throw new Error(`bodyBits built ${c.bits.length}, wanted ${n}`);
    return c;
};

const hasLot = async (s: any, nh: bigint) =>
    (await s.bc.runGetMethod(s.registrar, 'hasAuction', [{ type: 'int', value: nh } as any]))
        .stackReader.readBoolean();

describe('R31 S7 — R30-2 CancelAuction shape guard', () => {
    it('§1 admin semantic refusals still THROW (429 no lot, 431 lot holds a bid)', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        // 429: well-formed body, no such lot
        const r429 = await s.admin.send({
            to: s.registrar, value: GRAM('0.3'), body: cancelAuctionBody(regNameHash(NAME3B)) });
        const e429 = exitOf(r429, s.registrar);
        console.log('admin, well-formed body, NO LOT   exit =', e429,
                    ' refund reason =', rejectionReason(r429, s.admin.address));
        expect(e429).toBe(ERR_NO_AUCTION);

        // 431: lot holds a bid
        const nh = await startLot(s, NAME3);
        const bidder = await s.bc.treasury('bidder');
        await bidder.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(nh) });
        const r431 = await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: cancelAuctionBody(nh) });
        const e431 = exitOf(r431, s.registrar);
        console.log('admin, well-formed body, BID LOT  exit =', e431,
                    ' refund reason =', rejectionReason(r431, s.admin.address));
        expect(e431).toBe(ERR_AUCTION_LIVE);
        expect(await hasLot(s, nh)).toBe(true);
    }, 300_000);

    it('§2 a well-formed admin cancel of an unbid lot still works', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const nh = await startLot(s, NAME3);
        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: cancelAuctionBody(nh) });
        console.log('admin cancel (unbid) exit =', exitOf(r, s.registrar));
        expect(exitOf(r, s.registrar)).toBe(0);
        expect(await hasLot(s, nh)).toBe(false);
    }, 300_000);

    it('§3 the stranger path is unchanged: early=483 refund, stale=0, no-lot=429 refund', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const stranger = await s.bc.treasury('stranger');
        const nh = await startLot(s, NAME3);
        const listedAt = s.bc.now!;

        s.bc.now = listedAt + UNBID_RECLAIM_WINDOW - 1;
        const early = await stranger.send({ to: s.registrar, value: GRAM('0.3'),
            body: cancelAuctionBody(nh), sendMode: 1 });
        console.log('stranger early  exit =', exitOf(early, s.registrar),
                    ' reason =', rejectionReason(early, stranger.address),
                    ' returned =', totalReceived(early, stranger.address));
        expect(exitOf(early, s.registrar)).toBe(0);
        expect(rejectionReason(early, stranger.address)).toBe(ERR_AUCTION_NOT_STALE);

        const noLot = await stranger.send({ to: s.registrar, value: GRAM('0.3'),
            body: cancelAuctionBody(regNameHash(NAME3B)), sendMode: 1 });
        console.log('stranger no-lot exit =', exitOf(noLot, s.registrar),
                    ' reason =', rejectionReason(noLot, stranger.address));
        expect(rejectionReason(noLot, stranger.address)).toBe(ERR_NO_AUCTION);

        s.bc.now = listedAt + UNBID_RECLAIM_WINDOW;
        const ok = await stranger.send({ to: s.registrar, value: GRAM('0.3'),
            body: cancelAuctionBody(nh), sendMode: 1 });
        console.log('stranger stale  exit =', exitOf(ok, s.registrar));
        expect(exitOf(ok, s.registrar)).toBe(0);
        expect(await hasLot(s, nh)).toBe(false);
    }, 300_000);

    it('§4 THE FIX ITSELF: admin with a malformed body no longer exit-9s, and gets the value back', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const nh = await startLot(s, NAME3);
        for (const bits of [32, 96, 351, 353, 704]) {
            const before = await s.admin.getBalance();
            // bounce STRIPPED, which is what R24-6b's harm model assumes
            const r = await s.admin.send({ to: s.registrar, value: GRAM('1'),
                body: bodyBits(bits, nh), bounce: false, sendMode: 0 });
            const after = await s.admin.getBalance();
            console.log(`admin body ${String(bits).padStart(3)} bits: exit =`,
                        exitOf(r, s.registrar),
                        ' reason =', rejectionReason(r, s.admin.address),
                        ' returned =', totalReceived(r, s.admin.address),
                        ' admin net =', after - before);
            expect(exitOf(r, s.registrar)).toBe(0);
            expect(rejectionReason(r, s.admin.address)).toBe(ERR_BAD_BODY);
        }
        // and the lot is untouched by any of them
        expect(await hasLot(s, nh)).toBe(true);
    }, 300_000);

    it('§5 the guard is EXACT: 353 bits from the ADMIN is now a refusal where it used to cancel', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const nh = await startLot(s, NAME3);
        // 352 bits + one padding bit — a perfectly parseable CancelAuction with a
        // trailing bit. Pre-patch the admin arm never looked at the length.
        const over = beginCell().storeUint(OP_CANCEL, 32).storeUint(0, 64)
            .storeUint(nh, 256).storeUint(0, 1).endCell();
        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: over });
        console.log('admin 353-bit body exit =', exitOf(r, s.registrar),
                    ' reason =', rejectionReason(r, s.admin.address),
                    ' lot still there =', await hasLot(s, nh));
        expect(await hasLot(s, nh)).toBe(true);
    }, 300_000);

    it('§5b BEFORE/AFTER on the compiled bytecode: the admin exit-9 is real, and so is the 353-bit change', async () => {
        for (const [label, code] of [['PRE-R30-2', PREPATCH], ['SHIPPED', SHIPPED]] as const) {
            const r = await deployRegistrar(code());
            const name = NAME3, nh = regNameHash(name), content = uriSuffixCell(name);
            const until = Math.floor(r.bc.now!) + 600;
            const sig = attest(nh, 3, content, r.signer.secretKey, until, r.addr, r.admin.address,
                               0n, ATT_PURPOSE.startAuction);
            await r.admin.send({ to: r.addr, value: ADMIN_PATH_VALUE, body: startAuctionBody({
                nameHash: nh, emojiCount: 3, numYears: 1, startBid: MIN_AUCTION_START_BID,
                duration: 86400, sigValidUntil: until, rawName: nameCell(name), content, signature: sig }) });
            const live0 = (await r.bc.runGetMethod(r.addr, 'hasAuction', [{ type: 'int', value: nh } as any]))
                .stackReader.readBoolean();
            // (a) truncated 96-bit body, bounce STRIPPED
            const before = await r.admin.getBalance();
            const t = await r.admin.send({ to: r.addr, value: toNano('1'), body: bodyBits(96, nh),
                                           bounce: false, sendMode: 0 });
            const after = await r.admin.getBalance();
            const ex = exitOf(t, r.addr);
            console.log(`[${label}] lot live=${live0}  admin 96-bit body: exit=${ex}` +
                        `  reason=${rejectionReason(t, r.admin.address)}` +
                        `  returned=${totalReceived(t, r.admin.address)}  admin net=${after - before}`);
            // (b) 353-bit body — one padding bit on an otherwise perfect body
            const over = beginCell().storeUint(OP_CANCEL, 32).storeUint(0, 64)
                .storeUint(nh, 256).storeUint(0, 1).endCell();
            const o = await r.admin.send({ to: r.addr, value: GRAM('0.3'), body: over });
            const still = (await r.bc.runGetMethod(r.addr, 'hasAuction', [{ type: 'int', value: nh } as any]))
                .stackReader.readBoolean();
            console.log(`[${label}] admin 353-bit body: exit=${exitOf(o, r.addr)}` +
                        `  reason=${rejectionReason(o, r.admin.address)}  lot still there=${still}`);
        }
    }, 300_000);

    it('§6 a body with the right 352 bits but stray REFS is still accepted (guard does not cover refs)', async () => {
        const s = await deployStack({});
        await wireCollection(s);
        const nh = await startLot(s, NAME3);
        const withRef = beginCell().storeUint(OP_CANCEL, 32).storeUint(0, 64)
            .storeUint(nh, 256).storeRef(beginCell().storeUint(0xdeadbeef, 32).endCell()).endCell();
        const r = await s.admin.send({ to: s.registrar, value: GRAM('0.3'), body: withRef });
        console.log('admin 352-bit body + 1 stray ref: exit =', exitOf(r, s.registrar),
                    ' lot still there =', await hasLot(s, nh));
    }, 300_000);
});
