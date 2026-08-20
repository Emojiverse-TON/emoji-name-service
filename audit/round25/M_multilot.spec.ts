// R25/M — THE MULTI-LOT AUCTION BLIND SPOT, CLOSED IN SANDBOX.
//
// The tonsec/TSA pass (AUDIT_R25_TONSEC.md §residual-blind-spots #1) established
// that only ONE `auctions` dict entry is reachable per symbolic run, because the
// key comes from the message body. Every interaction ACROSS two or more
// concurrently live lots therefore has zero symbolic coverage, and the `Auction`
// struct changed twice in R24 (R24-6 added `listedAt`, R24-7 deleted
// `policyHash`).
//
// This file drives many concurrently live lots and, AFTER EVERY MESSAGE, parses
// the registrar's real c4 and re-derives the four ledger invariants from the
// dict itself rather than trusting the counters:
//
//     escrowedTotal == SUM(a.highBid) over lots with a.highBidder != null
//     liveLots      == |auctions|
//     balance       >= escrowedTotal
//     stateBudget().lots == |auctions|
//
// plus a fifth that only exists once there is more than one lot: every lot the
// message did not name must be BYTE-IDENTICAL afterwards.
import { describe, it, expect } from 'vitest';
import { Address, Cell, Dictionary, DictionaryValue, Slice, beginCell, toNano } from '@ton/core';
import {
    deployStack, GRAM, Stack, exitOrRefusal, wireCollection, stateBudget, ITEM_CODE,
} from '../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, startAuctionBody, placeBidBody, settleAuctionBody,
    cancelAuctionBody, withdrawFeesBody, signAttestationV2, ATT_PURPOSE,
    defaultSigValidUntil, MIN_AUCTION_START_BID,
} from '../../wrappers/EmojiRegistrarV4';

const D = 86400;
const RECLAIM = 2592000;            // UNBID_RECLAIM_WINDOW, registrar:246

const POOL = ['\u{1F680}', '\u{1F319}', '\u{1F31F}', '\u{1F984}', '\u{1F438}', '\u{1F436}',
    '\u{1F431}', '\u{1F98A}', '\u{1F451}', '\u{1F3A8}', '\u{1F3AD}', '\u{1F525}',
    '\u{1F308}', '\u{1F30D}', '\u{1F349}', '\u{1F34A}'];
const name2 = (i: number) => POOL[i % 16] + POOL[Math.floor(i / 16) % 16];

// 4 x family ZWJ = 100 raw bytes -> 300 URI bytes -> 3-cell content (A4's cohort)
const FAM = ['\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}',
             '\u{1F468}‍\u{1F468}‍\u{1F467}‍\u{1F466}',
             '\u{1F469}‍\u{1F469}‍\u{1F467}‍\u{1F466}',
             '\u{1F468}‍\u{1F469}‍\u{1F466}‍\u{1F466}'];
// base-4 digits => 256 DISTINCT 100-byte / 4-unit names (A4 rotated and repeated at i=4)
const longName = (i: number) =>
    [i & 3, (i >> 2) & 3, (i >> 4) & 3, (i >> 6) & 3].map(k => FAM[k]).join('');

// ---------------------------------------------------------------- c4 parsing

interface Auc {
    listedAt: number;
    highBidder: Address | null;
    highBid: bigint;
    startBid: bigint;
    duration: number;
    endsAt: number;
    numYears: number;
    emojiCount: number;
    content: Cell;
    label: Cell;
    raw: string;         // fingerprint of the whole leaf, for cross-lot immutability
}

/** contracts/emoji_registrar_v4.tolk:775 `struct Auction` — field order is the wire order. */
const AuctionValue: DictionaryValue<Auc> = {
    serialize() { throw new Error('read-only'); },
    parse(sl: Slice): Auc {
        const src = sl.clone();
        const listedAt = sl.loadUint(32);
        const highBidder = sl.loadMaybeAddress();
        const highBid = sl.loadCoins();
        const startBid = sl.loadCoins();
        const duration = sl.loadUint(32);
        const endsAt = sl.loadUint(32);
        const numYears = sl.loadUint(16);
        const emojiCount = sl.loadUint(16);
        const content = sl.loadRef();
        const label = sl.loadRef();
        if (sl.remainingBits !== 0 || sl.remainingRefs !== 0) {
            throw new Error(`Auction leaf has ${sl.remainingBits} bits / ${sl.remainingRefs} refs left over`);
        }
        return {
            listedAt, highBidder, highBid, startBid, duration, endsAt, numYears, emojiCount,
            content, label,
            raw: src.asCell().hash().toString('hex'),
        };
    },
};

interface Parsed {
    auctions: Dictionary<bigint, Auc>;
    totalNames: number;
    escrowedTotal: bigint;
    liveLots: number;
    auctionsRoot: Cell | null;
}

/**
 * Storage: admin(addr) pendingAdmin(addr?) pendingAdminAt(32) adminTimelock(32)
 * pendingTimelock(32) pendingTimelockAt(32) config^ auctions(dict) aux^
 * totalNames(32) totalRevenue(128) totalRegistrations(32) totalRenewals(32)
 * escrowedTotal(64) liveLots(32) names(dict)
 */
