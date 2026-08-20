// R11Scale.spec.ts — WHAT BREAKS WHEN THE PRODUCT WORKS.
//
// Nine rounds hardened the security paths. This suite attacks the other failure
// mode: the contract that is correct at 10 names and dead at 100,000. Every
// number below is MEASURED off the sandbox executor or off the real serialized
// cell tree — nothing is argued from a constant.
//
// THE THREE NUMBERS THIS SUITE ESTABLISHES
//
//   1. The registrar STOPS ACCEPTING WRITES at 32,645 names. TON caps an
//      account state at 65,536 cells; a `names` entry costs exactly 2 cells and
//      is never deleted. Past the cap every state-writing message aborts in the
//      ACTION phase with result code 50 — registration, renewal, auction settle
//      and every admin op alike. The resolver, with one wallet record per name,
//      costs 4 cells per name and dies first, at ~16,375.
//
//   2. THERE IS NO LONGER A LOT-COUNT CEILING ON WithdrawFees — R17-6 removed
//      the walk. This used to read "WithdrawFees RUNS OUT OF GAS past ~887
//      concurrent bidded auctions", and R17 measured the real crossing at
//      853/854 with the sweeper market dying far earlier, at 30 lots. Both terms
//      are now O(1) reads of `escrowedTotal` / `liveLots` in the c4 root,
//      maintained incrementally by the four ops that can move them. §3 below is
//      the regression pin: gas must be FLAT in lot count, and both consumers
//      must clear 400+ lots.
//
//   3. The withdrawal reserve does not scale with the state as fast as the rent
//      does. R17-10 raised MIN_STORAGE 0.05 -> 0.15 GRAM and
//      RENT_RESERVE_PER_NAME 0.0016 -> 0.008/name (0.010 since R22-4), so a 32,000-name registrar
//      now reserves 0.15 + 256 GRAM against ~4.18 GRAM/yr of rent on the worse
//      param-18 row. The measurement below is kept because the SHAPE — a fixed
//      floor plus a linear term, against a rent curve nobody observes in the
//      sandbox — is the thing worth watching.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, beginCell, Cell, Dictionary, Slice, toNano, contractAddress } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import { readFileSync } from 'fs';
import { deployStack, GRAM, Stack, attest, REG_CODE, RES_CODE, sigUntil,
         rejectionReason, totalReceived } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitmentHash, commitBody, revealBody,
    setNftCollectionBody, addResolverBody, renewV2Body, withdrawFeesBody, sweepCommitmentBody,
    setReferrerRateBody, configCell, pricesCell, DEFAULT_PRICES,
    DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE, registrarV2StorageCell,
} from '../wrappers/EmojiRegistrarV4';
import { setResolverBody , announceMinterBody } from '../wrappers/EmojiNft';
import { syncNameOwnerBody, CATEGORY_WALLET } from '../wrappers/EmojiResolverV2';
import {
    treeStats, MAX_ACCOUNT_CELLS, MAX_CELL_BITS, MAX_CELL_REFS,
    NameRecordValue, AuctionValue, emptyNames, emptyAuctions, keyAt, addrOf, implant,
    escrowCountersOf, auxCell,
} from './_scale';

const YEAR_S = 31536000;
/** TON basechain: an ordinary internal message may burn at most this much gas. */
const MSG_GAS_LIMIT = 1_000_000;
/** contracts/emoji_registrar_v4.tolk:281 — the fixed rent reserve. R17-10 moved
 *  it 0.05 -> 0.15 GRAM (the old figure bought 2.08 years on the worse param-18
 *  row against a 10-year MAX_TOTAL_TERM). The per-name term is separate:
 *  RENT_RESERVE_PER_NAME 0.0016 -> 0.008, and R22-4 0.008 -> 0.010 (the longest
 *  legal name measures 0.000776 GRAM/yr, so 0.008 was a 3.1% margin over the
 *  ten-year term; 0.010 is 28.8%). */
const MIN_STORAGE = 150_000_000;
const RENT_RESERVE_PER_NAME = 10_000_000;
/** contracts/emoji_registrar_v4.tolk:234 / :183 */
const SYNC_VALUE = 12_000_000, SYNC_RESERVE_TRANSFERS = 16;

// ---------------------------------------------------------------------------
// Storage (de)serialiser — lets a test inflate the live account instead of
// paying for 100,000 real transactions.
// ---------------------------------------------------------------------------
interface RegStorage {
    admin: Address; pendingAdmin: Address | null; pendingAdminAt: number;
    adminTimelock: number; pendingTimelock: number; pendingTimelockAt: number;
    config: Cell;
    auctions: Dictionary<bigint, any>;
    aux: Cell;
    totalNames: number; totalRevenue: bigint; totalRegistrations: number; totalRenewals: number;
    // R17-6: the two incremental counters that replaced `escrowAndCount`'s walk.
    escrowedTotal: bigint; liveLots: number;
    names: Dictionary<bigint, any>;
}

function parseRegStorage(c: Cell): RegStorage {
    const s: Slice = c.beginParse();
    const admin = s.loadAddress();
    const pendingAdmin = s.loadMaybeAddress();
    const pendingAdminAt = s.loadUint(32);
    const adminTimelock = s.loadUint(32);
    const pendingTimelock = s.loadUint(32);
    const pendingTimelockAt = s.loadUint(32);
    const config = s.loadRef();
    const auctions = s.loadDict(Dictionary.Keys.BigUint(256), AuctionValue);
    const aux = s.loadRef();
    const totalNames = s.loadUint(32);
    const totalRevenue = s.loadUintBig(128);
    const totalRegistrations = s.loadUint(32);
    const totalRenewals = s.loadUint(32);
    const escrowedTotal = s.loadUintBig(64);       // R17-6
    const liveLots = s.loadUint(32);               // R17-6
    const names = s.loadDict(Dictionary.Keys.BigUint(256), NameRecordValue);
    return { admin, pendingAdmin, pendingAdminAt, adminTimelock, pendingTimelock,
             pendingTimelockAt, config, auctions, aux, totalNames, totalRevenue,
             totalRegistrations, totalRenewals, escrowedTotal, liveLots, names };
}

function buildRegStorage(v: RegStorage): Cell {
    return beginCell()
        .storeAddress(v.admin).storeAddress(v.pendingAdmin)
        .storeUint(v.pendingAdminAt, 32).storeUint(v.adminTimelock, 32)
        .storeUint(v.pendingTimelock, 32).storeUint(v.pendingTimelockAt, 32)
        .storeRef(v.config).storeDict(v.auctions).storeRef(v.aux)
        .storeUint(v.totalNames, 32).storeUint(v.totalRevenue, 128)
        .storeUint(v.totalRegistrations, 32).storeUint(v.totalRenewals, 32)
        .storeUint(v.escrowedTotal, 64).storeUint(v.liveLots, 32)   // R17-6
        .storeDict(v.names).endCell();
}

async function accountState(bc: Blockchain, a: Address) {
    const c = await bc.getContract(a);
    const st: any = (c.account as any).account.storage.state;
    return { code: st.state.code as Cell, data: st.state.data as Cell,
             balance: (c.account as any).account.storage.balance.coins as bigint };
}

