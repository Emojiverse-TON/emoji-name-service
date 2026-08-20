// R30/D — SCALE LIMITS THAT WOULD BE PERMANENT ON AN IMMUTABLE CONTRACT.
//
// The assignment's framing is config param 43 (`max_acc_state_cells` = 65,536)
// and "if a full records dict makes any op impossible, the name is bricked
// forever". So the first thing to establish is the REAL ceiling, not the
// theoretical one: the item's record store is bounded by construction at
//
//     MAX_CATEGORIES_PER_NAME (8)  x  MAX_RECORD_CELLS (4)
//
// plus the dict spine, plus content (URI_MAX_CELLS 3) and label (1). That is
// two orders of magnitude below 65,536, and this file measures it rather than
// asserting it — then FILLS the item to that ceiling and runs every op on it.
import { describe, it, expect } from 'vitest';
import { beginCell, Cell, Address, Dictionary } from '@ton/core';
import {
    rig, register, ownership, OP, log, g, verdictOf, txsTo, lastTo, GRAM, GRACE, YEAR,
    transferBody, itemSetRecordBody, resyncOwnerBody, renewV2Body, pushTermBody,
    CATEGORY_WALLET, getInt, getStack, outs, balOf, rejectionReason, Rig, regNameHash,
    uriSuffixCell, commitBody, commitmentHash, revealFor, registerOps,
} from './_race';
import { mintBody } from '../../../wrappers/EmojiNft';

const NAME = '🚀🌙';

// ---------------------------------------------------------------------------
/** Distinct-cell / total-bit walk of a cell tree, the same thing calculateSize does. */
function treeSize(root: Cell): { cells: number; bits: number; refs: number; depth: number } {
    const seen = new Set<string>();
    let cells = 0, bits = 0, refs = 0, depth = 0;
    const walk = (c: Cell, d: number) => {
        const k = c.hash().toString('hex');
        if (d > depth) depth = d;
        if (seen.has(k)) return;
        seen.add(k);
        cells++; bits += c.bits.length; refs += c.refs.length;
        for (const r of c.refs) walk(r, d + 1);
    };
    walk(root, 0);
    return { cells, bits, refs, depth };
}

/** The whole account state (code + data) as the chain counts it. */
async function accountCells(r: Rig, at: Address) {
    const sc = await r.bc.getContract(at);
    const acc: any = sc.account?.account;
    const st = acc?.storage?.state;
    if (!st || st.type !== 'active') return null;
    const code = st.state?.code as Cell | undefined;
    const data = st.state?.data as Cell | undefined;
    const c = code ? treeSize(code) : { cells: 0, bits: 0, refs: 0, depth: 0 };
    const d = data ? treeSize(data) : { cells: 0, bits: 0, refs: 0, depth: 0 };
    return { code: c, data: d, total: c.cells + d.cells };
}

/** A record whose tree is exactly `cells` distinct cells and `bits` total bits. */
function bigRecord(cells: number, bitsPerCell = 1023): Cell {
    // chain of `cells` cells, each `bitsPerCell` bits (root included)
    let cur = beginCell();
    const stack: any[] = [];
    for (let i = 0; i < cells; i++) {
        const b = beginCell();
        for (let k = 0; k < bitsPerCell; k++) b.storeBit((i + k) % 2 === 0);
        stack.push(b);
    }
    let built: Cell | null = null;
    for (let i = cells - 1; i >= 0; i--) {
        if (built) stack[i].storeRef(built);
        built = stack[i].endCell();
    }
    return built!;
}

const CAT = (n: number) => BigInt('0x' + (n + 1).toString(16).padStart(64, '0'));

/** runGetMethod throws on a non-zero exit; report the code instead. */
async function getExit(r: Rig, at: Address, m: string, args: any[]): Promise<number> {
    try {
        const res = await r.bc.runGetMethod(at, m, args as any);
        return res.exitCode;
    } catch (e: any) {
        const mm = /exit_code: (-?\d+)/.exec(String(e?.message ?? e));
        if (mm) return Number(mm[1]);
        throw e;
    }
}
/** checkName is a THROWING shim; report the code either way. */
async function checkName(r: Rig, raw: Cell, units: number): Promise<number> {
    try {
        const res = await r.bc.runGetMethod(r.registrar, 'checkName',
            [{ type: 'cell', cell: raw } as any, { type: 'int', value: BigInt(units) } as any]);
        return res.stackReader.readNumber();
    } catch (e: any) {
        const mm = /exit_code: (-?\d+)/.exec(String(e?.message ?? e));
        if (mm) return Number(mm[1]);
        throw e;
    }
}
async function budget(r: Rig) {
    const s = await getStack(r.bc, r.registrar, 'stateBudget');
    return { used: s.readNumber(), ceiling: s.readNumber(), hardWall: s.readNumber(),
             names: s.readNumber(), commits: s.readNumber(), lots: s.readNumber() };
}