function parseStorage(data: Cell): Parsed {
    const s = data.beginParse();
    s.loadAddress(); s.loadMaybeAddress();
    s.loadUint(32); s.loadUint(32); s.loadUint(32); s.loadUint(32);
    s.loadRef();                                     // config
    const peek = s.clone();
    const has = peek.loadBit();
    const auctionsRoot = has ? peek.loadRef() : null;
    const auctions = s.loadDict(Dictionary.Keys.BigUint(256), AuctionValue);
    s.loadRef();                                     // aux
    const totalNames = s.loadUint(32);
    s.loadUintBig(128);                              // totalRevenue
    s.loadUint(32); s.loadUint(32);                  // registrations, renewals
    const escrowedTotal = s.loadUintBig(64);
    const liveLots = s.loadUint(32);
    return { auctions, totalNames, escrowedTotal, liveLots, auctionsRoot };
}

async function c4(s: Stack): Promise<Parsed> {
    const sc = await s.bc.getContract(s.registrar);
    const st = sc.account.account!.storage.state as any;
    return parseStorage(st.state.data as Cell);
}

function subtree(root: Cell, into: Set<string> = new Set()): Set<string> {
    const stack = [root];
    while (stack.length) {
        const c = stack.pop()!;
        const h = c.hash().toString('hex');
        if (into.has(h)) continue;
        into.add(h);
        for (const r of c.refs) stack.push(r);
    }
    return into;
}

/**
 * The widest DICT NODE cell — i.e. the thing the 1023-bit `Auction` leaf budget
 * is about. `content` and `label` are REF fields, so their own cells (a 3-cell
 * snake is 1016 bits per cell by construction) are NOT part of that budget and
 * must be excluded, or the measurement silently reports the payload instead.
 */
function widest(root: Cell | null, payload: Cell[] = []): { bits: number; cells: number; nodes: number } {
    if (!root) return { bits: 0, cells: 0, nodes: 0 };
    const all = subtree(root);
    const excl = new Set<string>();
    for (const p of payload) subtree(p, excl);
    let bits = 0, nodes = 0;
    const byHash = new Map<string, Cell>();
    const stack = [root];
    while (stack.length) {
        const c = stack.pop()!;
        const h = c.hash().toString('hex');
        if (byHash.has(h)) continue;
        byHash.set(h, c);
        for (const r of c.refs) stack.push(r);
    }
    for (const [h, c] of byHash) {
        if (excl.has(h)) continue;
        nodes++;
        bits = Math.max(bits, c.bits.length);
    }
    return { bits, cells: all.size, nodes };
}

// ---------------------------------------------------------------- the checker

interface Ledger {
    /** what each live lot's leaf hashed to, last time we looked */
    snap: Map<string, Auc>;
    steps: number;
    maxLots: number;
    maxLeafBits: number;
    interference: string[];
}

async function verify(s: Stack, L: Ledger, label: string, touched: bigint | null) {
    L.steps++;
    const p = await c4(s);
    const bal = (await s.bc.getContract(s.registrar)).balance;

    // 1. escrowedTotal == SUM(highBid) over lots holding a bid — walked, not read
    let sum = 0n;
    let bidded = 0;
    for (const k of p.auctions.keys()) {
        const a = p.auctions.get(k)!;
        if (a.highBidder !== null) { sum += a.highBid; bidded++; }
    }
    if (p.escrowedTotal !== sum) {
        throw new Error(`[${label} #${L.steps}] ESCROW DRIFT: counter=${p.escrowedTotal} walked=${sum}`
            + ` over ${p.auctions.size} lots (${bidded} bid)`);
    }
    // 2. liveLots == |auctions|
    if (p.liveLots !== p.auctions.size) {
        throw new Error(`[${label} #${L.steps}] LOT COUNT DRIFT: counter=${p.liveLots} dict=${p.auctions.size}`);
    }
    // 3. solvency
    if (bal < p.escrowedTotal) {
        throw new Error(`[${label} #${L.steps}] INSOLVENT: balance=${bal} < escrow=${p.escrowedTotal}`);
    }
    // 4. the published budget agrees
    const b = await stateBudget(s.bc, s.registrar);
    if (b.lots !== p.auctions.size) {
        throw new Error(`[${label} #${L.steps}] stateBudget().lots=${b.lots} dict=${p.auctions.size}`);
    }
    // 5. dict-value cell bound (dict NODES only — content/label are ref payload)
    const payload: Cell[] = [];
    for (const k of p.auctions.keys()) {
        const a = p.auctions.get(k)!;
        payload.push(a.content, a.label);
    }
    const w = widest(p.auctionsRoot, payload);
    L.maxLeafBits = Math.max(L.maxLeafBits, w.bits);
    if (w.bits > 1023) throw new Error(`[${label} #${L.steps}] leaf overflow ${w.bits} bits`);

    // 6. CROSS-LOT INTERFERENCE: every lot the message did not name is unchanged.
    for (const [k, before] of L.snap) {
        const key = BigInt('0x' + k);
        if (touched !== null && key === touched) continue;
        const now = p.auctions.get(key);
        if (!now) {
            L.interference.push(`[${label} #${L.steps}] lot ${k.slice(0, 8)} DISAPPEARED while ${touched === null ? 'no lot' : touched.toString(16).slice(0, 8)} was addressed`);
            continue;
        }
        if (now.raw !== before.raw) {
            L.interference.push(`[${label} #${L.steps}] lot ${k.slice(0, 8)} MUTATED: `
                + `listedAt ${before.listedAt}->${now.listedAt} endsAt ${before.endsAt}->${now.endsAt} `
                + `highBid ${before.highBid}->${now.highBid} bidder ${before.highBidder}->${now.highBidder}`);
        }
    }
    // re-snapshot
    L.snap = new Map();
    for (const k of p.auctions.keys()) {
        L.snap.set(k.toString(16).padStart(64, '0'), p.auctions.get(k)!);
    }
    L.maxLots = Math.max(L.maxLots, p.auctions.size);
    return p;
}