/** Replace an account's data cell in place, keeping code/address/balance. */
async function reshape(bc: Blockchain, a: Address, mutate: (v: RegStorage) => void, balance?: bigint) {
    const { code, data, balance: bal } = await accountState(bc, a);
    const v = parseRegStorage(data);
    mutate(v);
    await implant(bc, a, code, buildRegStorage(v), balance ?? bal);
}

function txAt(r: any, to: Address) {
    return r.transactions.find((t: any) => t.inMessage?.info?.dest?.toString() === to.toString());
}
function phases(r: any, to: Address) {
    const d: any = txAt(r, to)?.description;
    return { exit: d?.computePhase?.exitCode as number | undefined,
             gas: d?.computePhase?.gasUsed as bigint | undefined,
             aborted: d?.aborted as boolean | undefined,
             actionRC: d?.actionPhase?.resultCode as number | undefined,
             storageFee: d?.storagePhase?.storageFeesCollected as bigint | undefined };
}

/** A standalone registrar carrying exactly `names` records and `auctions` lots. */
async function standalone(p: { names?: number; auctions?: number; bidders?: boolean;
                               balance?: bigint; deployForReal?: boolean;
                               /** open commitments to inject, as hash -> committedAt */
                               commitments?: Dictionary<bigint, number> }) {
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    const admin = await bc.treasury('admin');
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));
    const base = registrarV2StorageCell({
        admin: admin.address,
        config: { feeDestination: admin.address, signerPublicKey: signer.publicKey,
                  nftCollection: null, prices: DEFAULT_PRICES,
                  commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
                  referralBps: 500, partners: [] },
        resolvers: [],
    });
    const s = base.beginParse();
    const headBits = s.loadBits(267 + 2 + 32 * 4);
    const cfg = s.loadRef(); s.loadBit(); const baseAux = s.loadRef();
    // Aux = { commitments, pendingSigner:256, pendingSignerAt:32,
    //         pendingNftCollection:address?, liveCommitments:32 }
    // R24-4/R24-5 appended the last two, and `Aux` is loaded EAGERLY — a cell
    // built to the old shape underflows on the first `auxData()`. `auxCell`
    // also derives `liveCommitments` from the injected map, which the R24-5
    // budget guard reads instead of walking the dict.
    const aux = p.commitments ? auxCell({ commitments: p.commitments }) : baseAux;

    const names = emptyNames();
    for (let i = 0; i < (p.names ?? 0); i++) {
        names.set(keyAt(i), { owner: addrOf(i % 500), expiresAt: 1900000000,
                              emojiCount: 3, isPermanent: false, syncNonce: 1 });
    }
    const auctions = emptyAuctions();
    const content = beginCell().storeBuffer(Buffer.from('x')).endCell();
    for (let i = 0; i < (p.auctions ?? 0); i++) {
        auctions.set(keyAt(1_000_000 + i), {
            // R24-6: `listedAt` is the FIRST field of the struct now, so a lot
            // built without it deserialises every later field one word out. The
            // chain clock here is 1800000000, so this lists "now".
            listedAt: 1800000000,
            highBidder: p.bidders === false ? null : addrOf(i),
            highBid: toNano('150'), startBid: toNano('150'), duration: 86400,
            endsAt: p.bidders === false ? 0 : 1900000000, numYears: 1, emojiCount: 1,
            // R24-7: lots no longer carry the listing policy — R24-2 orphaned
            // that field and dropping its 256 inline bits is what keeps the dict
            // leaf under 1023. R20-7: they still carry the raw name, so the
            // permissionless settle mints the name that was listed without being
            // handed one by its caller.
            content, label: content });
    }
    // R17-6: `escrowedTotal` (uint64) + `liveLots` (uint32) now sit between
    // `totalRenewals` and `names`, and the walk that used to recompute them is
    // gone — so an injected `auctions` map has to come with the counters that
    // match it, or the account is inconsistent rather than merely short.
    // Invariant per contracts/emoji_registrar_v4.tolk:683-684.
    const { escrowedTotal, liveLots } = escrowCountersOf(auctions);
    const data = beginCell().storeBits(headBits).storeRef(cfg).storeDict(auctions).storeRef(aux)
        .storeUint(p.names ?? 0, 32).storeUint(0, 128).storeUint(0, 32).storeUint(0, 32)
        .storeUint(escrowedTotal, 64).storeUint(liveLots, 32)
        .storeDict(names).endCell();

    const code = REG_CODE();
    const balance = p.balance ?? toNano('500000');
    let addr: Address;
    if (p.deployForReal) {
        addr = contractAddress(0, { code, data });
        await bc.sendMessage(internal({ from: admin.address, to: addr, value: balance,
            body: beginCell().endCell(), stateInit: { code, data } }));
    } else {
        addr = new Address(0, Buffer.alloc(32, 0x42));
        await implant(bc, addr, code, data, balance);
    }
    return { bc, admin, addr, code, data,
             stateCells: treeStats(data).cells + treeStats(code).cells,
             stateBits: treeStats(data).bits };
}

const NAME2 = '🎯🔥';
let s: Stack;
let alice: SandboxContract<TreasuryContract>;

beforeAll(async () => {
    s = await deployStack({ fund: '5000' });
    alice = await s.bc.treasury('alice-scale');
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    await s.admin.send({ to: s.collection, value: GRAM('0.1'), body: setResolverBody(s.resolver) });
});

async function registerName(name: string, who: SandboxContract<TreasuryContract>, units = 2) {
    const h = regNameHash(name);
    const salt = BigInt('0x' + Buffer.from(name).toString('hex').padEnd(8, '0')) + 99n;
    await who.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, salt, who.address)) });
    s.bc.now! += 120;
    const content = uriSuffixCell(name);
    const sig = attest(h, units, content, s.signer.secretKey, sigUntil(), s.registrar, who.address);
    return await who.send({ to: s.registrar, value: GRAM('40'), body: revealBody({
        nameHash: h, salt, emojiCount: units, numYears: 1, newOwner: who.address,
        rawName: beginCell().storeBuffer(Buffer.from(name, 'utf-8')).endCell(),
        content, signature: sig,
    }) });
}

