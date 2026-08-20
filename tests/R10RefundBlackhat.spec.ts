import { announceMinterBody } from '../wrappers/EmojiNft';
// R10RefundBlackhat.spec.ts — adversarial audit of the R10-1 refund conversion.
//
// R10-1 turned ~15 `assert(...) throw ERR` guards into
// `refundAndStop(sender, queryId, ERR); return;` across Reveal (availability +
// payment), ALL of RenewName, ALL of MakePermanent and SettleAuction.
// refundAndStop sends the WHOLE inbound value back with
// SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_IGNORE_ERRORS and is
// documented "only safe BEFORE any state write".
//
// This file attacks that: refund+committed-write (free name), double payout,
// drain-by-rejection, settle races, and the CARRY_ALL blast radius. Assertions
// are on BALANCES, on the FULL out-message list of the registrar transaction and
// on actionPhase.skippedActions — never on exit codes alone (a refunded op is
// exit 0 by construction).
import { describe, it, expect } from 'vitest';
import { Address, Cell, beginCell, toNano, Dictionary } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import {
    deployStack, GRAM, YEAR, GRACE, exitOf, exitOrRefusal, rejectionReason, totalReceived,
    registerOps, Stack, attest, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, renewV2Body,
    makePermanentBody, settleAuctionBody, startAuctionBody, placeBidBody, adminMintBody,
    withdrawFeesBody, setNftCollectionBody, addResolverBody, setPartnerBody,
    setReferrerRateBody, signAttestationV2, DEFAULT_PRICES, RENEWAL_PRICES,
    DEFAULT_PERMANENT_PRICE, cancelAuctionBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';

// ---- constants mirrored from the contract ----
const MINT_VALUE = 80_000_000n;
const SYNC_VALUE = 12_000_000n;
const EXPIRY_VALUE = 50_000_000n;
const AUCTION_SETTLE_VALUE = 50_000_000n;
const BASE_OPS = 20_000_000n;
const PARTNER_FEE_UNIT = 2_000_000n;
const MAX_PARTNERS = 4n;
// R23: 150_000_000, not 50_000_000. R17-10 raised the registrar's rent reserve
// 0.05 -> 0.15 and this mirror never followed — six rounds stale, and invisible
// because R10-9's census did not list MIN_STORAGE. It does now.
const MIN_STORAGE = 150_000_000n;
const OP_REJECTED_REFUND = 0x7e3a11c5;

const opsRegister = (resolvers: number, hasCol: boolean) =>
    BigInt(resolvers) * SYNC_VALUE + BASE_OPS + MAX_PARTNERS * PARTNER_FEE_UNIT + (hasCol ? MINT_VALUE : 0n);
const opsRenew = (resolvers: number, hasCol: boolean) =>
    BASE_OPS + MAX_PARTNERS * PARTNER_FEE_UNIT + BigInt(resolvers) * SYNC_VALUE + (hasCol ? EXPIRY_VALUE : 0n);

const g = (v: bigint) => (Number(v) / 1e9).toFixed(9);

// R23 — THE PESSIMISTIC (pre-2026-04-29) BASECHAIN ROW, ASKED FOR BY NAME.
//
// This file's refund arithmetic has to hold when forwarding is EXPENSIVE, so it
// wants the 6x row: a refund that clears its own forward fee at lump 400,000
// clears it at the live 66,667 by construction. The three literals that used to
// sit here said "mainnet" and stopped being mainnet on 2026-04-29 — see
// tests/_chainfees.ts.
import { legacyFees, MAINNET_LEGACY_6X } from './_chainfees';

// ---------------------------------------------------------------- measurement
interface OutMsg { dest: string; value: bigint; op: number | null; }
interface RegTx {
    exit: number; gasUsed: number; gasFees: bigint; inValue: bigint; aborted: boolean;
    actionSuccess: boolean; skipped: number; totalActions: number; fwdFees: bigint;
    out: OutMsg[]; totalFees: bigint;
}
/** Every transaction the registrar itself ran, fully decomposed. */
function regTxs(res: any, registrar: Address): RegTx[] {
    const out: RegTx[] = [];
    for (const t of res.transactions) {
        if (t.inMessage?.info?.dest?.toString() !== registrar.toString()) continue;
        const c: any = (t.description as any)?.computePhase;
        const a: any = (t.description as any)?.actionPhase;
        const msgs: OutMsg[] = [];
        for (const m of t.outMessages.values()) {
            const body: Cell = (m as any).body;
            const sl = body.beginParse();
            msgs.push({
                dest: (m.info as any).dest?.toString() ?? '?',
                value: (m.info as any).value?.coins ?? 0n,
                op: sl.remainingBits >= 32 ? sl.loadUint(32) : null,
            });
        }
        out.push({
            exit: c?.type === 'vm' ? c.exitCode : -999,
            gasUsed: c?.type === 'vm' ? Number(c.gasUsed ?? 0) : 0,
            gasFees: c?.type === 'vm' ? BigInt(c.gasFees ?? 0n) : 0n,
            inValue: (t.inMessage.info as any).value?.coins ?? 0n,
            aborted: (t.description as any)?.aborted ?? false,
            actionSuccess: a?.success ?? false,
            skipped: Number(a?.skippedActions ?? 0),
            totalActions: Number(a?.totalActions ?? 0),
            fwdFees: BigInt(a?.totalFwdFees ?? 0n),
            out: msgs,
            totalFees: BigInt(t.totalFees?.coins ?? 0n),
        });
    }
    return out;
}
const lastRegTx = (res: any, r: Address) => { const t = regTxs(res, r); return t[t.length - 1]; };

const bal = async (bc: Blockchain, a: Address) => (await bc.getContract(a)).balance;
const num = async (bc: Blockchain, a: Address, m: string, args: (number | bigint)[] = []) =>
    (await bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: BigInt(v) }) as any))).stackReader.readBigNumber();

interface Snap {
    balance: bigint; totalRevenue: bigint; totalNames: bigint;
    totalRegistrations: bigint; totalRenewals: bigint; escrow: bigint; free: bigint;
}
async function snap(bc: Blockchain, r: Address): Promise<Snap> {
    const tr = (await bc.runGetMethod(r, 'traction', [])).stackReader;
    const totalRevenue = tr.readBigNumber(), totalNames = tr.readBigNumber();
    const totalRegistrations = tr.readBigNumber(), totalRenewals = tr.readBigNumber();
    return {
        balance: await bal(bc, r), totalRevenue, totalNames, totalRegistrations, totalRenewals,
        escrow: await num(bc, r, 'totalEscrowedBids'),
        free: await num(bc, r, 'freeBalance'),
    };
}
/** Every accounting field except balance/free must be byte-identical. */
function expectNoStateWrite(before: Snap, after: Snap, where: string) {
    expect(after.totalRevenue, `${where}: totalRevenue moved`).toBe(before.totalRevenue);
    expect(after.totalNames, `${where}: totalNames moved (FREE NAME COUNTER)`).toBe(before.totalNames);
    expect(after.totalRegistrations, `${where}: totalRegistrations moved`).toBe(before.totalRegistrations);
    expect(after.totalRenewals, `${where}: totalRenewals moved`).toBe(before.totalRenewals);
    expect(after.escrow, `${where}: escrow moved`).toBe(before.escrow);
}

// ---------------------------------------------------------------- rig
type Rig = Stack & { admin: SandboxContract<TreasuryContract> };
async function rig(opts: { mainnet?: boolean; partners?: { addr: Address; bps: number }[]; fund?: string } = {}) {
    const s = await deployStack({ partners: opts.partners, fund: opts.fund });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    if (opts.mainnet) legacyFees(s.bc);
    return s;
}

async function commitFor(s: Rig, who: Address, name: string, salt: bigint, value = GRAM('0.1')) {
    const nameHash = regNameHash(name);
    await s.bc.sendMessage(internal({
        from: who, to: s.registrar, value,
        body: commitBody(commitmentHash(nameHash, salt, who)),
    }));
    return nameHash;
}
function revealFor(s: Rig, who: Address, name: string, salt: bigint, count: number, years = 1,
                   owner?: Address, referrer?: Address) {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    return revealBody({
        nameHash, salt, emojiCount: count, numYears: years,
        newOwner: owner ?? who, referrer, name, content,
        signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, who),
    });
}
/** Full happy-path registration by a treasury wallet. */
async function register(s: Rig, buyer: SandboxContract<TreasuryContract>, name: string, count: number,
                        value?: bigint, years = 1) {
    const salt = BigInt(Math.floor(Math.random() * 1e15));
    const h = await commitFor(s, buyer.address, name, salt);
    s.bc.now! += 120;
    const price = count === 2 ? DEFAULT_PRICES.p2 : count === 3 ? DEFAULT_PRICES.p3
                : count === 4 ? DEFAULT_PRICES.p4 : count === 5 ? DEFAULT_PRICES.p5 : DEFAULT_PRICES.p67;
    const res = await s.bc.sendMessage(internal({
        from: buyer.address, to: s.registrar, value: value ?? (price + opsRegister(1, true) + GRAM('1')),
        body: revealFor(s, buyer.address, name, salt, count, years),
    }));
    return { h, res, salt };
}
/** Mint a SINGLE (only door for MakePermanent targets). */
async function adminMintSingle(s: Rig, name: string, owner: Address, years = 1) {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    const res = await s.admin.send({
        to: s.registrar, value: opsRegister(1, true) + GRAM('1'),
        body: adminMintBody({
            nameHash, emojiCount: 1, numYears: years, owner, name, content,
            signature: signAttestationV2(nameHash, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint),
        }),
    });
    expect(exitOf(res, s.registrar), 'adminMint single failed').toBe(0);
    return nameHash;
}