function newLedger(): Ledger {
    return { snap: new Map(), steps: 0, maxLots: 0, maxLeafBits: 0, interference: [] };
}

// ---------------------------------------------------------------- senders

async function startLot(s: Stack, nm: string, count: number, opts: {
    startBid?: bigint; duration?: number; years?: number; value?: bigint } = {}) {
    const nh = regNameHash(nm);
    const content = uriSuffixCell(nm);
    const sv = defaultSigValidUntil();
    const sig = signAttestationV2(nh, count, content, s.signer.secretKey, sv,
        s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
    const r = await s.admin.send({
        to: s.registrar, value: opts.value ?? GRAM('1'), sendMode: 1,
        body: startAuctionBody({
            nameHash: nh, emojiCount: count, numYears: opts.years ?? 1,
            startBid: opts.startBid ?? MIN_AUCTION_START_BID,
            duration: opts.duration ?? D, sigValidUntil: sv, name: nm, content, signature: sig }),
    });
    return { nh, r };
}

describe('R25/M — many concurrently live lots (the TSA blind spot)', () => {
    it('M1. two lots: no interleaving of start/bid/outbid/settle/cancel touches the other lot', async () => {
        const s = await deployStack({ fund: '400' });
        await wireCollection(s);
        const L = newLedger();
        const alice = await s.bc.treasury('m1a', { balance: toNano('100000') });
        const bob = await s.bc.treasury('m1b', { balance: toNano('100000') });

        const A = name2(0), B = name2(1);
        const { nh: ha } = await startLot(s, A, 2); await verify(s, L, 'start A', regNameHash(A));
        const { nh: hb } = await startLot(s, B, 2); await verify(s, L, 'start B', hb);

        await alice.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(ha) });
        let p = await verify(s, L, 'bid A', ha);
        // B must still be an untouched, unbid lot with endsAt 0
        expect(p.auctions.get(hb)!.endsAt).toBe(0);
        expect(p.auctions.get(hb)!.highBidder).toBeNull();
        expect(p.escrowedTotal).toBe(toNano('150'));

        await bob.send({ to: s.registrar, value: toNano('158'), body: placeBidBody(ha) });
        p = await verify(s, L, 'outbid A', ha);
        expect(p.escrowedTotal).toBe(toNano('158'));

        await bob.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(hb) });
        p = await verify(s, L, 'bid B', hb);
        expect(p.escrowedTotal).toBe(toNano('308'));
        // A's clock must not have moved when B was bid on
        const endsA = p.auctions.get(ha)!.endsAt;

        s.bc.now = (s.bc.now as number) + D + 1;
        const rs = await bob.send({ to: s.registrar, value: toNano('0.1'), body: settleAuctionBody(ha) });
        expect(exitOrRefusal(rs, s.registrar)).toBe(0);
        p = await verify(s, L, 'settle A', ha);
        // THE CROSS-LOT QUESTION: did settling A touch B's escrow / clock?
        expect(p.auctions.has(ha)).toBe(false);
        expect(p.auctions.get(hb)!.highBid).toBe(toNano('150'));
        expect(p.escrowedTotal).toBe(toNano('150'));
        expect(p.liveLots).toBe(1);
        expect(p.totalNames).toBe(1);
        console.log(`M1 endsAt(A) was ${endsA}; B endsAt=${p.auctions.get(hb)!.endsAt} listedAt=${p.auctions.get(hb)!.listedAt}`);
        console.log(`M1 interference: ${L.interference.length === 0 ? 'NONE' : L.interference.join(' | ')}`);
        expect(L.interference).toEqual([]);
    }, 600_000);

    it('M2. five lots, ALL with 3-cell LONG names, coexisting: leaf bound and ledger hold', async () => {
        const s = await deployStack({ fund: '400' });
        await wireCollection(s);
        const L = newLedger();
        const bidders = [await s.bc.treasury('m2a', { balance: toNano('1000000') }),
                         await s.bc.treasury('m2b', { balance: toNano('1000000') })];
        const hs: bigint[] = [];
        for (let i = 0; i < 5; i++) {
            const nm = longName(i);
            expect(Buffer.byteLength(nm, 'utf8')).toBe(100);
            expect(uriSuffixCell(nm).refs.length).toBe(1);   // 3-cell chain: root + 2 refs
            const { nh, r } = await startLot(s, nm, 4, { value: GRAM('1.2') });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
            hs.push(nh);
            await verify(s, L, `long start ${i}`, nh);
        }
        expect((await c4(s)).auctions.size).toBe(5);
        // bid every lot, then outbid every lot — the widest possible leaf form
        for (let i = 0; i < 5; i++) {
            await bidders[i % 2].send({ to: s.registrar, value: toNano('150'), body: placeBidBody(hs[i]) });
            await verify(s, L, `long bid ${i}`, hs[i]);
        }
        for (let i = 0; i < 5; i++) {
            await bidders[(i + 1) % 2].send({ to: s.registrar, value: toNano('160'), body: placeBidBody(hs[i]) });
            await verify(s, L, `long outbid ${i}`, hs[i]);
        }
        const p = await c4(s);
        expect(p.escrowedTotal).toBe(toNano('800'));
        // a 2^120-1-class bid is unreachable (uint64 escrow caps it), but push the
        // one lot that CAN be pushed as far as the ledger allows
        const pay: Cell[] = [];
        for (const k of p.auctions.keys()) { const a = p.auctions.get(k)!; pay.push(a.content, a.label); }
        const w = widest(p.auctionsRoot, pay);
        console.log(`M2 five 100-byte lots all bid: widest DICT NODE = ${w.bits} bits,`
            + ` dict nodes = ${w.nodes}, whole subtree cells = ${w.cells}`);
        expect(L.maxLeafBits).toBeLessThanOrEqual(1023);
        expect(L.interference).toEqual([]);

        // settle them one at a time; each settle must leave the other four exact
        s.bc.now = (s.bc.now as number) + D + 1;
        let expected = toNano('800');
        for (let i = 0; i < 5; i++) {
            const r = await bidders[0].send({ to: s.registrar, value: toNano('0.1'), body: settleAuctionBody(hs[i]) });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
            expected -= toNano('160');
            const q = await verify(s, L, `long settle ${i}`, hs[i]);
            expect(q.escrowedTotal).toBe(expected);
            expect(q.liveLots).toBe(4 - i);
        }
        expect((await c4(s)).totalNames).toBe(5);
        console.log(`M2 interference: ${L.interference.length === 0 ? 'NONE' : L.interference.join(' | ')}`);
        expect(L.interference).toEqual([]);
    }, 600_000);

    it('M3. twenty concurrent lots: admin cancel, permissionless reclaim, settle, WithdrawFees', async () => {
        const s = await deployStack({ fund: '600' });
        await wireCollection(s);
        const L = newLedger();
        const N = 20;
        const alice = await s.bc.treasury('m3a', { balance: toNano('10000000') });
        const bob = await s.bc.treasury('m3b', { balance: toNano('10000000') });
        const rando = await s.bc.treasury('m3r', { balance: toNano('10000') });
        const hs: bigint[] = [];
        for (let i = 0; i < N; i++) {
            const { nh, r } = await startLot(s, name2(i), 2);
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
            hs.push(nh);
            await verify(s, L, `start ${i}`, nh);
        }
        expect((await c4(s)).liveLots).toBe(N);

        // bid on the even lots
        let esc = 0n;
        for (let i = 0; i < N; i += 2) {
            await alice.send({ to: s.registrar, value: toNano(String(150 + i)), body: placeBidBody(hs[i]) });
            esc += toNano(String(150 + i));
            const p = await verify(s, L, `bid ${i}`, hs[i]);
            expect(p.escrowedTotal).toBe(esc);
        }

        // THE MONEY QUESTION AT SCALE: with 10 lots holding 1,590 GRAM of other
        // people's money, can any admin withdrawal reach it?
        const bal = (await s.bc.getContract(s.registrar)).balance;
        const fr = await s.bc.runGetMethod(s.registrar, 'freeBalance', []);
        const free = fr.stackReader.readBigNumber();
        console.log(`M3 with ${N} lots (10 bid): balance=${bal} escrow=${esc} freeBalance=${free}`
            + ` (reserve demanded for lots alone = ${20n * 500000000n})`);
        // ask for the whole balance anyway
        const rw = await s.admin.send({ to: s.registrar, value: toNano('0.1'),
            body: withdrawFeesBody(bal, s.admin.address) });
        console.log(`M3 WithdrawFees(entire balance ${bal}) -> exit ${exitOrRefusal(rw, s.registrar)}`);
        const pw = await verify(s, L, 'withdraw-all attempt', null);
        expect(pw.escrowedTotal).toBe(esc);
        // and a withdrawal of exactly 1 nanoton
        const rw2 = await s.admin.send({ to: s.registrar, value: toNano('0.1'),
            body: withdrawFeesBody(1n, s.admin.address) });
        console.log(`M3 WithdrawFees(1 nanoton) -> exit ${exitOrRefusal(rw2, s.registrar)}`);
        await verify(s, L, 'withdraw-1 attempt', null);

        // admin cancels three unbid (odd) lots
        for (const i of [1, 3, 5]) {
            const r = await s.admin.send({ to: s.registrar, value: toNano('0.3'), body: cancelAuctionBody(hs[i]) });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
            await verify(s, L, `admin cancel ${i}`, hs[i]);
        }
        // R24-6 permissionless reclaim: refused before the window, accepted after
        const early = await rando.send({ to: s.registrar, value: toNano('0.3'), body: cancelAuctionBody(hs[7]) });
        console.log(`M3 early public reclaim -> ${exitOrRefusal(early, s.registrar)}`);
        expect(exitOrRefusal(early, s.registrar)).toBe(483);   // ERR_AUCTION_NOT_STALE
        await verify(s, L, 'early reclaim refused', hs[7]);

        s.bc.now = (s.bc.now as number) + RECLAIM + 1;
        for (const i of [7, 9, 11]) {
            const r = await rando.send({ to: s.registrar, value: toNano('0.3'), body: cancelAuctionBody(hs[i]) });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
            await verify(s, L, `public reclaim ${i}`, hs[i]);
        }
        // a public reclaim of a lot that HOLDS a bid must be refused, and must
        // leave every other lot alone
        const bad = await rando.send({ to: s.registrar, value: toNano('0.3'), body: cancelAuctionBody(hs[0]) });
        console.log(`M3 public reclaim of a BID lot -> ${exitOrRefusal(bad, s.registrar)}`);
        expect(exitOrRefusal(bad, s.registrar)).toBe(431);     // ERR_AUCTION_LIVE
        await verify(s, L, 'reclaim of bid lot refused', hs[0]);

        // settle every bid lot; escrow must walk down to exactly 0
        for (let i = 0; i < N; i += 2) {
            const r = await bob.send({ to: s.registrar, value: toNano('0.1'), body: settleAuctionBody(hs[i]) });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
            esc -= toNano(String(150 + i));
            const p = await verify(s, L, `settle ${i}`, hs[i]);
            expect(p.escrowedTotal).toBe(esc);
        }
        const fin = await c4(s);
        expect(fin.escrowedTotal).toBe(0n);
        expect(fin.totalNames).toBe(10);
        console.log(`M3 final: lots=${fin.liveLots} names=${fin.totalNames} escrow=${fin.escrowedTotal}`
            + ` maxLots=${L.maxLots} widestLeaf=${L.maxLeafBits} steps=${L.steps}`);
        console.log(`M3 interference: ${L.interference.length === 0 ? 'NONE' : L.interference.join(' | ')}`);
        expect(L.interference).toEqual([]);
    }, 900_000);
});