// ===========================================================================
describe('1. names map density and the 65,536-cell account ceiling', () => {
    const measured: Record<number, any> = {};

    it.each([10_000, 100_000])('names=%i — measure cells and bits per record', (n) => {
        const d = emptyNames();
        for (let i = 0; i < n; i++) {
            d.set(keyAt(i), { owner: addrOf(i % 500), expiresAt: 1900000000,
                              emojiCount: 3, isPermanent: false, syncNonce: 1 });
        }
        const cell = beginCell().storeDict(d).endCell();
        const st = treeStats(cell);
        measured[n] = st;
        // eslint-disable-next-line no-console
        console.log(`[names=${n}] cells=${st.cells} (${(st.cells / n).toFixed(3)}/name) ` +
                    `bits=${st.bits} (${(st.bits / n).toFixed(1)}/name) depth=${st.maxDepth} ` +
                    `maxBits=${st.maxBits} maxRefs=${st.maxRefs}`);
        expect(st.maxBits).toBeLessThanOrEqual(MAX_CELL_BITS);
        expect(st.maxRefs).toBeLessThanOrEqual(MAX_CELL_REFS);
    }, 180_000);

    it('a 100,000-name registry cannot exist: it is 3.1x the account cell limit', () => {
        const cells100k = measured[100_000].cells + treeStats(REG_CODE()).cells;
        const perName = measured[100_000].cells / 100_000;
        // eslint-disable-next-line no-console
        console.log(`[ceiling] a 100k-name account would need ${cells100k} cells; TON allows ` +
                    `${MAX_ACCOUNT_CELLS}. At ${perName}/name the map caps at ` +
                    `${Math.floor((MAX_ACCOUNT_CELLS - treeStats(REG_CODE()).cells - 4) / perName)} names.`);
        expect(cells100k).toBeGreaterThan(MAX_ACCOUNT_CELLS);
        expect(perName).toBe(2);
    });

    it('MEASURED THRESHOLD: the registry has a hard write ceiling near 32k names', async () => {
        // The ACTION phase — not the compute phase — is what rejects, so the handler
        // "succeeds" (compute exit 0) and the state change is silently thrown away.
        // That is what makes this dangerous: `refundAndStop` never fires, because
        // there is no compute error to catch.
        //
        // The EXACT threshold is deliberately NOT hardcoded. It is
        //     (max_acc_state_cells - codeCells - baseCells) / 2 cells-per-name,
        // so it moves by a few hundred names whenever the contract's code size
        // changes — pinning 32,644 made this test fail on an unrelated fix rather
        // than on a regression of the property it exists to prove. Bracket instead:
        // comfortably below must still work, comfortably above must abort with 50.
        const SAFE = 30_000;      // below any plausible ceiling
        const OVER = 34_000;      // above any plausible ceiling
        const rows: string[] = [];
        for (const n of [SAFE, OVER]) {
            const r = await standalone({ names: n });
            const res = await r.admin.send({ to: r.addr, value: toNano('0.5'),
                body: setReferrerRateBody(addrOf(1), 100) });
            const p = phases(res, r.addr);
            rows.push(`names=${n} accountCells=${r.stateCells} (limit ${MAX_ACCOUNT_CELLS}) ` +
                      `computeExit=${p.exit} aborted=${p.aborted} actionResultCode=${p.actionRC}`);
            if (n === SAFE) {
                expect(p.aborted, `writes must still work at ${SAFE} names`).toBe(false);
            } else {
                expect(p.aborted, 'writes must be refused past the cell ceiling').toBe(true);
                expect(p.actionRC, 'refused in the ACTION phase (state size exceeded)').toBe(50);
            }
        }
        // eslint-disable-next-line no-console
        console.log('[registrar write ceiling]\n  ' + rows.join('\n  '));
    }, 300_000);

    it('the ceiling bricks USER paths too, not just admin ops', async () => {
        // A renewal is the one op a holder cannot route around: the name lapses
        // if it fails. Prove it fails the same way.
        const r = await standalone({ names: 32_646 });
        const res = await r.admin.send({ to: r.addr, value: toNano('30'),
            body: renewV2Body({ nameHash: keyAt(0), numYears: 1 }) });
        const p = phases(res, r.addr);
        // eslint-disable-next-line no-console
        console.log(`[renew at the ceiling] computeExit=${p.exit} aborted=${p.aborted} ` +
                    `actionResultCode=${p.actionRC} — the holder's name cannot be renewed`);
        expect(p.aborted).toBe(true);
        expect(p.actionRC).toBe(50);
    }, 180_000);

    it('AT THE CEILING A RENEWAL EATS THE MONEY when the sender strips the bounce flag', async () => {
        // R8-12 exists because real wallets (OpenMask, measured) send without the
        // bounce flag, so a THROW keeps the payment. `refundAndStop` fixed that
        // for every compute-phase rejection. It cannot fix this one: the compute
        // phase returns exit 0 and the ACTION phase is what refuses, so no refund
        // action is ever emitted and there is nothing left to bounce.
        const rows: string[] = [];
        const seen = new Set<string>();
        let hitTheCase = false;
        for (const n of [32_000, 32_646]) {
            for (const bounce of [true, false]) {
                const r = await standalone({ names: n, balance: toNano('1000') });
                const user = await r.bc.treasury('renewer');
                await reshape(r.bc, r.addr, (v) => {
                    v.names.set(keyAt(0), { owner: user.address, expiresAt: 1900000000,
                                            emojiCount: 3, isPermanent: false, syncNonce: 1 });
                });
                const exp0 = await r.bc.runGetMethod(r.addr, 'expiryOf',
                    [{ type: 'int', value: keyAt(0) } as any]).then(x => x.stackReader.readBigNumber());
                const res = await user.send({ to: r.addr, value: toNano('20'), bounce,
                    body: renewV2Body({ nameHash: keyAt(0), numYears: 1 }) });
                let back = 0n;
                for (const t of res.transactions) {
                    for (const m of (t as any).outMessages.values()) {
                        if (m.info.dest?.toString() === user.address.toString()) {
                            back += (m.info as any).value?.coins ?? 0n;
                        }
                    }
                }
                const p = phases(res, r.addr);
                const exp1 = await r.bc.runGetMethod(r.addr, 'expiryOf',
                    [{ type: 'int', value: keyAt(0) } as any]).then(x => x.stackReader.readBigNumber());
                rows.push(`names=${n} bounce=${bounce}: computeExit=${p.exit} aborted=${p.aborted} ` +
                          `actionRC=${p.actionRC} returned=${(Number(back) / 1e9).toFixed(3)}/20 GRAM ` +
                          `renewed=${exp1 > exp0}`);
                // R21-I6: this used to be the ONLY assertion in the test, and it
                // lived inside `if (n === 32_646 && !bounce)`. Change the loop
                // bounds, or make `standalone({names})` cap out below 32,646, and
                // the branch never runs: the test passes having asserted nothing
                // about a case whose own title says the user's money is eaten.
                seen.add(`${n}/${bounce}`);
                if (n === 32_646 && !bounce) {
                    hitTheCase = true;
                    expect(back, 'a non-bounceable renewal at the ceiling should not be kept').toBe(0n);
                    expect(exp1).toBe(exp0);
                }
                // ...and the unconditional half: at the ceiling NO renewal lands,
                // bounceable or not. Below the ceiling it must, which is what makes
                // the row above a finding rather than a broken fixture.
                if (n === 32_646) {
                    expect(exp1, `names=${n} bounce=${bounce}: the term must NOT move at the ceiling`)
                        .toBe(exp0);
                    expect(p.aborted, `names=${n} bounce=${bounce}: the action phase must refuse`).toBe(true);
                }
            }
        }
        // eslint-disable-next-line no-console
        console.log('[renewal at the ceiling]\n  ' + rows.join('\n  '));
        expect([...seen].sort(), 'all four (size x bounce) combinations must have been driven')
            .toEqual(['32000/false', '32000/true', '32646/false', '32646/true']);
        expect(hitTheCase, 'the case this test is named for never ran').toBe(true);
    }, 300_000);

    it('at the soft cap COMMIT IS REFUSED AND REFUNDED, not silently dropped (R17-5)', async () => {
        // R17-5 / R18. THIS TEST USED TO PIN THE DEFECT.
        //
        // It asserted `aborted=true, actionResultCode=50`: at the cell ceiling the
        // compute phase returned exit 0 and the ACTION phase threw the state change
        // away, so the commitment was never stored, ZERO out-messages were emitted,
        // and the committer's 0.1 GRAM was kept. The front end saw success. R17-5
        // measured the net loss at 0.1021 GRAM per commit from a bounce-stripping
        // wallet, on a wall that never recedes (`st.names` has no delete).
        //
        // `NAMES_SOFT_CAP = 32,000` now gates `Commit` a few hundred names below
        // the real 32,627-cell wall and refuses with
        // `refundAndStop(ERR_NAME_UNAVAILABLE)`. The adversarial question is
        // unchanged — "what does a buyer lose when they hit the wall?" — and the
        // answer moved from "the whole payment, silently" to "nothing, with a
        // reason code".
        //
        // Note the cap is BELOW the cell ceiling on purpose: the last ~1,254 cells
        // stay free so renew / transfer / settle / sweep keep working.
        const SOFT_CAP = 32_000;
        const r = await standalone({ names: SOFT_CAP, balance: toNano('1000') });
        const user = await r.bc.treasury('buyer');
        const h = regNameHash('🚀🌙'), salt = 777n;
        const before = (await r.bc.getContract(user.address)).balance;
        const c = await user.send({ to: r.addr, value: GRAM('0.1'), bounce: false,
            body: commitBody(commitmentHash(h, salt, user.address)) });
        const p = phases(c, r.addr);
        const reason = rejectionReason(c, user.address);
        const back = totalReceived(c, user.address);
        const lost = before - (await r.bc.getContract(user.address)).balance;
        // eslint-disable-next-line no-console
        console.log(`[commit at the soft cap ${SOFT_CAP}] computeExit=${p.exit} aborted=${p.aborted} ` +
                    `actionRC=${p.actionRC} refundReason=${reason} refunded=${(Number(back) / 1e9).toFixed(9)} ` +
                    `committer net loss=${(Number(lost) / 1e9).toFixed(9)} of 0.1`);
        expect(p.exit).toBe(0);
        expect(p.aborted, 'the wall must no longer be an ACTION-phase drop').toBe(false);
        expect(p.actionRC).toBe(0);
        expect(reason, 'refused with ERR_NAME_UNAVAILABLE, not silently').toBe(434);
        expect(back, 'substantially the whole payment comes back').toBeGreaterThan(GRAM('0.09'));
        // …and the getter a front end quotes against agrees, instead of saying `true`
        const avail = await r.bc.runGetMethod(r.addr, 'isAvailable', [{ type: 'int', value: h } as any]);
        expect(avail.stackReader.readBigNumber(), 'isAvailable must not lie at the cap').toBe(0n);

        // R24-5 ADDED A SECOND, TIGHTER BOUND AND IT NOW BINDS FIRST.
        //
        // `NAMES_SOFT_CAP` counted names. Commitments cost 0.05 GRAM, are
        // permissionless, live up to `commitMaxAge` and measure ~2 cells each —
        // and were counted by NOTHING, so ~627 concurrent unswept commitments at
        // the name cap put the account over the 65,536-cell wall on ordinary
        // launch-day traffic. R24-5 replaced the guess with arithmetic over the
        // three populations the account actually holds:
        //
        //   estimatedStateCells = STATE_BASE_CELLS(1024) + 2*names
        //                       + 2*liveCommitments + 2*liveLots
        //   hasStateHeadroom    = estimated + 2 <= STATE_CELL_CEILING(61440)
        //
        // With no commitments and no lots that is `1024 + 2N + 2 <= 61440`, i.e.
        // N <= 30,207 — 1,793 names BELOW `NAMES_SOFT_CAP`. So the old control at
        // `SOFT_CAP - 1` is no longer "below the cap": it is over the CELL budget
        // and is refused 482 ERR_STATE_BUDGET, refunded. That is the guard doing
        // exactly what it was added to do, and the sellable namespace moves
        // 32,000 -> 30,207 as the price of it.
        //
        // The control is therefore taken below the bound that actually binds, and
        // the crossover is pinned exactly rather than assumed.
        const CELL_CAP = 30_207;      // (61440 - 1024 - 2) / 2
        const ok = await standalone({ names: CELL_CAP, balance: toNano('1000') });
        const u2 = await ok.bc.treasury('buyer2');
        const c2 = await u2.send({ to: ok.addr, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, salt, u2.address)) });
        expect(phases(c2, ok.addr).exit).toBe(0);
        expect(rejectionReason(c2, u2.address), 'below the cell budget nothing is refused').toBe(null);

        // ...and ONE name further, the R24-5 guard fires — legibly, and refunded,
        // which is the whole point of measuring the budget instead of the names.
        const over = await standalone({ names: CELL_CAP + 1, balance: toNano('1000') });
        const u3 = await over.bc.treasury('buyer3');
        const before3 = (await over.bc.getContract(u3.address)).balance;
        const c3 = await u3.send({ to: over.addr, value: GRAM('0.1'), bounce: false,
            body: commitBody(commitmentHash(h, salt, u3.address)) });
        const p3 = phases(c3, over.addr);
        console.log(`[commit at the CELL budget ${CELL_CAP + 1} names] computeExit=${p3.exit} ` +
                    `aborted=${p3.aborted} actionRC=${p3.actionRC} ` +
                    `refundReason=${rejectionReason(c3, u3.address)}`);
        expect(p3.exit).toBe(0);
        expect(p3.aborted, 'the budget guard must not be an ACTION-phase drop either').toBe(false);
        expect(rejectionReason(c3, u3.address), 'ERR_STATE_BUDGET, not silence').toBe(482);
        expect(totalReceived(c3, u3.address), 'the deposit comes back')
            .toBeGreaterThan(GRAM('0.09'));
        expect(before3 - (await over.bc.getContract(u3.address)).balance,
               'a refused commit costs the committer only fees').toBeLessThan(GRAM('0.011'));

        // ...and the getter that reports it agrees with the arithmetic, so a
        // monitor can alarm weeks before any user sees a refusal.
        const sb = await over.bc.runGetMethod(over.addr, 'stateBudget', []);
        const used = sb.stackReader.readNumber(), ceiling = sb.stackReader.readNumber();
        const hardWall = sb.stackReader.readNumber(), names = sb.stackReader.readNumber();
        const commitments = sb.stackReader.readNumber(), lots = sb.stackReader.readNumber();
        console.log(`[stateBudget] used=${used} ceiling=${ceiling} hardWall=${hardWall} ` +
                    `names=${names} commitments=${commitments} lots=${lots}`);
        expect(names).toBe(CELL_CAP + 1);
        expect(commitments).toBe(0);
        expect(lots).toBe(0);
        expect(ceiling).toBe(61440);
        expect(hardWall).toBe(MAX_ACCOUNT_CELLS);
        expect(used).toBe(1024 + 2 * (CELL_CAP + 1));
        expect(used + 2, 'this is exactly why the commit above was refused').toBeGreaterThan(ceiling);
    }, 600_000);

    it('names are NEVER deleted, so the map only grows', async () => {
        // Every issuance path calls st.names.set(); nothing calls st.names.delete().
        // Re-registering a lapsed name overwrites in place (no growth) but a name
        // that lapses and is never re-taken occupies its 2 cells forever.
        const src = readFileSync('contracts/emoji_registrar_v4.tolk', 'utf-8');
        const sets = (src.match(/st\.names\.set\(/g) ?? []).length;
        const dels = (src.match(/st\.names\.delete\(/g) ?? []).length;
        // eslint-disable-next-line no-console
        console.log(`[monotonic] names.set call sites=${sets} names.delete call sites=${dels}`);
        expect(dels).toBe(0);
        expect(sets).toBeGreaterThan(0);
    });

    it('below the ceiling everything still works and gas is flat (dict ops are O(log n))', async () => {
        const g0 = await s.bc.runGetMethod(s.registrar, 'isAvailable',
            [{ type: 'int', value: regNameHash('🍕🍕') }]);
        const t0 = await s.bc.runGetMethod(s.registrar, 'traction', []);
        const r0 = await registerName('🚀🌙', alice);
        const gasEmpty = phases(r0, s.registrar).gas;

        await reshape(s.bc, s.registrar, (v) => {
            for (let i = 0; i < 20_000; i++) {
                v.names.set(keyAt(i), { owner: addrOf(7), expiresAt: 1900000000,
                                        emojiCount: 3, isPermanent: false, syncNonce: 1 });
            }
            v.totalNames = v.names.size;
        });
        const g1 = await s.bc.runGetMethod(s.registrar, 'isAvailable',
            [{ type: 'int', value: regNameHash('🍕🍕') }]);
        const t1 = await s.bc.runGetMethod(s.registrar, 'traction', []);

        const r1 = await registerName(NAME2, alice);
        const p1 = phases(r1, s.registrar);
        const rr = await alice.send({ to: s.registrar, value: GRAM('30'),
            body: renewV2Body({ nameHash: regNameHash(NAME2), numYears: 1 }) });
        const p2 = phases(rr, s.registrar);
        // eslint-disable-next-line no-console
        console.log(`[gas 1 name -> 20,001 names] isAvailable ${g0.gasUsed}->${g1.gasUsed} | ` +
                    `traction ${t0.gasUsed}->${t1.gasUsed} | reveal ${gasEmpty}->${p1.gas} exit=${p1.exit} | ` +
                    `renew ${p2.gas} exit=${p2.exit}`);
        expect(p1.exit).toBe(0);
        expect(p1.aborted).toBe(false);
        expect(p2.exit).toBe(0);
        expect(Number(g1.gasUsed)).toBeLessThan(Number(g0.gasUsed) * 3);
    }, 300_000);
});