const S1 = '\u{1F680}';                  // 🚀   single
const S2 = '\u{1F419}';                  // 🐙   single
const N2 = '\u{1F680}\u{1F319}';         // 🚀🌙
const N2b = '\u{1F419}\u{1F991}';        // 🐙🦑
const N2c = '\u{1F421}\u{1F42C}';        // 🐡🐬
const N3 = '\u{1F36D}\u{1F36C}\u{1F36B}';// 🍭🍬🍫

// =============================================================================
// A · REFUND + STATE WRITE.  A refund that also commits a write is a free name.
// =============================================================================
describe('A · refund never coexists with a committed state write', () => {
    it('A1 Reveal/INSUFFICIENT_PAYMENT: st.totalNames += 1 fires BEFORE the guard — prove it never persists', async () => {
        const s = await rig({ mainnet: true });
        const buyer = await s.bc.treasury('a1buyer');
        const salt = 424242n;
        const h = await commitFor(s, buyer.address, N2, salt);
        s.bc.now! += 120;

        const before = await snap(s.bc, s.registrar);
        expect(before.totalNames).toBe(0n);
        // R13-1: the register budget carries a per-byte compute term now, so the
        // "one nanoton short" boundary moved with the name. Quote it from the
        // contract — a mirrored constant would still be refused, but for the wrong
        // reason, and this test is specifically about the LAST possible
        // underpayment.
        const full = DEFAULT_PRICES.p2 + await registerOps(s.bc, s.registrar, N2);
        // 1 nanoton short of the required cost+ops: the LAST possible underpayment,
        // so every gas-heavy step (sig check, canonical walk) has already run and
        // `st.totalNames += 1` has definitely executed in memory.
        const pay = full - 1n;
        const res = await s.bc.sendMessage(internal({
            from: buyer.address, to: s.registrar, value: pay,
            body: revealFor(s, buyer.address, N2, salt, 2),
        }));
        const tx = lastRegTx(res, s.registrar);
        const after = await snap(s.bc, s.registrar);
        const back = totalReceived(res, buyer.address);

        console.log(`\n[A1] Reveal underpay by 1 nanoton @mainnet`);
        console.log(`     paid ${g(pay)}  refunded ${g(back)}  exit=${tx.exit} skipped=${tx.skipped} outMsgs=${tx.out.length}`);
        console.log(`     gasUsed=${tx.gasUsed} gasFees=${g(tx.gasFees)} contract bal ${g(before.balance)} -> ${g(after.balance)} (delta ${g(after.balance - before.balance)})`);
        console.log(`     totalNames ${before.totalNames} -> ${after.totalNames}`);

        expect(rejectionReason(res, buyer.address), 'must be a payment refusal').toBe(406);
        expect(tx.exit).toBe(0);
        expect(tx.skipped, 'refund action skipped => contract silently keeps the money').toBe(0);
        // THE claim under audit
        expect(await num(s.bc, s.registrar, 'totalNames')).toBe(0n);
        expect(await num(s.bc, s.registrar, 'isRegistered', [h])).toBe(0n);
        expectNoStateWrite(before, after, 'A1');
        // the commitment must survive so the buyer can retry (and must not be burned)
        expect(await num(s.bc, s.registrar, 'commitmentAt', [commitmentHash(h, salt, buyer.address)]) > 0n).toBe(true);
        // exactly ONE outbound: the refund. No mint, no sync, no partner, no referrer.
        expect(tx.out.length, 'DOUBLE PAYOUT: more than one message left the contract').toBe(1);
        expect(tx.out[0].op).toBe(OP_REJECTED_REFUND);
        expect(tx.out[0].dest).toBe(buyer.address.toString());
        // refund is bounded by the inbound value, never more
        expect(back <= pay, 'refund exceeded inbound value').toBe(true);
    }, 120000);

    it('A2 Reveal/NAME_TAKEN + AUCTION_EXISTS: loser of the launch-day race gets money back, winner keeps the name', async () => {
        const s = await rig({ mainnet: true });
        const alice = await s.bc.treasury('a2alice');
        const bob = await s.bc.treasury('a2bob');
        const { h } = await register(s, alice, N2, 2);
        expect((await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
            .stackReader.readAddress().toString()).toBe(alice.address.toString());

        // bob commits the SAME name and reveals second, overpaying wildly
        const salt = 7n;
        await commitFor(s, bob.address, N2, salt);
        s.bc.now! += 120;
        const before = await snap(s.bc, s.registrar);
        const pay = GRAM('500');
        const res = await s.bc.sendMessage(internal({
            from: bob.address, to: s.registrar, value: pay, body: revealFor(s, bob.address, N2, salt, 2),
        }));
        const tx = lastRegTx(res, s.registrar);
        const after = await snap(s.bc, s.registrar);
        const back = totalReceived(res, bob.address);
        console.log(`\n[A2] NAME_TAKEN race: bob paid ${g(pay)} refunded ${g(back)} (kept ${g(pay - back)}) `
                  + `outMsgs=${tx.out.length} skipped=${tx.skipped} bal delta ${g(after.balance - before.balance)}`);
        expect(rejectionReason(res, bob.address)).toBe(405);
        expect(tx.out.length).toBe(1);
        expect(tx.skipped).toBe(0);
        expectNoStateWrite(before, after, 'A2/NAME_TAKEN');
        // alice still owns it, nonce untouched
        expect((await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: h } as any]))
            .stackReader.readAddress().toString()).toBe(alice.address.toString());
        expect(back > pay - GRAM('0.2'), 'refund lost more than gas').toBe(true);

        // --- AUCTION_EXISTS on a DIFFERENT name ---
        const hA = regNameHash(N2b);
        const contentA = uriSuffixCell(N2b);
        await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: startAuctionBody({ nameHash: hA, emojiCount: 2, numYears: 1, startBid: GRAM('150'),
                duration: 86400, name: N2b, content: contentA,
                signature: signAttestationV2(hA, 2, contentA, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        const salt2 = 9n;
        await commitFor(s, bob.address, N2b, salt2);
        s.bc.now! += 120;
        const b2 = await snap(s.bc, s.registrar);
        const res2 = await s.bc.sendMessage(internal({
            from: bob.address, to: s.registrar, value: GRAM('300'), body: revealFor(s, bob.address, N2b, salt2, 2),
        }));
        const tx2 = lastRegTx(res2, s.registrar);
        const a2 = await snap(s.bc, s.registrar);
        console.log(`[A2] AUCTION_EXISTS: refunded ${g(totalReceived(res2, bob.address))} outMsgs=${tx2.out.length} `
                  + `totalNames ${b2.totalNames} -> ${a2.totalNames}`);
        expect(rejectionReason(res2, bob.address)).toBe(428);
        expect(tx2.out.length).toBe(1);
        expectNoStateWrite(b2, a2, 'A2/AUCTION_EXISTS');
        expect(await num(s.bc, s.registrar, 'isRegistered', [hA])).toBe(0n);
    }, 120000);

    it('A3 MakePermanent: all six guards refund, none writes isPermanent / expiry / revenue', async () => {
        const s = await rig({ mainnet: true });
        const owner = await s.bc.treasury('a3owner');
        const attacker = await s.bc.treasury('a3atk');
        const hSingle = await adminMintSingle(s, S1, owner.address);
        const { h: h2 } = await register(s, owner, N2, 2);      // a 2-emoji name

        const cases: { label: string; from: SandboxContract<TreasuryContract>; hash: bigint; value: bigint; code: number }[] = [
            { label: 'NAME_NOT_FOUND',        from: attacker, hash: regNameHash(N3),  value: GRAM('1000.2'), code: 407 },
            { label: 'NOT_NAME_OWNER',        from: attacker, hash: hSingle,          value: GRAM('1000.2'), code: 409 },
            { label: 'PERMANENT_SINGLES_ONLY',from: owner,    hash: h2,               value: GRAM('1000.2'), code: 443 },
            { label: 'INSUFFICIENT_PAYMENT',  from: owner,    hash: hSingle,          value: DEFAULT_PERMANENT_PRICE, code: 406 },
        ];
        for (const c of cases) {
            const before = await snap(s.bc, s.registrar);
            const res = await s.bc.sendMessage(internal({
                from: c.from.address, to: s.registrar, value: c.value, body: makePermanentBody(c.hash),
            }));
            const tx = lastRegTx(res, s.registrar);
            const after = await snap(s.bc, s.registrar);
            const back = totalReceived(res, c.from.address);
            console.log(`\n[A3] ${c.label}: paid ${g(c.value)} refunded ${g(back)} kept ${g(c.value - back)} `
                      + `outMsgs=${tx.out.length} skipped=${tx.skipped} exit=${tx.exit} balDelta ${g(after.balance - before.balance)}`);
            expect(rejectionReason(res, c.from.address), c.label).toBe(c.code);
            expect(tx.out.length, `${c.label}: DOUBLE PAYOUT`).toBe(1);
            expect(tx.skipped, `${c.label}: refund skipped`).toBe(0);
            expectNoStateWrite(before, after, `A3/${c.label}`);
            expect(await num(s.bc, s.registrar, 'isPermanent', [hSingle]), `${c.label}: FREE PERMANENCE`).toBe(0n);
            expect(back <= c.value).toBe(true);
            expect(back > c.value - GRAM('0.2'), `${c.label}: refund short`).toBe(true);
        }

        // ALREADY_PERMANENT + NAME_EXPIRED need real state changes
        const full = DEFAULT_PERMANENT_PRICE + opsRenew(1, true);
        const okRes = await s.bc.sendMessage(internal({
            from: owner.address, to: s.registrar, value: full + GRAM('1'), body: makePermanentBody(hSingle) }));
        expect(exitOf(okRes, s.registrar)).toBe(0);
        expect(await num(s.bc, s.registrar, 'isPermanent', [hSingle])).toBe(-1n);
        const b = await snap(s.bc, s.registrar);
        const res2 = await s.bc.sendMessage(internal({
            from: owner.address, to: s.registrar, value: GRAM('1000.2'), body: makePermanentBody(hSingle) }));
        const a = await snap(s.bc, s.registrar);
        console.log(`[A3] ALREADY_PERMANENT: refunded ${g(totalReceived(res2, owner.address))} `
                  + `revenue ${b.totalRevenue} -> ${a.totalRevenue}`);
        expect(rejectionReason(res2, owner.address)).toBe(442);
        expect(lastRegTx(res2, s.registrar).out.length).toBe(1);
        expectNoStateWrite(b, a, 'A3/ALREADY_PERMANENT');

        // NAME_EXPIRED: mint a second single, let it lapse past grace
        const hOld = await adminMintSingle(s, S2, owner.address);
        s.bc.now! += YEAR + GRACE + 10;
        const b3 = await snap(s.bc, s.registrar);
        const res3 = await s.bc.sendMessage(internal({
            from: owner.address, to: s.registrar, value: GRAM('1000.2'), body: makePermanentBody(hOld) }));
        const a3 = await snap(s.bc, s.registrar);
        console.log(`[A3] NAME_EXPIRED: refunded ${g(totalReceived(res3, owner.address))} outMsgs=${lastRegTx(res3, s.registrar).out.length}`);
        expect(rejectionReason(res3, owner.address)).toBe(408);
        expect(lastRegTx(res3, s.registrar).out.length).toBe(1);
        expectNoStateWrite(b3, a3, 'A3/NAME_EXPIRED');
        expect(await num(s.bc, s.registrar, 'isPermanent', [hOld])).toBe(0n);
    }, 180000);

    it('A4 RenewName: every guard refunds, expiry never moves, totalRenewals never bumps', async () => {
        const s = await rig({ mainnet: true });
        const owner = await s.bc.treasury('a4owner');
        const { h } = await register(s, owner, N2, 2);
        const exp0 = await num(s.bc, s.registrar, 'expiryOf', [h]);

        const cases: { label: string; hash: bigint; years: number; value: bigint; code: number }[] = [
            { label: 'BAD_YEARS(0)',   hash: h,               years: 0,  value: GRAM('50'), code: 404 },
            { label: 'BAD_YEARS(99)',  hash: h,               years: 99, value: GRAM('900'), code: 404 },
            { label: 'NAME_NOT_FOUND', hash: regNameHash(N3), years: 1,  value: GRAM('50'), code: 407 },
            { label: 'INSUFFICIENT',   hash: h,               years: 1,  value: RENEWAL_PRICES[2], code: 406 },
        ];
        for (const c of cases) {
            const before = await snap(s.bc, s.registrar);
            const res = await s.bc.sendMessage(internal({
                from: owner.address, to: s.registrar, value: c.value,
                body: renewV2Body({ nameHash: c.hash, numYears: c.years }) }));
            const tx = lastRegTx(res, s.registrar);
            const after = await snap(s.bc, s.registrar);
            const back = totalReceived(res, owner.address);
            console.log(`\n[A4] ${c.label}: paid ${g(c.value)} refunded ${g(back)} outMsgs=${tx.out.length} `
                      + `skipped=${tx.skipped} balDelta ${g(after.balance - before.balance)}`);
            expect(rejectionReason(res, owner.address), c.label).toBe(c.code);
            expect(tx.out.length, `${c.label}: DOUBLE PAYOUT`).toBe(1);
            expect(tx.skipped).toBe(0);
            expectNoStateWrite(before, after, `A4/${c.label}`);
            expect(await num(s.bc, s.registrar, 'expiryOf', [h]), `${c.label}: FREE RENEWAL`).toBe(exp0);
        }

        // TERM_TOO_LONG: fully funded, but past the horizon cap
        const before = await snap(s.bc, s.registrar);
        for (let i = 0; i < 8; i++) {
            const r = await s.bc.sendMessage(internal({
                from: owner.address, to: s.registrar, value: RENEWAL_PRICES[2] * 2n + opsRenew(1, true) + GRAM('1'),
                body: renewV2Body({ nameHash: h, numYears: 2 }) }));
            const rr = rejectionReason(r, owner.address);
            if (rr !== null) {
                const tx = lastRegTx(r, s.registrar);
                const after = await snap(s.bc, s.registrar);
                console.log(`[A4] TERM_TOO_LONG after ${i} renewals: code=${rr} refunded ${g(totalReceived(r, owner.address))} `
                          + `outMsgs=${tx.out.length} renewals ${before.totalRenewals}->${after.totalRenewals}`);
                expect(rr).toBe(448);
                expect(tx.out.length, 'TERM_TOO_LONG: DOUBLE PAYOUT').toBe(1);
                expect(after.totalRenewals, 'renewal counter bumped on a refused renewal')
                    .toBe(before.totalRenewals + BigInt(i));
                return;
            }
        }
        throw new Error('never hit TERM_TOO_LONG');
    }, 180000);

    it('A5 ALREADY_PERMANENT renew: a permanent name cannot be "renewed" into a refund + write', async () => {
        const s = await rig({ mainnet: true });
        const owner = await s.bc.treasury('a5owner');
        const h = await adminMintSingle(s, S1, owner.address, 0);   // years 0 => permanent
        expect(await num(s.bc, s.registrar, 'isPermanent', [h])).toBe(-1n);
        const before = await snap(s.bc, s.registrar);
        const res = await s.bc.sendMessage(internal({
            from: owner.address, to: s.registrar, value: GRAM('200'),
            body: renewV2Body({ nameHash: h, numYears: 5 }) }));
        const tx = lastRegTx(res, s.registrar);
        const after = await snap(s.bc, s.registrar);
        console.log(`\n[A5] renew(permanent): refunded ${g(totalReceived(res, owner.address))} outMsgs=${tx.out.length} `
                  + `expiry ${await num(s.bc, s.registrar, 'expiryOf', [h])}`);
        expect(rejectionReason(res, owner.address)).toBe(442);
        expect(tx.out.length).toBe(1);
        expectNoStateWrite(before, after, 'A5');
        expect(await num(s.bc, s.registrar, 'expiryOf', [h])).toBe(0xffffffffn);
    }, 120000);
});

// =============================================================================
// B · DOUBLE PAYOUT.  Can one message produce a refund AND a normal payout?
// =============================================================================
describe('B · a refunded message never also pays a referrer, partner or fee destination', () => {
    it('B1 max partner (30%) + KOL referrer (33%) on a REFUSED reveal: nobody but the sender is paid', async () => {
        const partner = Address.parse('EQD__________________________________________0vo');
        const s = await rig({ mainnet: true, partners: [{ addr: partner, bps: 3000 }] });
        const buyer = await s.bc.treasury('b1buyer');
        const kol = await s.bc.treasury('b1kol');
        await s.admin.send({ to: s.registrar, value: GRAM('0.1'), body: setReferrerRateBody(kol.address, 3300) });

        // register once so the SAME name is then NAME_TAKEN with a referrer attached
        const first = await s.bc.treasury('b1first');
        const { h } = await register(s, first, N2, 2);
        const salt = 31337n;
        await commitFor(s, buyer.address, N2, salt);
        s.bc.now! += 120;
        const before = await snap(s.bc, s.registrar);
        const pay = GRAM('400');
        const res = await s.bc.sendMessage(internal({
            from: buyer.address, to: s.registrar, value: pay,
            body: revealFor(s, buyer.address, N2, salt, 2, 1, buyer.address, kol.address),
        }));
        const tx = lastRegTx(res, s.registrar);
        const after = await snap(s.bc, s.registrar);
        console.log(`\n[B1] refused reveal w/ 30% partner + 33% referrer:`);
        console.log(`     out messages: ${JSON.stringify(tx.out.map(o => ({ v: g(o.value), op: o.op?.toString(16) })))}`);
        console.log(`     to kol ${g(totalReceived(res, kol.address))}  to partner ${g(totalReceived(res, partner))}  to buyer ${g(totalReceived(res, buyer.address))}`);
        expect(rejectionReason(res, buyer.address)).toBe(405);
        expect(tx.out.length, 'more than one payout from a refused op').toBe(1);
        expect(totalReceived(res, kol.address), 'referrer paid on a REFUSED op').toBe(0n);
        expect(totalReceived(res, partner), 'partner paid on a REFUSED op').toBe(0n);
        expect(totalReceived(res, buyer.address) <= pay).toBe(true);
        expectNoStateWrite(before, after, 'B1');
    }, 120000);

    it('B2 refused MakePermanent with a partner set: no partner cut, no excess refund, one message', async () => {
        const p = Address.parse('EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c');
        const s = await rig({ mainnet: true, partners: [{ addr: p, bps: 3000 }] });
        const owner = await s.bc.treasury('b2owner');
        const atk = await s.bc.treasury('b2atk');
        const h = await adminMintSingle(s, S1, owner.address);
        const pay = GRAM('1500');   // wildly overpaid, but wrong sender
        const before = await snap(s.bc, s.registrar);
        const res = await s.bc.sendMessage(internal({ from: atk.address, to: s.registrar, value: pay, body: makePermanentBody(h) }));
        const tx = lastRegTx(res, s.registrar);
        const after = await snap(s.bc, s.registrar);
        console.log(`\n[B2] refused MakePermanent 1500 GRAM: outMsgs=${tx.out.length} to partner ${g(totalReceived(res, p))} `
                  + `to attacker ${g(totalReceived(res, atk.address))} balDelta ${g(after.balance - before.balance)}`);
        expect(rejectionReason(res, atk.address)).toBe(409);
        expect(tx.out.length).toBe(1);
        expect(totalReceived(res, p)).toBe(0n);
        expectNoStateWrite(before, after, 'B2');
    }, 120000);
});

// =============================================================================
// C · DRAIN BY REJECTION.  Each refund costs the contract gas; does it bleed?
// =============================================================================
describe('C · griefing: loop cheap rejected ops and measure the contract\'s net bleed', () => {
    it('C1 per-rejection net cost to the contract, at MAINNET gas, for every refunding op', async () => {
        const s = await rig({ mainnet: true, fund: '50' });
        const atk = await s.bc.treasury('c1atk', { balance: toNano('2000000') });
        const owner = await s.bc.treasury('c1owner');
        const { h } = await register(s, owner, N2, 2);
        const hSingle = await adminMintSingle(s, S1, owner.address);
        // a live lot so SettleAuction has something to refuse on
        const hA = regNameHash(N2b);
        const cA = uriSuffixCell(N2b);
        await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: startAuctionBody({ nameHash: hA, emojiCount: 2, numYears: 1, startBid: GRAM('150'),
                duration: 2592000, name: N2b, content: cA,
                signature: signAttestationV2(hA, 2, cA, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        await atk.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(hA) });

        const probes: { label: string; value: bigint; body: Cell }[] = [
            { label: 'settle(live lot)',     value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(hA) },
            { label: 'settle(no lot)',       value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(regNameHash(N3)) },
            { label: 'settle(underfunded)',  value: AUCTION_SETTLE_VALUE - 1n, body: settleAuctionBody(hA) },
            { label: 'renew(not found)',     value: GRAM('0.05'), body: renewV2Body({ nameHash: regNameHash(N3), numYears: 1 }) },
            { label: 'renew(underfunded)',   value: GRAM('0.05'), body: renewV2Body({ nameHash: h, numYears: 1 }) },
            { label: 'renew(bad years)',     value: GRAM('0.05'), body: renewV2Body({ nameHash: h, numYears: 0 }) },
            { label: 'makePermanent(other)', value: GRAM('0.05'), body: makePermanentBody(hSingle) },
            { label: 'makePermanent(404)',   value: GRAM('0.05'), body: makePermanentBody(regNameHash(N3)) },
        ];
        const results: { label: string; cost: bigint; refund: bigint; gas: number; skipped: number }[] = [];
        for (const p of probes) {
            const b = await bal(s.bc, s.registrar);
            const res = await s.bc.sendMessage(internal({ from: atk.address, to: s.registrar, value: p.value, body: p.body }));
            const a = await bal(s.bc, s.registrar);
            const tx = lastRegTx(res, s.registrar);
            const back = totalReceived(res, atk.address);
            results.push({ label: p.label, cost: b - a, refund: back, gas: tx.gasUsed, skipped: tx.skipped });
            // contract must never be a net LOSER by more than dust on a rejection
            expect(tx.out.length, `${p.label}: extra message`).toBe(1);
        }
        console.log(`\n[C1] PER-REJECTION NET COST TO THE CONTRACT (mainnet gas, 400 nanoton/unit)`);
        for (const r of results) {
            console.log(`     ${r.label.padEnd(24)} contractDelta ${g(-r.cost).padStart(13)}  attackerBack ${g(r.refund)}  gas=${r.gas} skipped=${r.skipped}`);
        }
        const worst = results.reduce((m, r) => r.cost > m ? r.cost : m, 0n);
        console.log(`     WORST per-rejection contract bleed: ${g(worst)} GRAM`);
        // The contract must not fund the refund: CARRY_ALL means the sender's own
        // value pays the gas and the forward fee.
        expect(worst < GRAM('0.001'), `contract bleeds ${g(worst)} per rejection`).toBe(true);
        if (worst > 0n) {
            const float = GRAM('1000');
            console.log(`     rejections to drain a ${g(float)} float: ${(Number(float) / Number(worst)).toExponential(3)}`);
        } else {
            console.log(`     contract NET GAINS on every rejection -> drain-by-rejection is impossible`);
        }
    }, 300000);

    it('C2 sustained settle-spam (300 rejections) cannot push freeBalance below what WithdrawFees allowed', async () => {
        const s = await rig({ mainnet: true, fund: '50' });
        const atk = await s.bc.treasury('c2atk', { balance: toNano('5000000') });
        const hA = regNameHash(N2b);
        const cA = uriSuffixCell(N2b);
        await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: startAuctionBody({ nameHash: hA, emojiCount: 2, numYears: 1, startBid: GRAM('150'),
                duration: 2592000, name: N2b, content: cA,
                signature: signAttestationV2(hA, 2, cA, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        await atk.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(hA) });

        const b0 = await snap(s.bc, s.registrar);
        const N = 300;
        let skipped = 0;
        for (let i = 0; i < N; i++) {
            const res = await s.bc.sendMessage(internal({
                from: atk.address, to: s.registrar, value: AUCTION_SETTLE_VALUE,
                body: settleAuctionBody(hA, BigInt(i)) }));
            skipped += lastRegTx(res, s.registrar).skipped;
        }
        const b1 = await snap(s.bc, s.registrar);
        const perOp = (b0.balance - b1.balance) / BigInt(N);
        console.log(`\n[C2] ${N} rejected settles @mainnet: balance ${g(b0.balance)} -> ${g(b1.balance)} `
                  + `(total ${g(b0.balance - b1.balance)}, per-op ${g(perOp)})`);
        console.log(`     freeBalance ${g(b0.free)} -> ${g(b1.free)}   escrow ${g(b0.escrow)} -> ${g(b1.escrow)}  skippedActions=${skipped}`);
        expect(skipped, 'a skipped refund action means confiscated funds').toBe(0);
        expect(b1.escrow, 'escrow moved under settle-spam').toBe(b0.escrow);
        expect(b1.balance >= b0.escrow, 'SOLVENCY BROKEN: balance below escrow').toBe(true);
        expect(b1.free >= 0n, 'freeBalance driven negative — WithdrawFees bricked').toBe(true);
        // extrapolate honestly
        if (perOp > 0n) {
            console.log(`     ops to drain 1000 GRAM of free float: ${(1e12 / Number(perOp)).toExponential(3)}`);
        } else {
            console.log(`     contract balance NON-DECREASING under spam -> no drain vector`);
        }
    }, 600000);

    it('C3 the refund cannot be starved: rejection while the contract sits at its MIN_STORAGE floor', async () => {
        const s = await rig({ mainnet: true, fund: '50' });
        const atk = await s.bc.treasury('c3atk');
        const owner = await s.bc.treasury('c3owner');
        const { h } = await register(s, owner, N2, 2);
        // admin sweeps every free GRAM
        const free = await num(s.bc, s.registrar, 'freeBalance');
        if (free > 0n) {
            const w = await s.admin.send({ to: s.registrar, value: GRAM('0.05'), body: withdrawFeesBody(free, s.admin.address) });
            expect(exitOf(w, s.registrar)).toBe(0);
        }
        const b = await snap(s.bc, s.registrar);
        console.log(`\n[C3] drained contract: balance ${g(b.balance)} free ${g(b.free)} (MIN_STORAGE ${g(MIN_STORAGE)})`);
        const pay = GRAM('1000.2');
        const res = await s.bc.sendMessage(internal({ from: atk.address, to: s.registrar, value: pay, body: makePermanentBody(h) }));
        const tx = lastRegTx(res, s.registrar);
        const back = totalReceived(res, atk.address);
        const a = await snap(s.bc, s.registrar);
        console.log(`     refused MakePermanent for ${g(pay)} at the floor: refunded ${g(back)} skipped=${tx.skipped} `
                  + `bal ${g(b.balance)} -> ${g(a.balance)}`);
        expect(tx.skipped, 'refund SKIPPED at low balance => 1000 GRAM confiscated').toBe(0);
        expect(back > pay - GRAM('0.05'), `only ${g(back)} of ${g(pay)} came back`).toBe(true);
        expect(a.balance - b.balance < GRAM('0.01'), 'contract retained part of a refused payment').toBe(true);
    }, 180000);
});

// =============================================================================
// D · SETTLE ABUSE.  Permissionless + refunding.
// =============================================================================
describe('D · settle races and settle spam', () => {
    it('D1 two settlers race: winner settles, loser is refunded FROM ITS OWN VALUE, escrow untouched', async () => {
        const s = await rig({ mainnet: true });
        const bidderA = await s.bc.treasury('d1a');
        const bidderB = await s.bc.treasury('d1b');
        const settler1 = await s.bc.treasury('d1s1');
        const settler2 = await s.bc.treasury('d1s2');
        // TWO lots: A settles, B stays live so we can watch its escrow
        for (const [name, dur] of [[N2, 86400], [N2b, 2592000]] as [string, number][]) {
            const hh = regNameHash(name); const cc = uriSuffixCell(name);
            await s.admin.send({ to: s.registrar, value: GRAM('1'),
                body: startAuctionBody({ nameHash: hh, emojiCount: 2, numYears: 1, startBid: GRAM('150'),
                    duration: dur, name, content: cc,
                    signature: signAttestationV2(hh, 2, cc, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        }
        const hA = regNameHash(N2), hB = regNameHash(N2b);
        await bidderA.send({ to: s.registrar, value: GRAM('200'), body: placeBidBody(hA) });
        await bidderB.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(hB) });
        expect(await num(s.bc, s.registrar, 'totalEscrowedBids')).toBe(GRAM('350'));

        s.bc.now! += 86400 + 3600 + 10;
        const before = await snap(s.bc, s.registrar);
        // settler 1 wins
        const r1 = await s.bc.sendMessage(internal({ from: settler1.address, to: s.registrar,
            value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(hA) }));
        expect(exitOf(r1, s.registrar)).toBe(0);
        expect(rejectionReason(r1, settler1.address), 'winner was refunded?!').toBe(null);
        const mid = await snap(s.bc, s.registrar);
        // settler 2 loses — same lot, one block later
        const r2 = await s.bc.sendMessage(internal({ from: settler2.address, to: s.registrar,
            value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(hA) }));
        const tx2 = lastRegTx(r2, s.registrar);
        const after = await snap(s.bc, s.registrar);
        const loserBack = totalReceived(r2, settler2.address);
        console.log(`\n[D1] settle race: escrow ${g(before.escrow)} -> ${g(mid.escrow)} -> ${g(after.escrow)}`);
        console.log(`     loser paid ${g(AUCTION_SETTLE_VALUE)} refunded ${g(loserBack)} outMsgs=${tx2.out.length} skipped=${tx2.skipped}`);
        console.log(`     contract balance ${g(mid.balance)} -> ${g(after.balance)} (delta ${g(after.balance - mid.balance)})`);
        expect(rejectionReason(r2, settler2.address), 'loser sees NO_AUCTION once the lot is consumed').toBe(429);
        // the loser's refund must be <= its own inbound, never touching the 150 escrow
        expect(loserBack <= AUCTION_SETTLE_VALUE, 'loser refund exceeded its own payment => escrow leak').toBe(true);
        expect(after.escrow, 'lot B escrow moved on a REFUSED settle of lot A').toBe(GRAM('150'));
        expect(after.balance >= after.escrow, 'SOLVENCY BROKEN').toBe(true);
        expect(tx2.out.length).toBe(1);
        // settled exactly once: winner owns the name and the lot is gone
        expect((await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: hA } as any]))
            .stackReader.readAddress().toString()).toBe(bidderA.address.toString());
        expect(after.totalRegistrations, 'registration counted twice').toBe(mid.totalRegistrations);
        // and lot B's bidder can still be made whole
        const out = await s.bc.sendMessage(internal({ from: settler1.address, to: s.registrar,
            value: GRAM('300'), body: placeBidBody(hB) }));
        expect(totalReceived(out, bidderB.address), 'outbid bidder short-changed after settle spam').toBe(GRAM('150'));
    }, 180000);

    it('D2 settle-spam against a LIVE lot cannot release, damage or reprice the escrow', async () => {
        const s = await rig({ mainnet: true });
        const bidder = await s.bc.treasury('d2bid');
        const griefer = await s.bc.treasury('d2grief', { balance: toNano('1000000') });
        const hA = regNameHash(N2); const cA = uriSuffixCell(N2);
        await s.admin.send({ to: s.registrar, value: GRAM('1'),
            body: startAuctionBody({ nameHash: hA, emojiCount: 2, numYears: 1, startBid: GRAM('150'),
                duration: 2592000, name: N2, content: cA,
                signature: signAttestationV2(hA, 2, cA, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        await bidder.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(hA) });
        const b = await snap(s.bc, s.registrar);
        for (let i = 0; i < 60; i++) {
            const r = await s.bc.sendMessage(internal({ from: griefer.address, to: s.registrar,
                value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(hA, BigInt(i)) }));
            expect(rejectionReason(r, griefer.address), `spam ${i}`).toBe(431);
            expect(lastRegTx(r, s.registrar).skipped).toBe(0);
        }
        const a = await snap(s.bc, s.registrar);
        console.log(`\n[D2] 60 spam settles on a LIVE lot: escrow ${g(b.escrow)} -> ${g(a.escrow)}  `
                  + `balance ${g(b.balance)} -> ${g(a.balance)} (${g(a.balance - b.balance)})`);
        expect(a.escrow).toBe(b.escrow);
        expect(a.balance >= a.escrow).toBe(true);
        // the real settle still works afterwards
        s.bc.now! += 2592000 + 3600 + 10;
        const done = await s.bc.sendMessage(internal({ from: griefer.address, to: s.registrar,
            value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(hA) }));
        expect(rejectionReason(done, griefer.address), 'lot became unsettleable after spam').toBe(null);
        expect(exitOf(done, s.registrar)).toBe(0);
        expect(await num(s.bc, s.registrar, 'totalEscrowedBids')).toBe(0n);
    }, 300000);
});

// =============================================================================
// E · CARRY_ALL BLAST RADIUS + edge destinations.
// =============================================================================
describe('E · CARRY_ALL_REMAINING_MESSAGE_VALUE is scoped to the current message', () => {
    it('E1 a 0.05 GRAM rejection while 450 GRAM of escrow sits in the contract refunds 0.05, not 450', async () => {
        const s = await rig({ mainnet: true });
        const griefer = await s.bc.treasury('e1g');
        for (const n of [N2, N2b, N2c]) {
            const hh = regNameHash(n), cc = uriSuffixCell(n);
            await s.admin.send({ to: s.registrar, value: GRAM('1'),
                body: startAuctionBody({ nameHash: hh, emojiCount: 2, numYears: 1, startBid: GRAM('150'),
                    duration: 2592000, name: n, content: cc,
                    signature: signAttestationV2(hh, 2, cc, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
            const b = await s.bc.treasury('e1b' + n);
            await b.send({ to: s.registrar, value: GRAM('150'), body: placeBidBody(hh) });
        }
        const before = await snap(s.bc, s.registrar);
        expect(before.escrow).toBe(GRAM('450'));
        const pay = AUCTION_SETTLE_VALUE;
        const res = await s.bc.sendMessage(internal({ from: griefer.address, to: s.registrar,
            value: pay, body: settleAuctionBody(regNameHash(N3)) }));   // no such lot
        const tx = lastRegTx(res, s.registrar);
        const back = totalReceived(res, griefer.address);
        const after = await snap(s.bc, s.registrar);
        console.log(`\n[E1] paid ${g(pay)} with ${g(before.escrow)} escrow present -> refunded ${g(back)} `
                  + `(contract ${g(before.balance)} -> ${g(after.balance)})`);
        expect(back <= pay, 'CARRY_ALL captured value beyond the current message').toBe(true);
        expect(after.escrow).toBe(before.escrow);
        expect(before.balance - after.balance <= pay).toBe(true);
    }, 180000);

    it('E2 interleave: a refused op immediately before AND after a paying op leaves the paying op exact', async () => {
        const s = await rig({ mainnet: true });
        const buyer = await s.bc.treasury('e2buyer');
        const griefer = await s.bc.treasury('e2g');
        const owner = await s.bc.treasury('e2owner');
        const { h: hTaken } = await register(s, owner, N2b, 2);

        // grief BEFORE
        await s.bc.sendMessage(internal({ from: griefer.address, to: s.registrar,
            value: GRAM('900'), body: renewV2Body({ nameHash: regNameHash(N3), numYears: 1 }) }));
        // the paying op: a clean registration overpaying by exactly 5 GRAM
        const salt = 5150n;
        await commitFor(s, buyer.address, N2, salt);
        s.bc.now! += 120;
        // R13-1: `full` must include the per-byte compute term or the "overpaying
        // by exactly 5 GRAM" premise is false — with the old mirrored constant the
        // excess measured 5 GRAM minus 0.0128 (8 bytes x 0.0016) minus the forward
        // fee, and the assertion below would have blamed the griefs for it.
        const full = DEFAULT_PRICES.p2 + await registerOps(s.bc, s.registrar, N2);
        const pay = full + GRAM('5');
        const before = await snap(s.bc, s.registrar);
        const res = await s.bc.sendMessage(internal({ from: buyer.address, to: s.registrar, value: pay,
            body: revealFor(s, buyer.address, N2, salt, 2) }));
        const after = await snap(s.bc, s.registrar);
        const backToBuyer = totalReceived(res, buyer.address);
        const tx = lastRegTx(res, s.registrar);
        console.log(`\n[E2] clean registration between two griefs: paid ${g(pay)} excess-refund ${g(backToBuyer)} `
                  + `(expected exactly ${g(GRAM('5'))}), revenue +${g(after.totalRevenue - before.totalRevenue)}`);
        console.log(`     out: ${JSON.stringify(tx.out.map(o => ({ v: g(o.value), op: o.op?.toString(16) })))}`);
        expect(exitOf(res, s.registrar)).toBe(0);
        // refundExcess sends with IGNORE_ERRORS but WITHOUT PAY_FEES_SEPARATELY, so the
        // buyer eats exactly one lump forward fee — 0.0004 GRAM on the pessimistic row
        // this suite installs, 0.000066667 on the live one (R23). That is pre-existing
        // behaviour, not R10-1; what matters here is that the griefs on either side
        // changed it by ZERO. The expected value is taken from the SCHEDULE OBJECT, so
        // switching this suite to the live row moves the assertion with it instead of
        // failing by a factor of six.
        expect(GRAM('5') - backToBuyer, 'excess refund off by more than one forward fee')
            .toBe(MAINNET_LEGACY_6X.fwd.lump);
        expect(after.totalRevenue - before.totalRevenue).toBe(DEFAULT_PRICES.p2);
        expect(tx.skipped).toBe(0);
        // grief AFTER — must not claw back the fee just banked
        const mid = await snap(s.bc, s.registrar);
        const r2 = await s.bc.sendMessage(internal({ from: griefer.address, to: s.registrar,
            value: GRAM('0.05'), body: makePermanentBody(hTaken) }));
        const end = await snap(s.bc, s.registrar);
        const griefBack = totalReceived(r2, griefer.address);
        console.log(`     grief after: refunded ${g(griefBack)} of 0.05, contract ${g(mid.balance)} -> ${g(end.balance)}`);
        expect(griefBack <= GRAM('0.05')).toBe(true);
        expect(end.totalRevenue).toBe(mid.totalRevenue);
    }, 180000);

    it('E3 refund destinations: uninit basechain account, and a MASTERCHAIN sender (fwd fee must not be subsidised)', async () => {
        const s = await rig({ mainnet: true });
        const owner = await s.bc.treasury('e3owner');
        const { h } = await register(s, owner, N2, 2);

        // (a) uninitialised basechain address — never deployed, no code
        const ghost = new Address(0, Buffer.alloc(32, 0xAB));
        const b1 = await bal(s.bc, s.registrar);
        const r1 = await s.bc.sendMessage(internal({ from: ghost, to: s.registrar,
            value: GRAM('1000.2'), body: makePermanentBody(h) }));
        const t1 = lastRegTx(r1, s.registrar);
        const back1 = totalReceived(r1, ghost);
        const a1 = await bal(s.bc, s.registrar);
        console.log(`\n[E3a] refund to UNINIT ${ghost.toString()}: sent ${g(back1)} skipped=${t1.skipped} `
                  + `contract ${g(b1)} -> ${g(a1)} (delta ${g(a1 - b1)})`);
        expect(t1.skipped, 'refund to an uninit account was SKIPPED => 1000 GRAM confiscated').toBe(0);
        expect(back1 > GRAM('1000')).toBe(true);
        expect(a1 - b1 < GRAM('0.01'), 'contract kept part of a refused 1000 GRAM payment').toBe(true);

        // (b) masterchain sender — F-11 says an mc destination costs ~25x to forward
        const mc = new Address(-1, Buffer.alloc(32, 0xCD));
        const b2 = await bal(s.bc, s.registrar);
        const r2 = await s.bc.sendMessage(internal({ from: mc, to: s.registrar,
            value: GRAM('1000.2'), body: makePermanentBody(h) }));
        const t2 = lastRegTx(r2, s.registrar);
        const back2 = totalReceived(r2, mc);
        const a2 = await bal(s.bc, s.registrar);
        console.log(`[E3b] refund to MASTERCHAIN ${mc.toString()}: sent ${g(back2)} skipped=${t2.skipped} `
                  + `fwdFees ${g(t2.fwdFees)} contract ${g(b2)} -> ${g(a2)} (delta ${g(a2 - b2)})`);
        expect(t2.skipped).toBe(0);
        // the mc forward fee must come out of the CARRIED value, not the contract
        expect(a2 - b2 >= -GRAM('0.001'), `contract subsidised the masterchain forward fee: ${g(a2 - b2)}`).toBe(true);

        // (c) 1000 masterchain rejections in a row: bounded bleed?
        const b3 = await bal(s.bc, s.registrar);
        for (let i = 0; i < 100; i++) {
            await s.bc.sendMessage(internal({ from: mc, to: s.registrar, value: GRAM('0.05'),
                body: makePermanentBody(h, BigInt(i)) }));
        }
        const a3 = await bal(s.bc, s.registrar);
        console.log(`[E3c] 100 masterchain-sender rejections: contract ${g(b3)} -> ${g(a3)} `
                  + `(per-op ${g((b3 - a3) / 100n)})`);
        expect(a3 >= b3 - GRAM('0.1'), 'masterchain rejection spam bleeds the contract').toBe(true);
    }, 300000);
});

// =============================================================================
// F · THE R10-2 ORDERING RULE, APPLIED TO REVEAL.
//
// R10-2 moved AdminMint's funding check ABOVE assertCanonicalName because the
// name walk (~3,215 gas/byte) burns the gas the incoming value bought, so an
// under-funded call died at exit -14 and never reached the guard meant to
// refuse it. Reveal still runs the walk (and the ed25519 check) BEFORE its
// R10-1 refund guard. This measures whether the R10-1 refund is reachable.
// =============================================================================
describe('F · is the R10-1 payment refund actually REACHABLE on an underfunded Reveal?', () => {
    it('F1 binary-search the value below which an underfunded Reveal dies at -14 instead of refunding', async () => {
        const s = await rig({ mainnet: true });
        const rows: string[] = [];
        let lastRefund = -1n, firstOOG = -1n;
        const probe = async (value: bigint, tag: string) => {
            const buyer = new Address(0, Buffer.alloc(32, 0x40 + Number(value % 200n)));
            const salt = value;
            await s.bc.sendMessage(internal({ from: buyer, to: s.registrar, value: GRAM('0.1'),
                body: commitBody(commitmentHash(regNameHash(N2), salt, buyer)) }));
            s.bc.now! += 120;
            const b = await bal(s.bc, s.registrar);
            const res = await s.bc.sendMessage(internal({ from: buyer, to: s.registrar, value,
                body: revealFor(s, buyer, N2, salt, 2) }));
            const tx = lastRegTx(res, s.registrar);
            const back = totalReceived(res, buyer);
            const a = await bal(s.bc, s.registrar);
            rows.push(`     ${tag.padEnd(12)} paid ${g(value)} exit=${String(tx.exit).padStart(4)} gas=${String(tx.gasUsed).padStart(6)} `
                    + `refunded ${g(back)} kept-by-contract ${g(a - b)}`);
            return { tx, back, kept: a - b };
        };
        // full price is ~20.14 GRAM; walk down by orders of magnitude
        for (const v of [GRAM('20'), GRAM('5'), GRAM('1'), GRAM('0.5'), GRAM('0.2'), GRAM('0.1'),
                         GRAM('0.05'), GRAM('0.02'), GRAM('0.01')]) {
            const r = await probe(v, 'probe');
            if (r.tx.exit === 0 && r.back > 0n) lastRefund = v;
            else if (firstOOG < 0n) firstOOG = v;
        }
        console.log(`\n[F1] Reveal underfunding sweep @mainnet gas (400 nanoton/unit):`);
        for (const r of rows) console.log(r);
        console.log(`     lowest value that still REFUNDED: ${lastRefund >= 0n ? g(lastRefund) : 'none'}`);
        console.log(`     highest value that did NOT refund: ${firstOOG >= 0n ? g(firstOOG) : 'none'}`);
        // Document the outcome rather than assume it: a refusal that is NOT a refund
        // means the R10-1 guarantee has a hole for that value band.
        expect(lastRefund > 0n, 'no underfunded reveal ever reached the refund').toBe(true);
    }, 300000);
});

// =============================================================================
// G · THE GUARDS R10-1 DID *NOT* CONVERT, ON THE SAME HANDLER.
//
// R10-1's own premise (inherited from R8-12): on TON a `throw` refunds ONLY if
// the sender set the bounce flag, and real wallets (OpenMask, verified live)
// strip it — so a throw on a paid op is a CONFISCATION. R10-1 converted the
// commit-timing, availability and payment guards in Reveal. It left four of
// Reveal's first-line guards, and the ed25519 check, throwing.
//
// This section asks whether any of the survivors is reachable by a HONEST user
// on a NON-BOUNCEABLE wallet, and measures what the contract keeps when it is.
// Every send here is `bounce: false` — exactly what OpenMask does.
//
// R13-2 ANSWERED THAT QUESTION FOR THE ed25519 CHECK. G3 and G4 below found the
// two admin-caused paths that reach it with nobody at fault — a permissionless
// `ApplySigner` and a `SetNormalizationPolicy` landing between signing and
// reveal — and measured the registrar keeping ~25 of 25 GRAM each time.
// ERR_BAD_SIGNATURE is now `refundAndStop`, so both are INVERTED here into
// regression pins that measure the money arriving back. G1/G2/G5 are unchanged:
// ERR_BAD_YEARS and ERR_SINGLE_LOCKED still throw, and both are reachable only
// by sending a request the front end would never build.
// =============================================================================
// R14B1-4 / R14B1-5 emptied this section of surviving confiscations on `Reveal`.
// G1 and G2 were the two "reachable only by a request the front end would never
// build" cases; the four leading parameter guards and the whole name/URI floor
// now refund, so every row below measures money ARRIVING BACK at a
// bounce-stripped wallet. The title is kept for continuity with R10/R13.
describe('G · what the surviving throws still confiscate from a non-bounceable wallet (R13-2 removed two)', () => {
    async function nbReveal(s: Rig, who: Address, name: string, salt: bigint, count: number,
                            years: number, value: bigint, sig?: Buffer, policyHash = 0n) {
        const nameHash = regNameHash(name);
        const content = uriSuffixCell(name);
        const body = revealBody({
            nameHash, salt, emojiCount: count, numYears: years, newOwner: who, name, content,
            signature: sig ?? signAttestationV2(nameHash, count, content, s.signer.secretKey,
                                                sigUntil(), s.registrar, who, policyHash),
        });
        const b = await bal(s.bc, s.registrar);
        const res = await s.bc.sendMessage(internal({ from: who, to: s.registrar, value, body, bounce: false }));
        const a = await bal(s.bc, s.registrar);
        return { res, tx: lastRegTx(res, s.registrar), back: totalReceived(res, who), kept: a - b };
    }

    it('G1 numYears out of range: Reveal THROWS and keeps 25 GRAM; the identical input to RenewName REFUNDS', async () => {
        const s = await rig({ mainnet: true });
        const buyer = new Address(0, Buffer.alloc(32, 0x11));
        const owner = await s.bc.treasury('g1owner');
        const { h: hOwned } = await register(s, owner, N2b, 2);

        const rows: string[] = [];
        for (const years of [0, 6, 10]) {
            const salt = BigInt(1000 + years);
            await s.bc.sendMessage(internal({ from: buyer, to: s.registrar, value: GRAM('0.1'),
                body: commitBody(commitmentHash(regNameHash(N2), salt, buyer)), bounce: false }));
            s.bc.now! += 120;
            const r = await nbReveal(s, buyer, N2, salt, 2, years, GRAM('25'));
            rows.push(`     Reveal numYears=${String(years).padStart(2)} (MAX_YEARS=5): code=${exitOrRefusal(r.res, s.registrar)} `
                    + `refunded ${g(r.back)} contract kept ${g(r.kept)}`);
            // R14B1-4 INVERTS THIS. This block used to MEASURE the confiscation —
            // "exit 404, refunded 0, CONTRACT KEPT 24.99" — on the reasoning that
            // ERR_BAD_YEARS is "reachable only by sending a request the front end
            // would never build". That is true of numYears=10 and not of a stale
            // or mis-built front end sending 0, and the four leading guards in
            // Reveal are the FIRST thing any malformed request hits, with the
            // whole payment aboard. They refund now, exactly as RenewName's
            // identical guard below always did — which is what made the old
            // asymmetry indefensible.
            expect(exitOrRefusal(r.res, s.registrar), `numYears=${years} should be ERR_BAD_YEARS`).toBe(404);
            expect(r.back > GRAM('24.9'), 'the payment must come back').toBe(true);
            expect(r.kept < GRAM('0.1'), 'the registrar must keep only its gas').toBe(true);
        }
        // the SAME field, the SAME error code, on RenewName -> refunded
        const rn = await s.bc.sendMessage(internal({ from: buyer, to: s.registrar, value: GRAM('25'),
            body: renewV2Body({ nameHash: hOwned, numYears: 10 }), bounce: false }));
        const rnBack = totalReceived(rn, buyer);
        rows.push(`     RenewName numYears=10: code=${rejectionReason(rn, buyer)} refunded ${g(rnBack)}`);
        console.log(`\n[G1] SAME INPUT, TWO HANDLERS, TWO OUTCOMES (all sends bounce:false):`);
        for (const r of rows) console.log(r);
        expect(rejectionReason(rn, buyer)).toBe(404);
        expect(rnBack > GRAM('24.9'), 'RenewName should refund').toBe(true);
    }, 180000);

    it('G2 SINGLE_LOCKED: a reveal for a 1-emoji name throws and keeps the whole payment', async () => {
        const s = await rig({ mainnet: true });
        const buyer = new Address(0, Buffer.alloc(32, 0x22));
        const salt = 2001n;
        await s.bc.sendMessage(internal({ from: buyer, to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(regNameHash(S1), salt, buyer)), bounce: false }));
        s.bc.now! += 120;
        const r = await nbReveal(s, buyer, S1, salt, 1, 1, GRAM('60'));
        console.log(`\n[G2] Reveal of a SINGLE (auction-only): code=${exitOrRefusal(r.res, s.registrar)} `
                  + `refunded ${g(r.back)} contract kept ${g(r.kept)} outMsgs=${r.tx.out.length}`);
        // R14B1-4 INVERTS THIS TOO, and 427 is the worst of the four: it is a
        // POLICY refusal, not a malformed request. The name is real, the
        // signature is valid, and the contract simply does not sell singles on
        // the public path — so a front end that offers one by mistake sends the
        // tier price it computed and the buyer paid it for nothing. Measured
        // before: exit 427, refunded 0, CONTRACT KEPT 59.99 of 60.
        expect(exitOrRefusal(r.res, s.registrar)).toBe(427);   // ERR_SINGLE_LOCKED
        expect(r.back > GRAM('59.9'), 'the payment must come back').toBe(true);
        expect(r.kept < GRAM('0.1'), 'the registrar must keep only its gas').toBe(true);
    }, 120000);

    it('G3 R13-2-FIX: rotating the signer under an in-flight Reveal REFUNDS the buyer (it used to keep 24.99 of 25)', async () => {
        const s = await rig({ mainnet: true });
        const buyer = new Address(0, Buffer.alloc(32, 0x33));
        const salt = 3001n;
        const nameHash = regNameHash(N2);
        const content = uriSuffixCell(N2);
        await s.bc.sendMessage(internal({ from: buyer, to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, salt, buyer)), bounce: false }));

        // meanwhile admin performs a ROUTINE, TIMELOCKED, ANNOUNCED signer rotation
        const { keyPairFromSeed } = await import('@ton/crypto');
        const { signerRotationHash } = await import('../wrappers/EmojiRegistrarV4');
        const { sign } = await import('@ton/crypto');
        const newKey = keyPairFromSeed(Buffer.alloc(32, 99));
        const proof = sign(signerRotationHash(newKey.publicKey, s.registrar), newKey.secretKey);
        const up = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: (await import('../wrappers/EmojiRegistrarV4')).updateSignerBody(newKey.publicKey, proof) });
        expect(exitOf(up, s.registrar)).toBe(0);
        s.bc.now! += 172800 + 60;               // the 48h timelock elapses
        // R14B1-16 TIGHTENS THIS SCENARIO. The attestation used to be fetched at
        // the top, before the 48-hour wait — which MAX_SIG_WINDOW (3600s) now
        // makes impossible: it would simply have expired, and the reveal would
        // report 425 instead of the 402 this test is about. The finding survives
        // in its real, and much narrower, form: the buyer's front end fetches an
        // attestation under the key that is STILL LIVE, seconds before a
        // permissionless `ApplySigner` promotes its replacement.
        const goodSig = signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(s.bc), s.registrar,
                                          buyer);   // R24-1: bound to the payer
        const ap = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: (await import('../wrappers/EmojiRegistrarV4')).applySignerBody() });
        expect(exitOf(ap, s.registrar)).toBe(0);

        // the buyer's commit is still inside commitMaxAge? (24h default) — refresh it
        const salt2 = 3002n;
        await s.bc.sendMessage(internal({ from: buyer, to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, salt2, buyer)), bounce: false }));
        s.bc.now! += 120;
        const r = await nbReveal(s, buyer, N2, salt2, 2, 1, GRAM('25'), goodSig);
        console.log(`\n[G3] signer rotated under an in-flight reveal (bounce:false, OpenMask behaviour):`);
        console.log(`     exit=${r.tx.exit} code=${rejectionReason(r.res, buyer)} `
                  + `refunded ${g(r.back)} CONTRACT KEPT ${g(r.kept)} outMsgs=${r.tx.out.length}`);
        // THIS TEST ORIGINALLY REPRODUCED THE FINDING. Measured before R13-2, with
        // `bounce:false` on a 25 GRAM reveal: exit 402, refunded 0.000000000,
        // CONTRACT KEPT 24.99 — and nothing in the sequence is the buyer's fault.
        // `ApplySigner` is PERMISSIONLESS: the buyer's attestation was honestly
        // obtained under the key that was live when they asked for it, and a
        // stranger promoted the replacement between their commit and their reveal.
        // ERR_BAD_SIGNATURE is now refundAndStop, so the compute phase succeeds and
        // the reason travels in the RejectedRefund body. Kept, inverted, as the
        // regression pin: the code must still be exactly 402, and the money must
        // come back to a bounce-stripped sender.
        expect(r.tx.exit, 'the guard must no longer throw').toBe(0);
        expect(rejectionReason(r.res, buyer), 'still ERR_BAD_SIGNATURE, via the refund').toBe(402);
        expect(r.back > GRAM('24.9'), 'the payment must come back to a bounce-stripped wallet').toBe(true);
        expect(r.kept < GRAM('0.1'), 'the registrar must keep only its gas').toBe(true);
        // ...and the name is NOT issued: a refund never coexists with a state write
        expect((await snap(s.bc, s.registrar)).totalNames).toBe(0n);
        // the sibling guard one line above it, ERR_SIG_EXPIRED, refunds the same way:
        const salt3 = 3003n;
        await s.bc.sendMessage(internal({ from: buyer, to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, salt3, buyer)), bounce: false }));
        s.bc.now! += 120;
        const expiredSig = signAttestationV2(nameHash, 2, content, newKey.secretKey,
                                             s.bc.now! - 10, s.registrar, buyer);   // R24-1
        const body = revealBody({ nameHash, salt: salt3, emojiCount: 2, numYears: 1, newOwner: buyer,
            name: N2, content, sigValidUntil: s.bc.now! - 10, signature: expiredSig });
        const r2 = await s.bc.sendMessage(internal({ from: buyer, to: s.registrar, value: GRAM('25'), body, bounce: false }));
        console.log(`     control — ERR_SIG_EXPIRED one line earlier: code=${rejectionReason(r2, buyer)} `
                  + `refunded ${g(totalReceived(r2, buyer))}`);
        expect(rejectionReason(r2, buyer)).toBe(425);
        expect(totalReceived(r2, buyer) > GRAM('24.9')).toBe(true);
    }, 240000);

    it('G4 R13-2-FIX: changing the normalization policy REFUNDS every outstanding attestation (it used to keep 24.99 of 25)', async () => {
        const s = await rig({ mainnet: true });
        const buyer = new Address(0, Buffer.alloc(32, 0x44));
        const nameHash = regNameHash(N2);
        const content = uriSuffixCell(N2);
        const oldSig = signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar,
                                         buyer, 0n);   // R24-1: bound to the payer
        // admin publishes a new normalization policy (a documented, expected op)
        const pol = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: (await import('../wrappers/EmojiRegistrarV4')).setNormalizationPolicyBody(0xdeadbeefn) });
        expect(exitOf(pol, s.registrar)).toBe(0);
        const salt = 4001n;
        await s.bc.sendMessage(internal({ from: buyer, to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(nameHash, salt, buyer)), bounce: false }));
        s.bc.now! += 120;
        const r = await nbReveal(s, buyer, N2, salt, 2, 1, GRAM('25'), oldSig);
        console.log(`\n[G4] normalization policy changed under an outstanding attestation:`);
        console.log(`     exit=${r.tx.exit} code=${rejectionReason(r.res, buyer)} `
                  + `refunded ${g(r.back)} CONTRACT KEPT ${g(r.kept)}`);
        // THIS TEST ORIGINALLY REPRODUCED THE FINDING. Measured before R13-2:
        // exit 402, refunded 0.000000000, CONTRACT KEPT 24.99 of a 25 GRAM reveal.
        // `SetNormalizationPolicy` is a documented, expected admin op, and V7-29b
        // exists precisely so that publishing it REVOKES outstanding signatures —
        // which means the revocation was mass-confiscating from every buyer whose
        // wallet strips the bounce flag. Kept, inverted, as the regression pin.
        expect(r.tx.exit, 'the guard must no longer throw').toBe(0);
        expect(rejectionReason(r.res, buyer), 'still ERR_BAD_SIGNATURE, via the refund').toBe(402);
        expect(r.back > GRAM('24.9'), 'the revoked attestation must be refunded, not confiscated').toBe(true);
        expect(r.kept < GRAM('0.1'), 'the registrar must keep only its gas').toBe(true);
        expect((await snap(s.bc, s.registrar)).totalNames).toBe(0n);
    }, 180000);

    it('G5 bounce:true proves the exposure is purely wallet-dependent (same input, money comes back)', async () => {
        const s = await rig({ mainnet: true });
        const buyer = new Address(0, Buffer.alloc(32, 0x55));
        const salt = 5001n;
        await s.bc.sendMessage(internal({ from: buyer, to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(regNameHash(N2), salt, buyer)), bounce: false }));
        s.bc.now! += 120;
        const nameHash = regNameHash(N2); const content = uriSuffixCell(N2);
        const body = revealBody({ nameHash, salt, emojiCount: 2, numYears: 9, newOwner: buyer,
            name: N2, content, signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, buyer) });
        const b = await bal(s.bc, s.registrar);
        const res = await s.bc.sendMessage(internal({ from: buyer, to: s.registrar, value: GRAM('25'), body, bounce: true }));
        const a = await bal(s.bc, s.registrar);
        const back = totalReceived(res, buyer);
        console.log(`\n[G5] SAME bad-numYears reveal with bounce:TRUE -> bounced ${g(back)} contract kept ${g(a - b)}`);
        expect(back > GRAM('24.9'), 'bounce did not return the value').toBe(true);
        expect(a - b < GRAM('0.1')).toBe(true);
    }, 120000);
});