describe('R25/M4 — 150+ step randomised multi-lot sequence, fixed seed', () => {
    it('M4. seed 0x4d554c54: the ledger never drifts and no lot ever touches another', async () => {
        const s = await deployStack({ fund: '900' });
        await wireCollection(s);
        const L = newLedger();
        const users = [await s.bc.treasury('m4a', { balance: toNano('50000000') }),
                       await s.bc.treasury('m4b', { balance: toNano('50000000') }),
                       await s.bc.treasury('m4c', { balance: toNano('50000000') })];

        let seed = 0x4d55_4c54;                       // "MULT"
        const rnd = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };

        type Lot = { key: bigint; name: string; idx: number; high: bigint; bid: boolean; listedAt: number };
        const live: Lot[] = [];
        const acts: Record<string, number> = {};
        const tally = (k: string) => { acts[k] = (acts[k] ?? 0) + 1; };
        let nextIdx = 0;
        let expectedEscrow = 0n;
        let minted = 0;

        for (let step = 0; step < 165; step++) {
            const roll = rnd(100);
            const now = s.bc.now as number;

            if (roll < 26 || live.length === 0) {
                // START a lot (occasionally a long 3-cell-content one)
                const long = rnd(4) === 0;
                const nm = long ? longName(nextIdx) : name2(nextIdx);
                nextIdx++;
                const count = long ? 4 : 2;
                const { nh, r } = await startLot(s, nm, count, {
                    startBid: MIN_AUCTION_START_BID + toNano(String(rnd(50))),
                    duration: 21600 + rnd(4) * 43200,
                    years: 1 + rnd(3),
                    value: GRAM('1.3'),
                });
                const ok = exitOrRefusal(r, s.registrar) === 0;
                tally(ok ? 'start' : `start-refused-${exitOrRefusal(r, s.registrar)}`);
                if (ok) live.push({ key: nh, name: nm, idx: nextIdx - 1, high: 0n, bid: false, listedAt: now });
                await verify(s, L, `start ${nm}`, nh);
            } else if (roll < 60) {
                // BID on a random live lot (sometimes too low, sometimes a self-outbid)
                const l = live[rnd(live.length)];
                const p0 = await c4(s);
                const a = p0.auctions.get(l.key)!;
                const req = a.highBidder === null ? a.highBid : a.highBid + a.highBid * 500n / 10000n;
                const tooLow = rnd(6) === 0;
                const amt = tooLow ? (req > 1000000n ? req - 1000000n : 1n) : req + toNano(String(rnd(20)));
                const who = users[rnd(3)];
                const r = await who.send({ to: s.registrar, value: amt, body: placeBidBody(l.key) });
                const e = exitOrRefusal(r, s.registrar);
                tally(tooLow ? `bid-low-${e}` : `bid-${e}`);
                if (!tooLow && e === 0) {
                    expectedEscrow += amt - (a.highBidder === null ? 0n : a.highBid);
                    l.high = amt; l.bid = true;
                }
                const p = await verify(s, L, `bid ${l.name}`, l.key);
                if (p.escrowedTotal !== expectedEscrow) {
                    throw new Error(`M4 model/chain escrow mismatch at step ${step}: model=${expectedEscrow} chain=${p.escrowedTotal}`);
                }
            } else if (roll < 74) {
                // ADVANCE THE CLOCK (rarely past the R24-6 reclaim window)
                const dt = rnd(8) === 0 ? RECLAIM + 1 : [600, 3600, 43200, 86400, 172800][rnd(5)];
                s.bc.now = now + dt;
                tally(dt > RECLAIM ? 'clock-jump' : 'clock');
                await verify(s, L, 'clock', null);
            } else if (roll < 86) {
                // SETTLE — half the time an ENDED lot (a settle bot), else random
                const ended = live.filter(x => x.bid);
                const l = (ended.length && rnd(2) === 0) ? ended[rnd(ended.length)] : live[rnd(live.length)];
                const who = users[rnd(3)];
                const r = await who.send({ to: s.registrar, value: toNano('0.1'), body: settleAuctionBody(l.key) });
                const e = exitOrRefusal(r, s.registrar);
                tally(`settle-${e}`);
                if (e === 0) {
                    expectedEscrow -= l.high;
                    minted++;
                    live.splice(live.indexOf(l), 1);
                }
                const p = await verify(s, L, `settle ${l.name}`, l.key);
                if (p.escrowedTotal !== expectedEscrow) {
                    throw new Error(`M4 escrow mismatch after settle at step ${step}: model=${expectedEscrow} chain=${p.escrowedTotal}`);
                }
            } else if (roll < 94) {
                // CANCEL — admin path or the R24-6 permissionless reclaim; prefer
                // an UNBID lot so the reclaim arm is actually reached
                const unbid = live.filter(x => !x.bid);
                const l = (unbid.length && rnd(2) === 0) ? unbid[rnd(unbid.length)] : live[rnd(live.length)];
                const asAdmin = rnd(2) === 0;
                const sender = asAdmin ? s.admin : users[rnd(3)];
                const r = await sender.send({ to: s.registrar, value: toNano('0.3'), body: cancelAuctionBody(l.key) });
                const e = exitOrRefusal(r, s.registrar);
                tally(`${asAdmin ? 'admin' : 'public'}-cancel-${e}`);
                if (e === 0) live.splice(live.indexOf(l), 1);
                const p = await verify(s, L, `cancel ${l.name}`, l.key);
                if (p.escrowedTotal !== expectedEscrow) {
                    throw new Error(`M4 escrow mismatch after cancel at step ${step}: model=${expectedEscrow} chain=${p.escrowedTotal}`);
                }
            } else {
                // WITHDRAWFEES mid-sequence — can the admin ever reach a bidder?
                const fr = await s.bc.runGetMethod(s.registrar, 'freeBalance', []);
                const free = fr.stackReader.readBigNumber();
                const bal = (await s.bc.getContract(s.registrar)).balance;
                const ask = rnd(2) === 0 ? bal : (free > 0n ? free : 1n);
                const r = await s.admin.send({ to: s.registrar, value: toNano('0.1'),
                    body: withdrawFeesBody(ask, s.admin.address) });
                tally(`withdraw-${exitOrRefusal(r, s.registrar)}`);
                const p = await verify(s, L, 'withdraw', null);
                if (p.escrowedTotal !== expectedEscrow) {
                    throw new Error(`M4 escrow moved on a WithdrawFees at step ${step}`);
                }
                const b2 = (await s.bc.getContract(s.registrar)).balance;
                if (b2 < p.escrowedTotal) {
                    throw new Error(`M4 WITHDRAWAL REACHED ESCROW at step ${step}: balance=${b2} escrow=${p.escrowedTotal}`);
                }
            }
        }

        const fin = await c4(s);
        console.log(`M4 actions:`, acts);
        console.log(`M4 steps=${L.steps} maxConcurrentLots=${L.maxLots} widestLeaf=${L.maxLeafBits}`
            + ` finalLots=${fin.liveLots} finalEscrow=${fin.escrowedTotal} mintedByHammer=${minted}`
            + ` totalNames=${fin.totalNames}`);
        console.log(`M4 interference: ${L.interference.length === 0 ? 'NONE' : L.interference.join(' | ')}`);
        expect(L.steps).toBeGreaterThan(150);
        expect(L.maxLots).toBeGreaterThan(4);
        expect(fin.liveLots).toBe(fin.auctions.size);
        expect(fin.escrowedTotal).toBe(expectedEscrow);
        expect(L.interference).toEqual([]);
        expect(fin.totalNames).toBe(minted);
    }, 1_800_000);
});