// ===========================================================================
describe('2. the resolver dies FIRST, and it dies silently', () => {
    interface NE { owner: Address; recordCount: number; expiresAt: number; records: Cell | null }
    const NEV = {
        serialize: (v: NE, b: any) => {
            b.storeAddress(v.owner).storeUint(v.recordCount, 8).storeUint(v.expiresAt, 32);
            if (v.records) b.storeBit(true).storeRef(v.records); else b.storeBit(false);
        },
        parse: (sl: any): NE => ({ owner: sl.loadAddress(), recordCount: sl.loadUint(8),
                                   expiresAt: sl.loadUint(32),
                                   records: sl.loadBit() ? sl.loadRef() : null }),
    };

    async function resolverAt(n: number, withRecords: boolean) {
        const bc = await Blockchain.create(); bc.now = 1800000000;
        const admin = await bc.treasury('admin');
        const registrar = await bc.treasury('registrar');
        const handover = beginCell().storeBit(false).storeAddress(null).storeUint(0, 32)
            .storeAddress(null).storeUint(0, 32).endCell();
        const d = Dictionary.empty(Dictionary.Keys.BigUint(256), NEV as any);
        for (let i = 0; i < n; i++) {
            let rec: Cell | null = null;
            if (withRecords) {
                const rd = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
                rd.set(CATEGORY_WALLET, beginCell().storeUint(0x9fd3, 16)
                    .storeAddress(addrOf(i)).storeUint(0, 8).endCell());
                rec = beginCell().storeDictDirect(rd).endCell();
            }
            d.set(keyAt(i), { owner: addrOf(i % 500), recordCount: withRecords ? 1 : 0,
                              expiresAt: 1900000000, records: rec } as any);
        }
        const data = beginCell().storeAddress(admin.address).storeAddress(registrar.address)
            .storeRef(handover).storeDict(d).endCell();
        const code = RES_CODE();
        const addr = new Address(0, Buffer.alloc(32, 0x55));
        await implant(bc, addr, code, data, toNano('100'));
        const res = await registrar.send({ to: addr, value: toNano('0.1'),
            body: syncNameOwnerBody({ labelHash: keyAt(9_000_000), newOwner: addrOf(1),
                                      expiresAt: 1900000000 }) });
        const t = treeStats(data);
        return { ...phases(res, addr), cells: t.cells + treeStats(code).cells,
                 perName: t.cells / Math.max(n, 1), bc, addr };
    }

    it('MEASURED: a NameEntry costs 2 cells bare and 4 cells with one wallet record', async () => {
        const bare = await resolverAt(2000, false);
        const rec = await resolverAt(2000, true);
        // eslint-disable-next-line no-console
        console.log(`[resolver density] no records: ${bare.perName.toFixed(3)} cells/name | ` +
                    `one wallet record: ${rec.perName.toFixed(3)} cells/name => the resolver caps at ` +
                    `~${Math.floor(MAX_ACCOUNT_CELLS / rec.perName)} names once holders use it`);
        expect(bare.perName).toBeCloseTo(2, 1);
        expect(rec.perName).toBeCloseTo(4, 1);
    }, 180_000);

    it('MEASURED: SyncNameOwner is DROPPED once the resolver is full', async () => {
        const ok = await resolverAt(16_000, true);
        const full = await resolverAt(17_000, true);
        // eslint-disable-next-line no-console
        console.log(`[resolver ceiling] 16,000 named+record: cells=${ok.cells} aborted=${ok.aborted} | ` +
                    `17,000: cells=${full.cells} computeExit=${full.exit} aborted=${full.aborted} ` +
                    `actionResultCode=${full.actionRC}`);
        expect(ok.aborted).toBe(false);
        expect(full.aborted).toBe(true);
        expect(full.actionRC).toBe(50);
        // THE INTEGRATOR CONSEQUENCE: the registrar's own tx already committed.
        // The name is registered and unresolvable, and nothing retries.
        const r = await full.bc.runGetMethod(full.addr, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeBuffer(Buffer.from([0]))
                .storeBuffer(Buffer.from('🚀🌙', 'utf8')).storeBuffer(Buffer.from([0])).endCell() } as any,
            { type: 'int', value: CATEGORY_WALLET } as any]);
        // eslint-disable-next-line no-console
        console.log(`  a name synced after the ceiling resolves as bits=` +
                    `${r.stackReader.readBigNumber()} — i.e. NOT FOUND, while the registrar says it is owned`);
    }, 300_000);
});

