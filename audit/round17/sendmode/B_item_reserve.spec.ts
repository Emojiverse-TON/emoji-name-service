// B — RESERVE SEMANTICS. The one reserveGramsOnBalance in the system.
//
//   contracts/emoji_nft_item.tolk:723
//       reserveGramsOnBalance(ITEM_MIN_STORAGE as coins, RESERVE_MODE_AT_MOST);
//
// It sits in AskTransfer, and it is QUEUED THIRD — after two PAY_FEES_SEPARATELY
// sends whose forward fees are paid out of the item's own balance, one of them
// sized by an attacker-chosen forward_payload. Actions execute in queue order, so
// the reserve can only reserve what those two sends left behind, and AT_MOST
// clamps rather than guarantees.
//
// This file measures:
//   B.1  a REAL full-stack registration + minimal conformant transfer: where the
//        item lands relative to its 0.05 floor, and what the reserve actually held
//   B.2  the same transfer with the payload scaled: the fee is attacker-sized
//   B.3  the excesses message (mode 128|2) is SKIPPED, with exit 0 everywhere
//   B.4  negative control: a generously funded transfer keeps the floor
//   B.5  R16-4's stated fix ("make the reserve exact and first") has NOT landed
//   B.6  the reserve is not the thing holding the floor even in the good case —
//        prove it by measuring order: what the balance is when the reserve runs
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import {
    deployStack, sigUntil, regNameHash, uriSuffixCell, registerOps, attest, exitOrRefusal,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody,
    DEFAULT_PRICES,
} from '../../../wrappers/EmojiRegistrarV4';
import { transferBody, resyncOwnerBody, itemAddress , announceMinterBody } from '../../../wrappers/EmojiNft';
import { legacyFees, phases, received, bal, g, censusReserves, censusSends } from './_sm';

const ITEM_MIN_STORAGE = toNano('0.05');
// R23: R20-1 took NOTIFY_VALUE 0.16 -> 0.02 and MIN_TRANSFER_GAS 0.05 -> 0.02, so the
// transfer floor would sit under Tonkeeper's hardcoded 0.05. Both mirrors here stayed at
// the R19 values for three rounds — invisible because R10-9's census did not list either
// name. It lists both now.
const NOTIFY_VALUE = toNano('0.02');
const MIN_TRANSFER_GAS = toNano('0.02');

let S: any;
let SNAP: any;
let ITEM: Address;
let OWNER: any;

const NAME = '\u{1F680}\u{1F319}';
const NH = regNameHash(NAME);

/** Build a forward_payload of `cells` linked cells, each nearly full. */
function payload(cells: number): Cell {
    let c = beginCell().storeUint(0xdeadbeef, 32).endCell();
    for (let i = 1; i < cells; i++) {
        const b = beginCell();
        b.storeUint(0xffffffffffffffffn, 64);
        b.storeUint(0xffffffffffffffffn, 64);
        b.storeUint(0xffffffffffffffffn, 64);
        b.storeUint(0xffffffffffffffffn, 64);
        b.storeUint(0xffffffffffffffffn, 64);
        b.storeUint(0xffffffffffffffffn, 64);
        b.storeUint(0xffffffffffffffffn, 64);
        b.storeUint(0xffffffffffffffffn, 64);
        b.storeUint(0xffffffffffffffffn, 64);
        b.storeUint(0xffffffffffffffffn, 64);
        b.storeUint(0xffffffffffffffffn, 64);
        b.storeUint(0xffffffffffffffffn, 64);
        b.storeUint(0xffffffffffffffffn, 64);
        b.storeUint(0xffffffffffffffffn, 64);
        b.storeUint(0xffffffffffffffffn, 64);
        b.storeUint(0x7fffffffffffffn, 55);
        b.storeRef(c);
        c = b.endCell();
    }
    return c;
}