describe('R25/M5 — R25-2 at scale: what ELSE breaks when freeBalance goes deeply negative', () => {
    it('M5. drained registrar + 12 lots: bids, whole refunds, settle and the mint leg all still land', async () => {
        const s = await deployStack({ fund: '400' });
        await wireCollection(s);
        const L = newLedger();
        const alice = await s.bc.treasury('m5a', { balance: toNano('10000000') });
        const bob = await s.bc.treasury('m5b', { balance: toNano('10000000') });

        // 1. drain to the runbook limit BEFORE listing (exactly the R25-2 sequence)
        const f0 = (await s.bc.runGetMethod(s.registrar, 'freeBalance', [])).stackReader.readBigNumber();
        const rd = await s.admin.send({ to: s.registrar, value: toNano('0.1'),
            body: withdrawFeesBody(f0, s.admin.address) });
        expect(exitOrRefusal(rd, s.registrar)).toBe(0);
        const f1 = (await s.bc.runGetMethod(s.registrar, 'freeBalance', [])).stackReader.readBigNumber();
        console.log(`M5 drained: freeBalance ${f0} -> ${f1}, balance now ${(await s.bc.getContract(s.registrar)).balance}`);
        await verify(s, L, 'drained', null);

        // 2. list 12 lots at the admin floor. 0.5 GRAM/lot of NOTIONAL reserve
        //    appears with nothing funding it.
        const N = 12;
        const hs: bigint[] = [];
        for (let i = 0; i < N; i++) {
            const { nh, r } = await startLot(s, name2(100 + i), 2, { value: GRAM('0.35') });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
            hs.push(nh);
            await verify(s, L, `lot ${i}`, nh);
        }
        const fNeg = (await s.bc.runGetMethod(s.registrar, 'freeBalance', [])).stackReader.readBigNumber();
        console.log(`M5 after ${N} lots: freeBalance = ${fNeg} (${Number(fNeg) / 1e9} GRAM)`);
        expect(fNeg).toBeLessThan(0n);

        // 3. does anything ELSE read freeBalance and break? bid -> outbid -> settle.
        for (let i = 0; i < N; i++) {
            const r = await alice.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(hs[i]) });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
            await verify(s, L, `bid ${i}`, hs[i]);
        }
        // outbid every one and check the refund is WHOLE with free balance negative
        for (let i = 0; i < N; i++) {
            const before = await s.bc.getContract(alice.address);
            const r = await bob.send({ to: s.registrar, value: toNano('158'), body: placeBidBody(hs[i]) });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
            let refunded = 0n;
            for (const t of r.transactions) {
                for (const m of t.outMessages.values()) {
                    if ((m.info as any).dest?.toString() === alice.address.toString()) {
                        refunded += (m.info as any).value?.coins ?? 0n;
                    }
                }
            }
            if (refunded !== toNano('150')) {
                console.log(`M5 SHORT REFUND on lot ${i}: owed 150 GRAM, sent ${refunded}`);
            }
            expect(refunded).toBe(toNano('150'));    // F-1 clamp did NOT bite
            await verify(s, L, `outbid ${i}`, hs[i]);
        }

        // 4. the hammer: does the mint leg land with the float notionally negative?
        s.bc.now = (s.bc.now as number) + D + 1;
        let minted = 0;
        for (let i = 0; i < N; i++) {
            const r = await bob.send({ to: s.registrar, value: toNano('0.1'), body: settleAuctionBody(hs[i]) });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
            const p = await verify(s, L, `settle ${i}`, hs[i]);
            expect(p.liveLots).toBe(N - 1 - i);
            // the ITEM must actually exist and be owned by the winner
            const nd = await s.bc.runGetMethod(s.itemAddr(hs[i]), 'get_nft_data', []);
            const st = nd.stackReader;
            const init = st.readBoolean(); st.readBigNumber(); st.readAddress();
            const owner = st.readAddressOpt();
            expect(init).toBe(true);
            expect(owner!.toString()).toBe(bob.address.toString());
            const ib = (await s.bc.getContract(s.itemAddr(hs[i]))).balance;
            if (i === 0) console.log(`M5 hammer item[0]: initialized=${init} owner=winner balance=${ib}`);
            minted++;
        }
        const fin = await c4(s);
        const fEnd = (await s.bc.runGetMethod(s.registrar, 'freeBalance', [])).stackReader.readBigNumber();
        console.log(`M5 all ${minted} lots hammered: escrow=${fin.escrowedTotal} lots=${fin.liveLots}`
            + ` names=${fin.totalNames} freeBalance=${fEnd}`);
        expect(fin.escrowedTotal).toBe(0n);
        expect(fin.liveLots).toBe(0);
        expect(fin.totalNames).toBe(N);
        expect(L.interference).toEqual([]);
    }, 900_000);
});