// =============================================================================
// H · WHERE THE CONFISCATED MONEY WENT — AND THAT IT NO LONGER GOES THERE.
//
// A throw on a non-bounceable inbound left the value in the contract WITHOUT
// running any of the revenue accounting, so the money was invisible to
// traction() and fully visible to freeBalance(): silently withdrawable by admin
// and permanently missing from the published numbers. Measured on ONE bad
// reveal: balance +25, freeBalance +24.99, totalRevenue unchanged, and admin
// could withdraw the lot.
//
// R14B1-4 removed the last Reveal guard that could produce it. INVERTED: the
// same transaction must now leave freeBalance essentially unmoved, because the
// money went home instead.
// =============================================================================
describe('H · accounting consequence of the surviving throws', () => {
    it('H1 a refused reveal no longer becomes withdrawable freeBalance behind traction()', async () => {
        const s = await rig({ mainnet: true });
        const buyer = new Address(0, Buffer.alloc(32, 0x66));
        const before = await snap(s.bc, s.registrar);
        const salt = 6001n;
        await s.bc.sendMessage(internal({ from: buyer, to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(regNameHash(N2), salt, buyer)), bounce: false }));
        s.bc.now! += 120;
        const nameHash = regNameHash(N2); const content = uriSuffixCell(N2);
        const body = revealBody({ nameHash, salt, emojiCount: 2, numYears: 7, newOwner: buyer,
            name: N2, content, signature: signAttestationV2(nameHash, 2, content, s.signer.secretKey, sigUntil(), s.registrar, buyer) });
        await s.bc.sendMessage(internal({ from: buyer, to: s.registrar, value: GRAM('25'), body, bounce: false }));
        const after = await snap(s.bc, s.registrar);
        console.log(`\n[H1] after ONE REFUSED reveal (25 GRAM, bounce:false):`);
        console.log(`     balance     ${g(before.balance)} -> ${g(after.balance)}   (+${g(after.balance - before.balance)})`);
        console.log(`     freeBalance ${g(before.free)} -> ${g(after.free)}   (+${g(after.free - before.free)})`);
        console.log(`     traction.totalRevenue ${before.totalRevenue} -> ${after.totalRevenue}  (UNCHANGED)`);
        expect(after.totalRevenue, 'revenue counter moved on a refused reveal').toBe(before.totalRevenue);
        // BEFORE R14B1-4: +24.9 GRAM of unaccounted, withdrawable float, from a
        // single mistyped numYears. Now the payment leaves again in the same
        // transaction, so the only delta is the gas the registrar actually burned.
        expect(after.free - before.free < GRAM('0.1'),
               'a refused reveal must not add withdrawable float').toBe(true);
        // whatever IS there is still withdrawable, and still consistent
        const w = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
            body: withdrawFeesBody(after.free, s.admin.address) });
        expect(exitOf(w, s.registrar), 'freeBalance must be withdrawable exactly').toBe(0);
        console.log(`     admin withdrew ${g(after.free)}; traction still ${after.totalRevenue}`);
    }, 180000);
});