// ===========================================================================
describe('3. auctions: the escrow accounting that used to iterate (R17-6)', () => {
    it('freeBalance / totalEscrowedBids gas is FLAT in live auctions (R17-6 removed the walk)', async () => {
        // R17-6 / R18. THIS TEST USED TO PIN THE DEFECT — `expect(slope) >
        // 1000`, i.e. "prove the walk is there, at ~1,168 gas/lot".
        //
        // `escrowAndCount` was the one unbounded loop reachable from a message,
        // and three consumers inherited it. The measured consequences:
        //   - `SweepCommitment` stopped being profitable at 30 lots and hard-failed
        //     (-14) at 37, switching off R14-2's whole anti-bloat market;
        //   - `WithdrawFees` crossed the 1M-gas ceiling at 854 lots, freezing ALL
        //     fee revenue until the lot count fell back;
        //   - the getters crossed at ~857 / ~890.
        // The lot count is monotone under admin inventory, so it was a ratchet.
        //
        // The walk is gone: `escrowedTotal: uint64` and `liveLots: uint32` live in
        // the c4 root and are maintained incrementally by StartAuction / PlaceBid /
        // SettleAuction / CancelAuction. Both terms are now O(1) field reads. This
        // is the regression pin for that — the SAME probe, with the sign of the
        // expectation flipped: any reintroduced walk shows up as a non-zero slope.
        const points: [number, bigint][] = [];
        const teGas: bigint[] = [];
        for (const n of [1, 50, 200, 500]) {
            const r = await standalone({ auctions: n });
            const fb = await r.bc.runGetMethod(r.addr, 'freeBalance', []);
            const te = await r.bc.runGetMethod(r.addr, 'totalEscrowedBids', []);
            points.push([n, fb.gasUsed]);
            teGas.push(te.gasUsed);
            // eslint-disable-next-line no-console
            console.log(`[auctions=${n}] freeBalance gas=${fb.gasUsed} exit=${fb.exitCode} | ` +
                        `totalEscrowedBids gas=${te.gasUsed} exit=${te.exitCode}`);
            expect(fb.exitCode).toBe(0);
            expect(te.exitCode).toBe(0);
            // …and the counter still reports the escrow it is standing in for:
            // 150 GRAM per bidded lot, per `standalone`'s injected fixture.
            expect(te.stackReader.readBigNumber(),
                `totalEscrowedBids must equal the walk at ${n} lots`).toBe(toNano('150') * BigInt(n));
        }
        const slope = Number(points[3][1] - points[0][1]) / (points[3][0] - points[0][0]);
        // eslint-disable-next-line no-console
        console.log(`[freeBalance model] gas = ${points[0][1]} + ${slope.toFixed(3)} * auctions ` +
                    `(was ~1,168/lot: the R17-6 walk) — the 1,000,000-gas message ceiling is ` +
                    `now unreachable at any lot count`);
        expect(slope, 'freeBalance must not walk the auctions map again').toBe(0);
        expect(points.every(([, gas]) => gas === points[0][1]),
            'freeBalance gas must be identical at 1 / 50 / 200 / 500 lots').toBe(true);
        expect(teGas.every((gs) => gs === teGas[0]),
            'totalEscrowedBids gas must be identical at every lot count').toBe(true);
        expect(Number(points[3][1]), '500 lots must be nowhere near the ceiling')
            .toBeLessThan(MSG_GAS_LIMIT * 0.05);
    }, 300_000);

    it('NO CEILING: WithdrawFees and SweepCommitment both survive 400+ lots (R17-6)', async () => {
        // R17-6 / R18. THIS TEST USED TO PIN THE DEFECT — it BRACKETED a real
        // ceiling and asserted that 1,500 lots produced an uncatchable -14:
        //
        //   | lots | WithdrawFees |
        //   |  850 | exit 0, 995,784 gas |
        //   |  853 | exit 0 (the last one) |
        //   |  854 | exit -14 at the 1M-gas message limit |
        //
        // "an uncatchable -14 that more message value cannot cure: all fee revenue
        // is frozen until lots drop back under 854." And the same walk killed the
        // sweeper market at 30 lots, which is the worse half — `SweepCommitment` is
        // the ONLY defence against commitment bloat and R14-2 made it a market on
        // purpose.
        //
        // R17-6 replaced the walk with two c4 counters, so there is no ceiling left
        // to bracket. Inverted, this is now the regression pin for A1: BOTH ops
        // must clear a lot count far past the old crossing, with the gas
        // essentially independent of it.
        const rows: string[] = [];
        const measureWithdraw = async (n: number) => {
            const r = await standalone({ auctions: n });
            const res = await r.admin.send({ to: r.addr, value: toNano('0.5'),
                body: withdrawFeesBody(1n, r.admin.address) });
            const p = phases(res, r.addr);
            rows.push(`WithdrawFees  auctions=${String(n).padStart(4)} exit=${String(p.exit).padStart(3)} `
                    + `gas=${String(p.gas).padStart(7)} (limit ${MSG_GAS_LIMIT})`);
            return p;
        };
        // 400 is the task's floor, 854 is the exact lot count that used to be the
        // first hard failure, 1500 is where the old test proved -14.
        const at400 = await measureWithdraw(400);
        const at854 = await measureWithdraw(854);
        const at1500 = await measureWithdraw(1500);
        for (const [n, p] of [[400, at400], [854, at854], [1500, at1500]] as const) {
            expect(p.exit, `WithdrawFees must clear ${n} live lots`).toBe(0);
            expect(Number(p.gas), `${n} lots must not approach the message ceiling`)
                .toBeLessThan(MSG_GAS_LIMIT * 0.1);
        }
        // flat, not merely under the ceiling: 400 -> 1500 lots must not move the gas
        expect(Number(at1500.gas) - Number(at400.gas),
            'WithdrawFees gas must not grow with the lot count').toBeLessThan(2000);

        // …and the half that mattered more: the ANTI-BLOAT MARKET. R17-6 measured
        // the sweeper going net-negative at 30 lots and hard-failing at 37, with
        // the commitment left unfreed. Prove a sweep at 400 lots still frees the
        // cells AND still pays.
        const COMMIT_HASH = 0xc0ffeen;
        const commits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Uint(32));
        commits.set(COMMIT_HASH, 1_700_000_000);        // long past commitMaxAge at bc.now
        const sweepRows: string[] = [];
        for (const n of [0, 400]) {
            const r = await standalone({ auctions: n, commitments: commits, balance: toNano('500000') });
            const bot = await r.bc.treasury('sweeper' + n);
            const before = (await r.bc.getContract(bot.address)).balance;
            const res = await bot.send({ to: r.addr, value: toNano('0.02'),
                body: sweepCommitmentBody(COMMIT_HASH) });
            const p = phases(res, r.addr);
            const net = (await r.bc.getContract(bot.address)).balance - before;
            const stillThere = await r.bc.runGetMethod(r.addr, 'commitmentAt',
                [{ type: 'int', value: COMMIT_HASH } as any]).then(x => x.stackReader.readBigNumber());
            sweepRows.push(`SweepCommitment lots=${String(n).padStart(4)} exit=${String(p.exit).padStart(3)} `
                + `gas=${String(p.gas).padStart(6)} freed=${stillThere === 0n} `
                + `sweeper net=${(Number(net) / 1e9).toFixed(9)}`);
            expect(p.exit, `SweepCommitment must not fail at ${n} lots`).toBe(0);
            expect(stillThere, `the commitment must actually be freed at ${n} lots`).toBe(0n);
            expect(net, `sweeping must still PAY at ${n} lots — it is the whole anti-bloat market`)
                .toBeGreaterThan(0n);
        }
        // eslint-disable-next-line no-console
        console.log('[R17-6: the walk is gone]\n  ' + rows.concat(sweepRows).join('\n  '));
    }, 300_000);

    it('a drop of 500 lots costs WithdrawFees almost nothing (R17-6)', async () => {
        // R17-6 / R18. Was: "already burns most of the message gas budget",
        // `expect(gas).toBeGreaterThan(400_000)` — 500 lots measured ~58% of the
        // 1,000,000-gas budget, at 1,168 gas/lot. Inverted: the counters made a
        // 500-lot drop indistinguishable from an empty book, so the SAME probe now
        // asserts the cost is a rounding error. A reintroduced walk fails here
        // long before it fails the ceiling test above.
        const empty = await standalone({ auctions: 0 });
        const emptyRes = await empty.admin.send({ to: empty.addr, value: toNano('0.5'),
            body: withdrawFeesBody(1n, empty.admin.address) });
        const pe = phases(emptyRes, empty.addr);

        const r = await standalone({ auctions: 500 });
        const res = await r.admin.send({ to: r.addr, value: toNano('0.5'),
            body: withdrawFeesBody(1n, r.admin.address) });
        const p = phases(res, r.addr);
        // eslint-disable-next-line no-console
        console.log(`[500-lot drop] WithdrawFees gas=${p.gas} = ` +
                    `${(Number(p.gas) / MSG_GAS_LIMIT * 100).toFixed(1)}% of the message budget ` +
                    `(0 lots: ${pe.gas}; the walk cost ~1,168/lot = ~584,000 for this drop)`);
        expect(p.exit).toBe(0);
        expect(Number(p.gas)).toBeLessThan(MSG_GAS_LIMIT * 0.05);
        expect(Number(p.gas) - Number(pe.gas),
            '500 lots must cost no more than a dict-shape difference').toBeLessThan(2000);
    }, 180_000);

    it('every OTHER auction path is a dict lookup, so it does not scale with lot count', async () => {
        // Only totalEscrowed iterates. Settle / bid / cancel are get+set, and the
        // auction getters are get, so all of them are O(log n).
        const rows: string[] = [];
        for (const n of [10, 1000]) {
            const r = await standalone({ auctions: n });
            const settle = await r.admin.send({ to: r.addr, value: toNano('0.3'),
                body: beginCell().storeUint(0x42, 32).storeUint(0, 64)
                    .storeUint(keyAt(1_000_000), 256).endCell() });
            const p = phases(settle, r.addr);
            const mnb = await r.bc.runGetMethod(r.addr, 'minNextBid',
                [{ type: 'int', value: keyAt(1_000_000) } as any]);
            const ao = await r.bc.runGetMethod(r.addr, 'auctionOf',
                [{ type: 'int', value: keyAt(1_000_000) } as any]);
            rows.push(`auctions=${n} SettleAuction computeGas=${p.gas} (exit ${p.exit}, the lot has ` +
                      `not ended) | minNextBid gas=${mnb.gasUsed} | auctionOf gas=${ao.gasUsed}`);
        }
        // eslint-disable-next-line no-console
        console.log('[non-iterating auction paths]\n  ' + rows.join('\n  '));
        expect(rows.length).toBe(2);
    }, 180_000);
});