describe('R25/M6 — as many concurrent lots as is practical', () => {
    it('M6. 80 concurrent lots, every one bid: counters, leaf bound and getter gas', async () => {
        const s = await deployStack({ fund: '3000' });
        await wireCollection(s);
        const L = newLedger();
        const N = 80;
        const alice = await s.bc.treasury('m6a', { balance: toNano('100000000') });
        const bob = await s.bc.treasury('m6b', { balance: toNano('100000000') });
        const hs: bigint[] = [];
        for (let i = 0; i < N; i++) {
            // every fourth lot carries a 100-byte / 3-cell-content name
            const long = i % 4 === 0;
            const nm = long ? longName(i) : name2(i);
            const { nh, r } = await startLot(s, nm, long ? 4 : 2, { value: GRAM('1.3') });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
            hs.push(nh);
            await verify(s, L, `m6 start ${i}`, nh);
        }
        const p0 = await c4(s);
        expect(p0.liveLots).toBe(N);
        expect(p0.auctions.size).toBe(N);

        let esc = 0n;
        let p1 = p0;
        for (let i = 0; i < N; i++) {
            const r = await alice.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(hs[i]) });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
            esc += toNano('150');
            p1 = await verify(s, L, `m6 bid ${i}`, hs[i]);
        }
        expect(p1.escrowedTotal).toBe(esc);
        const pay: Cell[] = [];
        for (const k of p1.auctions.keys()) { const a = p1.auctions.get(k)!; pay.push(a.content, a.label); }
        const w = widest(p1.auctionsRoot, pay);
        console.log(`M6 ${N} lots all bid: widest DICT NODE = ${w.bits} bits, dict nodes = ${w.nodes},`
            + ` subtree cells = ${w.cells}, escrow = ${esc}`);
        expect(w.bits).toBeLessThanOrEqual(1023);

        // the O(1) getters must still answer at this inventory (R17-6's whole point)
        const t0 = Date.now();
        const fb = (await s.bc.runGetMethod(s.registrar, 'freeBalance', [])).stackReader.readBigNumber();
        const te = (await s.bc.runGetMethod(s.registrar, 'totalEscrowedBids', [])).stackReader.readBigNumber();
        const lc = (await s.bc.runGetMethod(s.registrar, 'liveAuctionCount', [])).stackReader.readBigNumber();
        const b = await stateBudget(s.bc, s.registrar);
        console.log(`M6 getters at ${N} lots (${Date.now() - t0}ms): freeBalance=${fb}`
            + ` escrow=${te} lots=${lc} stateBudget.used=${b.used} ceiling=${b.ceiling}`);
        expect(te).toBe(esc);
        expect(Number(lc)).toBe(N);
        expect(b.lots).toBe(N);

        // interleave a settle of the FIRST lot with 79 others live
        s.bc.now = (s.bc.now as number) + D + 1;
        const r = await bob.send({ to: s.registrar, value: toNano('0.1'), body: settleAuctionBody(hs[0]) });
        expect(exitOrRefusal(r, s.registrar)).toBe(0);
        const p2 = await verify(s, L, 'settle 1 of 80', hs[0]);
        expect(p2.escrowedTotal).toBe(esc - toNano('150'));
        expect(p2.liveLots).toBe(N - 1);
        console.log(`M6 interference after settling 1 of ${N}: `
            + `${L.interference.length === 0 ? 'NONE' : L.interference.join(' | ')}`);
        expect(L.interference).toEqual([]);
    }, 1_800_000);
});