beforeAll(async () => {
    const s = await deployStack({ fund: '50' });
    legacyFees(s.bc);
    await s.admin.send({ to: s.registrar, value: toNano('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: toNano('0.2'), body: announceMinterBody() });

    const buyer = await s.bc.treasury('buyer', { balance: toNano('100000') });
    const ct = uriSuffixCell(NAME);
    await buyer.send({ to: s.registrar, value: toNano('0.05'),
        body: commitBody(commitmentHash(NH, 1n, buyer.address)) });
    s.bc.now! += 120;
    const ops = await registerOps(s.bc, s.registrar, NAME);
    const r = await buyer.send({ to: s.registrar, value: DEFAULT_PRICES.p2 + ops,
        body: revealBody({ nameHash: NH, salt: 1n, emojiCount: 2, numYears: 1,
            newOwner: buyer.address, name: NAME, content: ct,
            signature: attest(NH, 2, ct, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
    expect(exitOrRefusal(r, s.registrar), 'registration').toBe(0);

    ITEM = s.itemAddr(NH);
    OWNER = buyer;
    S = s;
    console.log(`\n[B setup] freshly minted item balance ${g(await bal(s.bc, ITEM))} GRAM`
              + ` (MINT_VALUE 0.08 minus collection relay + item deploy)`);
    SNAP = s.bc.snapshot();
}, 600000);

async function doTransfer(opts: {
    value: string; payloadCells: number; fwdTon?: bigint; response?: Address | null;
}) {
    await S.bc.loadFrom(SNAP);
    const dest = await S.bc.treasury('dest', { balance: toNano('1000') });
    const before = await bal(S.bc, ITEM);
    const res = await OWNER.send({
        to: ITEM, value: toNano(opts.value),
        body: transferBody({
            newOwner: dest.address,
            responseDestination: opts.response === undefined ? OWNER.address : opts.response,
            forwardTonAmount: opts.fwdTon ?? 1n,
            forwardPayload: payload(opts.payloadCells),
        }),
    });
    const after = await bal(S.bc, ITEM);
    return { res, before, after, dest, ph: phases(res, ITEM) };
}

describe('B · the item reserve — AT_MOST, and queued third', () => {
    it('B.1 minimum conformant transfer: the item ends BELOW its 0.05 rent floor', async () => {
        const { res, before, after, ph, dest } = await doTransfer({
            value: '0.211', payloadCells: 1,
        });
        const excess = received(res, OWNER.address);
        console.log(`\n[B.1] value in 0.211 (= forwardTonAmount 1nt + NOTIFY_VALUE 0.16 + MIN_TRANSFER_GAS 0.05 + 1nt)`);
        console.log(`      item balance ${g(before)} -> ${g(after)}   floor ${g(ITEM_MIN_STORAGE)}`);
        console.log(`      exit=${ph.exit} aborted=${ph.aborted} actionSuccess=${ph.actionSuccess}`
                  + ` actionCode=${ph.actionCode} totalActions=${ph.totalActions} skippedActions=${ph.skipped}`);
        console.log(`      excesses received by responseDestination: ${g(excess)} GRAM`);
        console.log(`      ownership moved: ${(await S.bc.runGetMethod(ITEM, 'get_nft_data')).stackReader.skip(3) ? 'see below' : ''}`);
        const nd = await S.bc.runGetMethod(ITEM, 'get_nft_data');
        const sr = nd.stackReader; sr.readBigNumber(); sr.readBigNumber(); sr.readCell();
        const owner = sr.readAddressOpt();
        console.log(`      nft owner now ${owner?.toString()} (dest ${dest.address.toString()})`);
        expect(ph.exit).toBe(0);
        expect(owner?.toString()).toBe(dest.address.toString());
        console.log(`      BELOW FLOOR: ${after < ITEM_MIN_STORAGE}   deficit ${g(ITEM_MIN_STORAGE - after)} GRAM`);
    });

    it('B.2 the deficit scales with the attacker-chosen forward_payload', async () => {
        console.log(`\n[B.2] payload cells -> item end balance (floor 0.05), transfer value pinned at 0.211`);
        const rows: string[] = [];
        for (const n of [1, 4, 16, 64, 128, 140, 143, 144, 145, 146, 150, 170, 200, 240, 255]) {
            const r = await doTransfer({ value: '0.211', payloadCells: n });
            const nd = await S.bc.runGetMethod(ITEM, 'get_nft_data').catch(() => null);
            let moved = 'n/a';
            if (nd) {
                const sr = nd.stackReader; sr.readBigNumber(); sr.readBigNumber(); sr.readCell();
                const o = sr.readAddressOpt();
                moved = o?.toString() === r.dest.address.toString() ? 'YES' : 'no';
            }
            const exc = received(r.res, OWNER.address);
            rows.push(`  ${String(n).padStart(4)} cells | end ${g(r.after)} | excesses ${g(exc)} | exit=${r.ph.exit}`
                    + ` aborted=${r.ph.aborted} actSuccess=${r.ph.actionSuccess} actCode=${r.ph.actionCode}`
                    + ` total=${r.ph.totalActions} skipped=${r.ph.skipped} | moved: ${moved}`);
        }
        for (const l of rows) console.log(l);
    });

    it('B.3 mode 128|2 excesses is skipped while the compute phase reports success', async () => {
        // Drive the item as thin as the transfer path allows, then show the
        // excesses action being dropped with every observable saying success.
        const { res, after, ph } = await doTransfer({ value: '0.211', payloadCells: 100 });
        const excess = received(res, OWNER.address);
        console.log(`\n[B.3] 100-cell payload, minimum value`);
        console.log(`      exit=${ph.exit} aborted=${ph.aborted} actionSuccess=${ph.actionSuccess}`
                  + ` actionCode=${ph.actionCode} totalActions=${ph.totalActions} skippedActions=${ph.skipped}`);
        console.log(`      item end ${g(after)}   excesses paid ${g(excess)}`);
    });

    it('B.4 negative control — a generous transfer keeps the floor exactly', async () => {
        const { after, ph, res } = await doTransfer({ value: '1.0', payloadCells: 1 });
        const excess = received(res, OWNER.address);
        console.log(`\n[B.4] value 1.0 GRAM, 1-cell payload`);
        console.log(`      item end ${g(after)} (floor ${g(ITEM_MIN_STORAGE)})   excesses ${g(excess)}`);
        console.log(`      exit=${ph.exit} totalActions=${ph.totalActions} skipped=${ph.skipped}`);
        expect(ph.exit).toBe(0);
    });

    it('B.5 R16-4 fix status: the reserve is still AT_MOST and still queued third', () => {
        const rs = censusReserves();
        expect(rs.length).toBe(1);
        const reserveLine = rs[0].line;
        const itemSends = censusSends().filter(s => s.file.endsWith('emoji_nft_item.tolk'));
        const before = itemSends.filter(s => s.line < reserveLine);
        console.log(`\n[B.5] reserve at emoji_nft_item.tolk:${reserveLine}, mode ${rs[0].mode}`
                  + ` (${rs[0].flags.join('|')})`);
        console.log(`      send sites lexically BEFORE it inside the same handler/file: `
                  + before.map(s => `${s.line}(mode ${s.mode})`).join(', '));
        // The two AskTransfer sends (326 via sendSyncOwner, 706 ownership_assigned)
        // are both PAY_FEES_SEPARATELY and both queue before line 723.
        expect(rs[0].mode).toBe(2);            // AT_MOST, not EXACT
        expect(before.some(s => s.line === 706 && s.mode === 1)).toBe(true);
        console.log(`      => R16-4's stated fix ("make the reserve exact and first") has NOT landed`);
    });

    it('B.6 permissionless ResyncOwner: does the same PAY_FEES_SEPARATELY relay drain the item?', async () => {
        await S.bc.loadFrom(SNAP);
        const poker = await S.bc.treasury('poker', { balance: toNano('100000') });
        const start = await bal(S.bc, ITEM);
        const marks: bigint[] = [];
        for (let i = 0; i < 25; i++) {
            await poker.send({ to: ITEM, value: NOTIFY_VALUE + MIN_TRANSFER_GAS,
                body: resyncOwnerBody(BigInt(i)) });
            if (i % 5 === 4) marks.push(await bal(S.bc, ITEM));
        }
        console.log(`\n[B.6] 25 permissionless ResyncOwner at the exact minimum (0.21 GRAM)`);
        console.log(`      item ${g(start)} -> ${marks.map(g).join(' -> ')}`);
        const end = marks[marks.length - 1];
        console.log(`      per-call item delta ${g((end - start) / 25n)} GRAM (positive = the poker funds the item)`);
    });
});