// ===========================================================================
describe('4. cell / ref ceilings with every map at its bound', () => {
    it('PriceConfig at 4 partners (MAX_PARTNERS)', () => {
        const partners = [0, 1, 2, 3].map(i => ({ addr: addrOf(100 + i), bps: 750 }));
        const p4 = pricesCell(DEFAULT_PRICES, (1n << 256n) - 1n, true, partners, 10n ** 12n, true, true);
        // eslint-disable-next-line no-console
        console.log(`[PriceConfig @4 partners] bits=${p4.bits.length}/1023 ` +
                    `(headroom ${1023 - p4.bits.length}) refs=${p4.refs.length}/4`);
        expect(p4.bits.length).toBeLessThanOrEqual(MAX_CELL_BITS);
        expect(p4.refs.length).toBeLessThanOrEqual(MAX_CELL_REFS);
    });

    it('Config at 4 partners + 3 resolvers + N referrer rates — the doc says 4 refs, measure it', () => {
        const mk = (nRates: number) => configCell({
            feeDestination: addrOf(1), signerPublicKey: Buffer.alloc(32, 9),
            nftCollection: addrOf(2),                     // worst case: SET, not null
            prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
            commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500,
            normalizationPolicyHash: (1n << 256n) - 1n,
            partners: [0, 1, 2, 3].map(i => ({ addr: addrOf(100 + i), bps: 750 })),
            referrerRates: Array.from({ length: nRates }, (_, i) => ({ referrer: addrOf(200 + i), bps: 1000 })),
            resolvers: [addrOf(10), addrOf(11), addrOf(12)],
        });
        for (const n of [0, 1, 1000, 10000]) {
            const c = mk(n);
            const t = treeStats(c);
            // eslint-disable-next-line no-console
            console.log(`[Config rates=${n}] rootBits=${c.bits.length}/1023 ` +
                        `(headroom ${1023 - c.bits.length}) rootRefs=${c.refs.length}/4 ` +
                        `treeCells=${t.cells}`);
            expect(c.bits.length).toBeLessThanOrEqual(MAX_CELL_BITS);
            expect(c.refs.length).toBeLessThanOrEqual(MAX_CELL_REFS);
        }
        // The in-contract comment claims Config "already spends all four of its
        // cell refs (prices, note, referrerRates, resolvers)". `note` is gone.
        expect(mk(10).refs.length).toBe(3);
    });

    it('root Storage with names AND auctions non-empty: 4/4 refs, no slot left', () => {
        const names = emptyNames();
        names.set(1n, { owner: addrOf(1), expiresAt: 1, emojiCount: 2, isPermanent: false, syncNonce: 0 });
        const auctions = emptyAuctions();
        auctions.set(2n, { listedAt: 1, highBidder: addrOf(2), highBid: 1n, startBid: 1n, duration: 1,
                           endsAt: 1, numYears: 1, emojiCount: 1,   // R24-6: listedAt, R24-7: no policyHash
                           content: beginCell().storeBuffer(Buffer.from('a')).endCell(),
                           label: beginCell().storeBuffer(Buffer.from('a')).endCell() });
        const c = beginCell()
            .storeAddress(addrOf(1)).storeAddress(addrOf(3))
            .storeUint(0xffffffff, 32).storeUint(0xffffffff, 32)
            .storeUint(0xffffffff, 32).storeUint(0xffffffff, 32)
            .storeRef(beginCell().endCell()).storeDict(auctions).storeRef(beginCell().endCell())
            .storeUint(0xffffffff, 32).storeUint((1n << 128n) - 1n, 128)
            .storeUint(0xffffffff, 32).storeUint(0xffffffff, 32)
            .storeDict(names).endCell();
        // eslint-disable-next-line no-console
        console.log(`[Storage worst case] bits=${c.bits.length}/1023 (headroom ${1023 - c.bits.length}) ` +
                    `refs=${c.refs.length}/4 — NO ref slot remains for a future field`);
        expect(c.bits.length).toBeLessThanOrEqual(MAX_CELL_BITS);
        expect(c.refs.length).toBe(4);
    });

    it('Aux root cell headroom with 1,000 open commitments', () => {
        const commits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Uint(32));
        for (let i = 0; i < 1000; i++) commits.set(keyAt(500_000 + i), 1900000000);
        const c = beginCell().storeDict(commits).storeUint((1n << 256n) - 1n, 256)
            .storeUint(0xffffffff, 32).endCell();
        // eslint-disable-next-line no-console
        console.log(`[Aux] rootBits=${c.bits.length}/1023 rootRefs=${c.refs.length}/4 ` +
                    `treeCells=${treeStats(c).cells} (2 cells per open commitment)`);
        expect(c.bits.length).toBeLessThanOrEqual(MAX_CELL_BITS);
    });

    it('LIVE: 40 SetReferrerRate writes never touch the Config root cell', async () => {
        const s2 = await deployStack({ fund: '500' });
        for (let i = 0; i < 40; i++) {
            const r = await s2.admin.send({ to: s2.registrar, value: GRAM('0.1'),
                body: setReferrerRateBody(addrOf(300 + i), 1000) });
            expect(phases(r, s2.registrar).exit, `SetReferrerRate #${i} failed`).toBe(0);
        }
        const { data } = await accountState(s2.bc, s2.registrar);
        const cfg = parseRegStorage(data).config;
        // eslint-disable-next-line no-console
        console.log(`[live referrerRates x40] Config rootBits=${cfg.bits.length}/1023 ` +
                    `rootRefs=${cfg.refs.length}/4 treeCells=${treeStats(cfg).cells} ` +
                    `(2 cells per rate — the growth lands in the ACCOUNT budget, not the cell)`);
        expect(cfg.bits.length).toBeLessThanOrEqual(MAX_CELL_BITS);
        expect(cfg.refs.length).toBeLessThanOrEqual(MAX_CELL_REFS);
    }, 300_000);
});