describe('R25/M7 — the detector itself, and the one multi-lot arithmetic edge', () => {
    it('M7a. POSITIVE CONTROL: the cross-lot detector fires when a lot really does change', async () => {
        const s = await deployStack({ fund: '400' });
        await wireCollection(s);
        const L = newLedger();
        const alice = await s.bc.treasury('m7a', { balance: toNano('100000') });
        const A = name2(200), B = name2(201);
        const { nh: ha } = await startLot(s, A, 2); await verify(s, L, 'A', regNameHash(A));
        const { nh: hb } = await startLot(s, B, 2); await verify(s, L, 'B', hb);
        expect(L.interference).toEqual([]);
        // bid on B but TELL the checker we addressed A: B's real mutation must be
        // reported. If this stays empty the whole "interference: NONE" result above
        // is vacuous.
        await alice.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(hb) });
        await verify(s, L, 'mislabelled bid', ha);
        console.log(`M7a detector fired ${L.interference.length} time(s): ${L.interference[0] ?? 'NOTHING — DETECTOR IS BLIND'}`);
        expect(L.interference.length).toBe(1);
        expect(L.interference[0]).toContain('MUTATED');
        // and it also notices a DISAPPEARANCE
        L.interference = [];
        await s.admin.send({ to: s.registrar, value: toNano('0.3'), body: cancelAuctionBody(ha) });
        await verify(s, L, 'mislabelled cancel', hb);
        console.log(`M7a disappearance arm: ${L.interference[0] ?? 'NOTHING'}`);
        expect(L.interference.length).toBe(1);
        expect(L.interference[0]).toContain('DISAPPEARED');
    }, 600_000);

    it('M7b. escrowedTotal is uint64: what happens when the SUM over lots exceeds it', async () => {
        // Per-lot the `coins` field can hold 2^120-1, and R24-7 argues the uint64
        // escrow ledger caps a SINGLE bid. Across many lots the SUM is the binding
        // term and nothing caps it — reachable only with more than one lot, which
        // is precisely what TSA cannot see. 2^64-1 nanoton is 18.45e9 GRAM against
        // a ~5.1e9 GRAM total TON supply, so this is a completeness probe, not a
        // live risk: the question is whether it THROWS or WRAPS.
        const s = await deployStack({ fund: '400' });
        await wireCollection(s);
        const L = newLedger();
        const whale = await s.bc.treasury('whale', { balance: toNano('40000000000') });
        const hs: bigint[] = [];
        for (let i = 0; i < 6; i++) {
            const { nh, r } = await startLot(s, name2(20 + i), 2, { startBid: toNano('3500000000') });
            expect(exitOrRefusal(r, s.registrar)).toBe(0);
            hs.push(nh);
            await verify(s, L, `whale lot ${i}`, nh);
        }
        let last = 0;
        for (let i = 0; i < 6; i++) {
            const r = await whale.send({ to: s.registrar, value: toNano('3500000000'), body: placeBidBody(hs[i]) });
            const e = exitOrRefusal(r, s.registrar);
            const p = await c4(s);
            console.log(`M7b bid ${i} (3.5e9 GRAM): exit ${e} escrowedTotal=${p.escrowedTotal}`
                + ` (uint64 max 18446744073709551615)`);
            if (e !== 0) { last = i; break; }
            last = i + 1;
            await verify(s, L, `whale bid ${i}`, hs[i]);
        }
        const fin = await c4(s);
        // whatever the arm, the ledger must still be EXACT — a silent wrap would
        // show up here as counter != walked sum, which `verify` throws on.
        let sum = 0n;
        for (const k of fin.auctions.keys()) {
            const a = fin.auctions.get(k)!;
            if (a.highBidder !== null) sum += a.highBid;
        }
        console.log(`M7b accepted ${last} whale bids; counter=${fin.escrowedTotal} walked=${sum}`
            + ` balance=${(await s.bc.getContract(s.registrar)).balance}`);
        expect(fin.escrowedTotal).toBe(sum);
        expect((await s.bc.getContract(s.registrar)).balance >= fin.escrowedTotal).toBe(true);
    }, 900_000);
});