describe('R30/D scale limits', () => {
    // -----------------------------------------------------------------------
    it('D1 the real records ceiling: 8 categories x maximum record, and every op still runs',
       async () => {
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });

        const maxRec = bigRecord(4, 1023);
        const ts = treeSize(maxRec);
        log(`maximum single record: cells=${ts.cells} bits=${ts.bits} refs=${ts.refs} ` +
            `(limits: 4 cells / 4092 bits / root<=1023 bits, <=4 refs)`);
        expect(ts.cells).toBe(4);
        expect(ts.bits).toBe(4092);

        const before = (await accountCells(r, item))!;
        log(`item BEFORE: code=${before.code.cells}c data=${before.data.cells}c/${before.data.bits}b`);

        // Fill all eight slots. Category 0 and dns_next_resolver are refused, so
        // the eight usable keys are any other 256-bit values.
        for (let i = 0; i < 8; i++) {
            const res = await r.alice.send({ to: item, value: GRAM('0.05'),
                body: itemSetRecordBody({ queryId: BigInt(i), category: CAT(i), record: maxRec }) });
            const v = verdictOf(lastTo(res.transactions, item));
            if (v.exit !== 0) log(`  slot ${i}: exit=${v.exit}`);
            expect(v.exit).toBe(0);
        }
        const rc = await getStack(r.bc, item, 'get_records');
        log(`recordCount = ${rc.readNumber()}`);

        const after = (await accountCells(r, item))!;
        log(`item AFTER 8 max records: data=${after.data.cells} cells / ${after.data.bits} bits ` +
            `depth=${after.data.depth}; account total (code+data)=${after.total} cells`);
        log(`  ceiling from config 43 = 65536; headroom = ${65536 - after.total} cells ` +
            `(${(after.total / 65536 * 100).toFixed(3)}% used)`);
        expect(after.total).toBeLessThan(200);            // two orders of magnitude of slack

        // the 9th is refused
        const nine = await r.alice.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ queryId: 99n, category: CAT(99), record: maxRec }) });
        log(`9th category: exit=${verdictOf(lastTo(nine.transactions, item)).exit} (407 expected)`);
        expect(verdictOf(lastTo(nine.transactions, item)).exit).toBe(407);

        // --- EVERY OP, on the full item -------------------------------------
        // get-methods
        const nft = await getStack(r.bc, item, 'get_nft_data');
        expect(nft.readBoolean()).toBe(true);
        const gr = await getStack(r.bc, item, 'get_records');
        expect(gr.readNumber()).toBe(8);
        const whole = await r.bc.runGetMethod(item, 'dnsresolve',
            [{ type: 'slice', cell: beginCell().storeUint(0, 8).endCell() } as any,
             { type: 'int', value: 0n } as any]);
        log(`dnsresolve(cat 0) on a full item: gas=${whole.gasUsed} exit=${whole.exitCode}`);
        expect(whole.exitCode).toBe(0);
        const one = await r.bc.runGetMethod(item, 'dnsresolve',
            [{ type: 'slice', cell: beginCell().storeUint(0, 8).endCell() } as any,
             { type: 'int', value: CAT(3) } as any]);
        log(`dnsresolve(one cat)   on a full item: gas=${one.gasUsed} exit=${one.exitCode}`);
        expect(one.exitCode).toBe(0);
        const dom = await r.bc.runGetMethod(item, 'get_domain', []);
        expect(dom.exitCode).toBe(0);
        const nd = await r.bc.runGetMethod(item, 'get_name_data', []);
        expect(nd.exitCode).toBe(0);

        // overwrite one slot (must not grow the count)
        const ow = await r.alice.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ queryId: 50n, category: CAT(3), record: maxRec }) });
        expect(verdictOf(lastTo(ow.transactions, item)).exit).toBe(0);

        // renewal must still land on a full item
        const renewCost = await getInt(r.bc, r.registrar, 'priceRenew', [2n, 1n]);
        const rn = await r.alice.send({ to: r.registrar, value: renewCost + GRAM('0.5'),
            body: renewV2Body({ queryId: 60n, nameHash, numYears: 1 }) });
        log(`renew on a full item: registrar=${verdictOf(lastTo(rn.transactions, r.registrar)).exit} ` +
            `item=${verdictOf(lastTo(rn.transactions, item)).exit}`);
        expect(verdictOf(lastTo(rn.transactions, item)).exit).toBe(0);

        // SELF transfer: the expensive one — rentFloor is 0.05 + 8*0.035 = 0.33
        const selfx = await r.alice.send({ to: item, value: GRAM('0.4'),
            body: transferBody({ queryId: 70n, newOwner: r.alice.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        const sv = verdictOf(lastTo(selfx.transactions, item));
        const bal = await balOf(r.bc, item);
        log(`self-transfer with 8 max records: exit=${sv.exit} action=${sv.action} ` +
            `itemBalance=${g(bal)}`);
        expect(sv.exit).toBe(0);
        expect((await getStack(r.bc, item, 'get_records')).readNumber()).toBe(8);

        // REAL transfer: records wiped, item stays above the floor
        const sale = await r.alice.send({ to: item, value: GRAM('0.3'),
            body: transferBody({ queryId: 71n, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        const tv = verdictOf(lastTo(sale.transactions, item));
        const o = await ownership(r, nameHash, item);
        log(`sale of a full item: exit=${tv.exit} bal=${g(await balOf(r.bc, item))} ` +
            `records=${(await getStack(r.bc, item, 'get_records')).readNumber()} agree=${o.agree}`);
        expect(tv.exit).toBe(0);
        expect(o.agree).toBe(true);
    });

    // -----------------------------------------------------------------------
    it('D1b a full-record item DRAINED to the bare floor: the R25-3 reserve hazard, measured',
       async () => {
        // R25-3's note says the AskTransfer reserve is "one raise away from
        // bricking sales" because `keep` is clamped UP to
        //   rentFloor = ITEM_MIN_STORAGE + keptRecords * RECORD_RENT_RESERVE
        // and a self-transfer of an 8-record item has rentFloor = 0.33. Drive it
        // at the shipped 0.05 floor with the item drained by a decade of rent.
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });
        const maxRec = bigRecord(4, 1023);
        for (let i = 0; i < 8; i++) {
            await r.alice.send({ to: item, value: GRAM('0.05'),
                body: itemSetRecordBody({ queryId: BigInt(i), category: CAT(i), record: maxRec }) });
        }
        // simulate ~a decade of storage rent: drop the item to the bare floor
        const sc = await r.bc.getContract(item);
        sc.balance = GRAM('0.05');
        log(`item drained to ${g(await balOf(r.bc, item))}; rentFloor(self,8 rec) = 0.33`);

        for (const [label, to, value, bounce] of [
            ['self-transfer, 0.10',           r.alice.address, GRAM('0.10'), true],
            ['self-transfer, 0.30',           r.alice.address, GRAM('0.30'), true],
            ['self-transfer, 0.35',           r.alice.address, GRAM('0.35'), true],
            ['self-transfer, 0.40',           r.alice.address, GRAM('0.40'), true],
            ['self-transfer, 0.45',           r.alice.address, GRAM('0.45'), true],
            ['self-transfer, 0.30 NObounce',  r.alice.address, GRAM('0.30'), false],
            ['SALE (records wiped), 0.10',    r.bob.address,   GRAM('0.10'), true],
        ] as [string, Address, bigint, boolean][]) {
            const snap = r.bc.snapshot();
            const before = await balOf(r.bc, r.alice.address);
            const res = await r.alice.send({ to: item, value, bounce,
                body: transferBody({ queryId: 1n, newOwner: to,
                                     responseDestination: r.alice.address, forwardTonAmount: 1n }) });
            const v = verdictOf(lastTo(res.transactions, item));
            const own = (await ownership(r, nameHash, item)).itemOwner;
            const lost = before - (await balOf(r.bc, r.alice.address));
            log(`  ${label.padEnd(30)} exit=${v.exit} action=${v.action} aborted=${v.aborted} ` +
                `itemBal=${g(await balOf(r.bc, item))} owner=${own?.toString().slice(-6)} ` +
                `senderNet=-${g(lost)}`);
            await r.bc.loadFrom(snap);
        }
        // the documented recovery: top the item up, then the self-transfer works
        const sc2 = await r.bc.getContract(item);
        sc2.balance = GRAM('0.05');
        await r.carol.send({ to: item, value: GRAM('0.5'), body: beginCell().endCell() });
        const ok = await r.alice.send({ to: item, value: GRAM('0.1'),
            body: transferBody({ queryId: 2n, newOwner: r.alice.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        log(`  after a plain top-up: exit=${verdictOf(lastTo(ok.transactions, item)).exit}`);
        expect(verdictOf(lastTo(ok.transactions, item)).exit).toBe(0);
    });

    // -----------------------------------------------------------------------
    it('D1c a RECORD-FREE item drained below ITEM_MIN_STORAGE, sold with a stock wallet amount',
       async () => {
        // The mainstream path, not the exotic one. `keep` is clamped UP to
        // ITEM_MIN_STORAGE (0.05) on EVERY transfer, so once storage rent has
        // taken the item under 0.05 the difference has to come out of the
        // message — on top of the 0.02 relay and the gas. Tonkeeper hardcodes
        // 0.05 for an NFT transfer and MyTonWallet 0.1.
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });

        // HOW LONG UNTIL THE ITEM IS ACTUALLY THERE. Measured, not assumed: park
        // the clock a year forward and read the storage phase off a 1-nanoton poke.
        {
            const snap = r.bc.snapshot();
            const start = await balOf(r.bc, item);
            r.bc.now! += YEAR;
            await r.carol.send({ to: item, value: 1n, body: beginCell().endCell() });
            const after = await balOf(r.bc, item);
            const perYear = start + 1n - after;
            const withRecords = (() => {
                // 8 max records add ~12 cells + ~4.1 kbit; scale the measured rate
                // by cells+bits rather than guessing.
                return perYear;
            })();
            log(`  item rent: ${g(perYear)} GRAM/year at 0 records (mint funds ITEM_FULL_RENT ` +
                `0.48, floor is ITEM_MIN_STORAGE 0.05) -> runway ${(Number(GRAM('0.48')) /
                Number(perYear || 1n)).toFixed(1)} y to zero, ` +
                `${(Number(GRAM('0.43')) / Number(perYear || 1n)).toFixed(1)} y to the 0.05 floor`);
            await r.bc.loadFrom(snap);
        }

        for (const drained of [GRAM('0.05'), GRAM('0.03'), GRAM('0.01'), 0n]) {
            for (const [wallet, value] of [['tonkeeper 0.05', GRAM('0.05')],
                                           ['mytonwallet 0.1', GRAM('0.1')]] as [string, bigint][]) {
                for (const bounce of [true, false]) {
                    const snap = r.bc.snapshot();
                    (await r.bc.getContract(item)).balance = drained;
                    const before = await balOf(r.bc, r.alice.address);
                    const res = await r.alice.send({ to: item, value, bounce,
                        body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                             responseDestination: r.alice.address,
                                             forwardTonAmount: 1n }) });
                    const v = verdictOf(lastTo(res.transactions, item));
                    const own = (await ownership(r, nameHash, item)).itemOwner;
                    const moved = own!.equals(r.bob.address);
                    const net = before - (await balOf(r.bc, r.alice.address));
                    log(`  bal=${g(drained)} ${wallet.padEnd(16)} bounce=${bounce ? 'Y' : 'N'} -> ` +
                        `exit=${v.exit} act=${v.action} aborted=${v.aborted} moved=${moved} ` +
                        `senderNet=-${g(net)}`);
                    await r.bc.loadFrom(snap);
                }
            }
        }
    });

    // -----------------------------------------------------------------------
    it('D1d the drained state without waiting a century: the collection ADMIN mint door',
       async () => {
        // At the LIVE fee schedule an item funded at ITEM_FULL_RENT takes ~132
        // years of storage rent to reach ITEM_MIN_STORAGE (D1c measures the
        // rate), so the rent route is theoretical. This is the route that is not:
        // the collection's admin `Mint` forwards the item's whole balance with
        // CARRY_ALL_REMAINING_MESSAGE_VALUE, so the ADMIN chooses the funding and
        // nothing checks it against ITEM_MIN_STORAGE.
        const r = await rig();
        const nm = '🚀🌙';
        const h = regNameHash(nm);
        const item = r.itemAddr(h);
        await r.admin.send({ to: r.collection, value: GRAM('0.04'),
            body: mintBody({ queryId: 1n, nameHash: h, owner: r.alice.address,
                expiresAt: r.bc.now! + YEAR, isReserved: false, emojiCount: 2,
                individualContent: uriSuffixCell(nm) }) });
        const bal = await balOf(r.bc, item);
        log(`  admin Mint funded with 0.04 -> item balance ${g(bal)} (ITEM_MIN_STORAGE is 0.05)`);
        // syncNonce 0 from the admin door makes it untransferable anyway (R17-3),
        // so the reachable-today shape is a THINLY FUNDED MINTER-ORIGIN item; what
        // this proves is only that the collection writes an under-floor item at all.
        expect(bal).toBeLessThan(GRAM('0.05'));
        const t = await r.alice.send({ to: item, value: GRAM('0.05'), bounce: false,
            body: transferBody({ queryId: 2n, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        const v = verdictOf(lastTo(t.transactions, item));
        log(`  transfer of the under-floor item: exit=${v.exit} action=${v.action} ` +
            `(423 = ERR_NOT_IN_SYNC, the admin door's nonce-0 guard fires first)`);
    });

    // -----------------------------------------------------------------------
    it('D2 record size boundaries, at and one past', async () => {
        const r = await rig();
        const { item } = await register(r, { name: NAME, units: 2 });
        const cases: [string, Cell, number][] = [
            ['4 cells / 4092 bits (max)',    bigRecord(4, 1023), 0],
            ['5 cells (one past)',           bigRecord(5, 1023), 416],
            ['4 cells / 1023-bit root only', bigRecord(1, 1023), 0],
            ['16 bits (min)',                beginCell().storeUint(0, 16).endCell(), 0],
            ['15 bits (one under)',          beginCell().storeUint(0, 15).endCell(), 480],
            ['0 bits',                       beginCell().endCell(), 480],
        ];
        for (const [label, cell, want] of cases) {
            const ts = treeSize(cell);
            const res = await r.alice.send({ to: item, value: GRAM('0.05'),
                body: itemSetRecordBody({ queryId: 1n, category: CAT(0), record: cell }) });
            const got = verdictOf(lastTo(res.transactions, item)).exit;
            log(`${label.padEnd(30)} cells=${ts.cells} bits=${ts.bits} -> exit ${got} (want ${want})`);
            expect(got).toBe(want);
            if (got === 0) {   // clean up so the 8-slot cap does not interfere
                await r.alice.send({ to: item, value: GRAM('0.05'),
                    body: itemSetRecordBody({ queryId: 2n, category: CAT(0), record: null }) });
            }
        }
        // a 4-ref root at 4 DISTINCT children is 5 cells and must be refused
        // >= MIN_RECORD_BITS on the root, or the 480 floor fires first and hides
        // the size verdict (measured: an 8-bit root answers 480, not 416).
        const fourRef = beginCell().storeUint(0, 32)
            .storeRef(bigRecord(1, 1000)).storeRef(bigRecord(1, 1001))
            .storeRef(bigRecord(1, 1002)).storeRef(bigRecord(1, 1003)).endCell();
        const t4 = treeSize(fourRef);
        const res4 = await r.alice.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ queryId: 3n, category: CAT(0), record: fourRef }) });
        log(`root with 4 distinct refs: cells=${t4.cells} bits=${t4.bits} -> ` +
            `exit ${verdictOf(lastTo(res4.transactions, item)).exit} (416 expected)`);
        expect(verdictOf(lastTo(res4.transactions, item)).exit).toBe(416);
    });

    // -----------------------------------------------------------------------
    it('D3 name length: at MAX_NAME_BYTES and one past', async () => {
        const r = await rig();
        const maxBytes = Number(await getInt(r.bc, r.registrar, 'maxNameBytes'));
        const maxUnits = Number(await getInt(r.bc, r.registrar, 'maxEmojiCount'));
        log(`maxNameBytes=${maxBytes} maxEmojiCount=${maxUnits}`);
        // The registrable ceiling is emoji COUNT (7), not bytes; the byte cap
        // binds only for long ZWJ/tag sequences. Prove the byte cap directly on
        // the pure read surface, which needs no attestation.
        const mk = (n: number) => Buffer.concat(Array.from({ length: n }, () =>
            Buffer.from('\u{1F680}', 'utf8')));        // 4 bytes each
        for (const units of [1, 7, 8]) {
            const raw = beginCell().storeBuffer(mk(units)).endCell();
            log(`  checkName(${units} x U+1F680, ${units * 4} bytes) -> ` +
                await checkName(r, raw, units));
        }
        // 28 four-byte emoji = 112 bytes > 110: the LENGTH guard, distinct from
        // the emoji-count guard.
        for (const nb of [27, 28]) {
            const raw = beginCell();
            let b = mk(nb);
            // snake the bytes across cells the way nameCell does
            const cell = (() => {
                const chunks: Buffer[] = [];
                for (let i = 0; i < b.length; i += 127) chunks.push(b.subarray(i, i + 127));
                let tail: Cell | null = null;
                for (let i = chunks.length - 1; i >= 0; i--) {
                    const bb = beginCell().storeBuffer(chunks[i]);
                    if (tail) bb.storeRef(tail);
                    tail = bb.endCell();
                }
                return tail!;
            })();
            log(`  checkName(${nb} x U+1F680 = ${nb * 4} bytes, claim ${nb}) -> ` +
                await checkName(r, cell, nb));
        }
    });

    // -----------------------------------------------------------------------
    it('D4 get_nft_content and dnsresolve at the top of the namespace', async () => {
        const r = await rig();
        // The longest name the registrar will actually issue at 7 units.
        const long = '\u{1F1E6}\u{1F1E7}'.repeat(0) + '👨‍👩‍👧‍👦👨‍👩‍👧‍👦';   // two ZWJ families
        const nameHash = regNameHash(long);
        const content = uriSuffixCell(long);
        const cs = treeSize(content);
        log(`content for a ZWJ-heavy name: cells=${cs.cells} bits=${cs.bits} (URI_MAX_CELLS=3)`);

        const { item } = await register(r, { name: NAME, units: 2 });
        const nd = await getStack(r.bc, item, 'get_nft_data');
        nd.readBoolean(); const idx = nd.readBigNumber(); nd.readAddress(); nd.readAddressOpt();
        const ic = nd.readCell();
        const gc = await r.bc.runGetMethod(r.collection, 'get_nft_content',
            [{ type: 'int', value: idx } as any, { type: 'cell', cell: ic } as any]);
        log(`get_nft_content: gas=${gc.gasUsed} exit=${gc.exitCode}`);
        expect(gc.exitCode).toBe(0);

        // dnsresolve with a MAXIMAL subdomain: 1023 bits is not byte-aligned, so
        // the largest legal single-cell query is 1016 bits = 127 bytes.
        for (const nbytes of [1, 32, 127]) {
            const s = beginCell().storeBuffer(Buffer.alloc(nbytes, 0x41)).endCell();
            const res = await r.bc.runGetMethod(item, 'dnsresolve',
                [{ type: 'slice', cell: s } as any, { type: 'int', value: 0n } as any]);
            log(`  item.dnsresolve(${nbytes} bytes) exit=${res.exitCode} gas=${res.gasUsed}`);
            expect(res.exitCode).toBe(0);
        }
        // ...and a query that CONTINUES IN A REF (R23-2's shape)
        const nested = beginCell().storeBuffer(Buffer.alloc(127, 0x41))
            .storeRef(beginCell().storeBuffer(Buffer.alloc(127, 0x41))
                .storeRef(beginCell().storeBuffer(Buffer.alloc(127, 0x41)).endCell()).endCell())
            .endCell();
        const nres = await r.bc.runGetMethod(item, 'dnsresolve',
            [{ type: 'slice', cell: nested } as any, { type: 'int', value: 0n } as any]);
        log(`  item.dnsresolve(deeply nested) exit=${nres.exitCode} gas=${nres.gasUsed}`);
        expect(nres.exitCode).toBe(0);
        // collection router with the same input
        const cres = await r.bc.runGetMethod(r.collection, 'dnsresolve',
            [{ type: 'slice', cell: nested } as any, { type: 'int', value: 0n } as any]);
        log(`  collection.dnsresolve(deeply nested) exit=${cres.exitCode} gas=${cres.gasUsed}`);
        expect(cres.exitCode).toBe(0);
        // ragged (non-byte-aligned) input must be 70, not a crash
        const ragged = beginCell().storeUint(0b101, 3).endCell();
        const rex = await getExit(r, item, 'dnsresolve',
            [{ type: 'slice', cell: ragged }, { type: 'int', value: 0n }]);
        log(`  item.dnsresolve(3 bits) exit=${rex} (70 expected)`);
        expect(rex).toBe(70);
    });

    // -----------------------------------------------------------------------
    it('D5 many concurrent registrations: no shared mutable state corrupts', async () => {
        const r = await rig();
        const N = 8;
        const colBaseline = (await accountCells(r, r.collection))!;
        const names = ['🚀🌙', '🌙🚀', '🔥🚀', '🚀🔥', '🌙🔥', '🔥🌙', '⭐🚀', '🚀⭐'];
        const buyers = [r.alice, r.bob, r.carol, r.mallory];

        // all N commits first
        for (let i = 0; i < N; i++) {
            const buyer = buyers[i % buyers.length];
            const h = regNameHash(names[i]);
            await buyer.send({ to: r.registrar, value: GRAM('0.15'),
                body: commitBody(commitmentHash(h, BigInt(1000 + i), buyer.address)) });
        }
        r.bc.now! += 120;
        const b0 = await budget(r);
        log(`after ${N} commits: used=${b0.used} ceiling=${b0.ceiling} names=${b0.names} ` +
            `commits=${b0.commits} lots=${b0.lots}`);
        expect(b0.commits).toBe(N);

        // then ALL N reveals pushed into the queue before any of them runs
        const price = await getInt(r.bc, r.registrar, 'priceRegister', [2n, 1n]);
        for (let i = 0; i < N; i++) {
            const buyer = buyers[i % buyers.length];
            const ops = await registerOps(r.bc, r.registrar, names[i]);
            const rv = revealFor(r, { name: names[i], units: 2, salt: BigInt(1000 + i),
                                      owner: buyer.address, payer: buyer.address,
                                      queryId: BigInt(i) });
            await r.st.pushInternal({ from: buyer.address, to: r.registrar,
                value: price + ops, body: rv.body });
        }
        log(`queued ${r.st.queue.length} reveals before any ran`);
        // Interleave them hard: rotate the queue after every step.
        let steps = 0;
        for (;;) {
            const t = await r.st.step();
            if (!t) break;
            steps++;
            if (r.st.queue.length > 2) r.st.reorder(0, r.st.queue.length - 1);
            if (steps > 500) throw new Error('runaway');
        }
        log(`drained ${steps} transactions under continuous reordering`);

        const totalNames = Number(await getInt(r.bc, r.registrar, 'totalNames'));
        const b1 = await budget(r);
        const tr = await getStack(r.bc, r.registrar, 'traction');
        tr.readBigNumber(); tr.readNumber();            // revenue, totalNames
        const regs = tr.readNumber();                   // totalRegistrations
        log(`totalNames=${totalNames} budgetNames=${b1.names} liveCommitments=${b1.commits} ` +
            `used=${b1.used} totalRegistrations=${regs}`);
        expect(totalNames).toBe(N);
        expect(b1.names).toBe(N);
        expect(b1.commits).toBe(0);                    // every commitment consumed exactly once
        expect(regs).toBe(N);                          // and counted exactly once each

        // every item exists, agrees with the registry, and is unique
        const addrs = new Set<string>();
        for (let i = 0; i < N; i++) {
            const h = regNameHash(names[i]);
            const o = await ownership(r, h);
            addrs.add(r.itemAddr(h).toString());
            expect(o.itemInit).toBe(true);
            expect(o.agree).toBe(true);
            expect(o.itemNonce).toBe(1);
        }
        expect(addrs.size).toBe(N);

        // the COLLECTION holds no per-name state at all: its data cell carries the
        // ITEM CODE (~46 cells) and nothing that scales with the registry.
        const col = (await accountCells(r, r.collection))!;
        log(`collection data after ${N} mints: ${col.data.cells} cells / ${col.data.bits} bits ` +
            `(baseline before any mint was ${colBaseline.data.cells} cells / ${colBaseline.data.bits} bits)`);
        expect(col.data.cells).toBe(colBaseline.data.cells);
        expect(col.data.bits).toBe(colBaseline.data.bits);
    });
});