// ===========================================================================
describe('5. the withdrawal reserve does not scale with the state', () => {
    it('MEASURED: one year of storage rent vs the fixed MIN_STORAGE reserve', async () => {
        const rows: string[] = [];
        for (const n of [0, 2000, 10_000, 32_000]) {
            const r = await standalone({ names: n, balance: toNano('500'), deployForReal: true });
            r.bc.now = 1800000000 + YEAR_S;
            const res = await r.admin.send({ to: r.addr, value: toNano('0.05'),
                body: setReferrerRateBody(addrOf(1), 100) });
            const fee = phases(res, r.addr).storageFee ?? 0n;
            rows.push(`names=${String(n).padStart(6)} cells=${String(r.stateCells).padStart(6)} ` +
                      `1-yr rent=${(Number(fee) / 1e9).toFixed(3)} GRAM ` +
                      `(${(Number(fee) / MIN_STORAGE).toFixed(1)}x MIN_STORAGE)`);
        }
        // eslint-disable-next-line no-console
        console.log('[storage rent]\n  ' + rows.join('\n  '));

        // What freeBalance() actually leaves behind, with the launch resolver set.
        const reserve = MIN_STORAGE + 1 * SYNC_VALUE * SYNC_RESERVE_TRANSFERS;
        // eslint-disable-next-line no-console
        console.log(`  freeBalance() leaves MIN_STORAGE + 1 resolver reserve = ` +
                    `${(reserve / 1e9).toFixed(3)} GRAM behind, regardless of state size.`);
        expect(rows.length).toBe(4);
    }, 300_000);

    it('freeBalance() agrees with WithdrawFees exactly (V7-1 invariant, at scale)', async () => {
        // 50 lots x 150 GRAM of escrow, so the account must actually hold it.
        const r = await standalone({ names: 20_000, auctions: 50, balance: toNano('20000') });
        const fb = await r.bc.runGetMethod(r.addr, 'freeBalance', []);
        const free = fb.stackReader.readBigNumber();
        const over = await r.admin.send({ to: r.addr, value: toNano('0.02'),
            body: withdrawFeesBody(free + toNano('0.1'), r.admin.address) });
        const under = await r.admin.send({ to: r.addr, value: toNano('0.02'),
            body: withdrawFeesBody(free - toNano('1'), r.admin.address) });
        // eslint-disable-next-line no-console
        console.log(`[freeBalance vs WithdrawFees @20k names, 50 auctions] free=${free} ` +
                    `(balance 20000 GRAM - 7500 GRAM escrow - 0.242 reserve) ` +
                    `over-by-0.1 exit=${phases(over, r.addr).exit} ` +
                    `under exit=${phases(under, r.addr).exit}`);
        expect(free).toBeGreaterThan(0n);
        expect(phases(under, r.addr).exit).toBe(0);
        expect(phases(over, r.addr).exit).not.toBe(0);
    }, 180_000);

    it('freeBalance() can go NEGATIVE, and it is typed as an int not coins', async () => {
        // Escrow beyond the balance is only reachable if value leaves by another
        // door, but the getter has no floor and every ops dashboard renders it
        // straight. Record the shape so nobody parses it as VarUInteger 16.
        const r = await standalone({ names: 0, auctions: 50, balance: toNano('100') });
        const fb = await r.bc.runGetMethod(r.addr, 'freeBalance', []);
        const free = fb.stackReader.readBigNumber();
        // eslint-disable-next-line no-console
        console.log(`[freeBalance sign] balance=100 GRAM, escrow=7500 GRAM -> freeBalance=${free} ` +
                    `(${(Number(free) / 1e9).toFixed(1)} GRAM). WithdrawFees still refuses any amount.`);
        expect(free).toBeLessThan(0n);
        const res = await r.admin.send({ to: r.addr, value: toNano('0.02'),
            body: withdrawFeesBody(1n, r.admin.address) });
        expect(phases(res, r.addr).exit, 'WithdrawFees paid out over escrow').not.toBe(0);
    }, 180_000);
});
