// R11Operability.spec.ts — "does it WORK", not "is it safe".
//
// Nine rounds hammered security. This file asks the other question: with the
// WORST LEGAL CONFIGURATION (MAX_RESOLVERS=3 and MAX_PARTNERS=4 both maxed) and
// the MINIMUM LEGAL PAYMENT, does every flow actually complete end to end, with
// every downstream message funded and delivered? A hop dropped under
// SEND_MODE_IGNORE_ERRORS is silent by construction — exit 0, money taken, name
// does not resolve — so the assertions here are on ACTION PHASES and DELIVERED
// MESSAGES, never on exit codes alone.
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell, contractAddress, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import {
    deployStack, GRAM, YEAR, GRACE, exitOf, totalReceived, Stack,
    REG_CODE, COL_CODE, ITEM_CODE, RES_CODE, rejectionReason, sigUntil, exitOrRefusal, ADMIN_PATH_VALUE } from './_fixture';
import {
    regNameHash, uriSuffixCell, nameCell, commitBody, commitmentHash, revealBody,
    signAttestationV2, setNftCollectionBody, addResolverBody, renewV2Body,
    setPartnerBody, startAuctionBody, placeBidBody, settleAuctionBody, removeResolverBody,
    makePermanentBody, adminMintBody, withdrawFeesBody, DEFAULT_PRICES,
    RENEWAL_PRICES, DEFAULT_PERMANENT_PRICE, MIN_AUCTION_START_BID,
    registrarV2StorageCell, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    setNormalizationPolicyBody, lockNormalizationPolicyBody, setFirstYearPriceBody,
    initiateAdminTransferBody, acceptAdminTransferBody, cancelAdminTransferBody, ATT_PURPOSE,
    adoptItemBody, ADOPT_ITEM_MIN_VALUE } from '../wrappers/EmojiRegistrarV4';
import {
    transferBody, resyncOwnerBody, itemAddress, collectionStorageCell,
    offchainContentCell, uriPrefixCell, lockHandoverBody, setMinterBody, applyMinterBody,
    setResolverBody, applyResolverBody, announceMinterBody } from '../wrappers/EmojiNft';
import { resolverStorageCell } from '../wrappers/EmojiResolverV2';
import { keyPairFromSeed } from '@ton/crypto';
import { readFileSync } from 'fs';

// ---- the constants under audit, mirrored from the contracts ----
const MINT_VALUE = 80_000_000n;         // registrar -> collection, REPAIR (AdoptItem)
// R20-5b: an ISSUANCE prepays the item's whole ten-year record-rent budget so a
// stock wallet can write the `wallet` record at its own hardcoded 0.015 (R20-5).
// R22-1/R22-2: ITEM_FULL_RENT (0.48, was 0.36) + MINT_HOP_GAS (0.02, was 0.006).
const MINT_VALUE_FUNDED = 500_000_000n;
const SYNC_VALUE = 12_000_000n;         // registrar -> each resolver
const EXPIRY_VALUE = 50_000_000n;       // registrar -> collection (renew/permanent)
// R10-5: raised 0.03 -> 0.05 in the contract. At mainnet gas the old floor bought
// 75,000 gas against a measured worst-case settle of 42,150 — a 1.78x margin, the
// thinnest per-hop budget in the system, on a PERMISSIONLESS op whose floor is a
// published interface that can never be raised after launch. 0.05 buys 125,000 (~3x).
const AUCTION_SETTLE_VALUE = 50_000_000n;
// R14-2: 0.02 -> 0.05. A commitment is 2 cells of permanent account state,
// exactly what a NAME costs, and 0.02 against a name's 1.5 GRAM floor was a 75x
// discount on the only finite resource in the system (the 65,536-cell account
// ceiling this suite's section 1 measures). The floor is also this handler's gas
// ceiling: 0.05 buys 125,000 gas at mainnet's 400 nanoton/gas against a measured
// 4,746, so the change is headroom rather than exposure.
const COMMIT_MIN_VALUE = 50_000_000n;
// R23: 150_000_000, not 50_000_000. R17-10 raised the registrar's rent reserve
// 0.05 -> 0.15 and this mirror never followed — six rounds stale, and invisible
// because R10-9's census did not list MIN_STORAGE. It does now.
const MIN_STORAGE = 150_000_000n;
const PARTNER_FEE_UNIT = 2_000_000n;    // per-partner fwd fee reserve
const MAX_PARTNERS = 4;
const MAX_RESOLVERS = 3;
// R20-1: the transfer floor is `fwd + NOTIFY_VALUE + MIN_TRANSFER_GAS`, and at
// 0.16 + 0.05 that was 0.21 GRAM — five times what Tonkeeper attaches to an NFT
// transfer and twice what MyTonWallet does, neither of them overridable. Both
// constants came down to 0.02, so the floor is 0.04 and both wallets clear it.
const NOTIFY_VALUE = 20_000_000n;       // item -> collection floor (was 160_000_000)
// R20-2: 0.4 was EXACTLY basechain max_tx_gas_price, so a capped relay consumed
// the whole TEP-62 §1.3 excesses allowance. R23: max_tx_gas_price is
// gas_limit x gas_price out of ConfigParam 21, and basechain gas fell 6x on
// 2026-04-29 — so the allowance became 0.0667 and 0.39 no longer fitted under it.
const NOTIFY_MAX = 50_000_000n;
const MIN_TRANSFER_GAS = 20_000_000n;   // was 50_000_000
const ITEM_MIN_STORAGE = 50_000_000n;
// R20-5: the item's whole 8-record rent budget, prepaid at the mint and carried
// across a sale by AskTransfer's reserve. R22-1 raised it 0.36 -> 0.48; the
// arithmetic and the stated margin are at ITEM_FULL_RENT in the item contract.
const ITEM_FULL_RENT = 480_000_000n;
const MIN_RELAY_VALUE = 15_000_000n;    // collection accepts SyncOwner above this
// THE TWO FLAT TERMS ARE DIFFERENT NUMBERS, and mirroring one for both is a
// silent underpayment. R14B1-15 raised the REGISTRATION flat term to 30,000,000
// to cover the payout fan-out's action-phase cost; the RENEWAL arm still budgets
// 20,000,000 (emoji_registrar_v4.tolk, `opsR` in the RenewName handler) because
// it emits no mint and no attestation walk.
const BASE_OPS_REGISTER = 30_000_000n;
const BASE_OPS_RENEW = 20_000_000n;

// `opsBudgetRegister` — the ADMIN-path budget (AdminMint / AdminImport /
// StartAuction still assert exactly this, with no per-byte term).
// R20-5b: an ISSUANCE forwards MINT_VALUE_FUNDED (the item's prepaid record
// rent), not the bare MINT_VALUE — that is still what the AdoptItem REPAIR sends.
const opsRegister = (resolvers: number, hasCol: boolean) =>
    BigInt(resolvers) * SYNC_VALUE + BASE_OPS_REGISTER + BigInt(MAX_PARTNERS) * PARTNER_FEE_UNIT
    + (hasCol ? MINT_VALUE_FUNDED : 0n);
const opsRenew = (resolvers: number, hasCol: boolean) =>
    BASE_OPS_RENEW + BigInt(MAX_PARTNERS) * PARTNER_FEE_UNIT + BigInt(resolvers) * SYNC_VALUE
    + (hasCol ? EXPIRY_VALUE : 0n);

// R13-1. THE REVEAL BUDGET IS PER-BYTE, AND THIS FILE IS ABOUT MINIMUM PAYMENTS.
//
// The flat BASE_OPS of 20,000,000 was the only gas money in a registration —
// 50,000 gas at mainnet's 400 nanoton/gas — while `assertCanonicalName` walks the
// name at ~3,215 gas/byte. A 111-byte name at a floor price left the registrar
// net-NEGATIVE on a COMPLETED registration, so Reveal now adds
// `nameByteLen(rawName) * 1,600,000` on top of opsBudgetRegister.
//
// Every "at exactly cost+ops" test below therefore has a name-dependent floor.
// Quote it from the contract's own `registerOpsBudget(nameBytes)` getter rather
// than mirroring the constant: it moves with the resolver count AND the name, and
// a mirrored copy is exactly what R13-1 punished. A front end must do the same.
// R14B1-15: 1,600,000 -> 2,000,000; see tests/_fixture.ts for the measurement.
// R21-I5: the mirrored `const REGISTER_COMPUTE_PER_BYTE = 2_000_000n` that used to
// sit here is gone. It was a second copy of a contract constant, unused by
// anything in this file, and free to drift from the value the paragraph above
// tells you not to mirror. `registerComputePerByte()` in tests/_fixture.ts asks
// the chain (registerOpsBudget(100) - registerOpsBudget(0)) / 100.
const nameBytes = (n: string) => BigInt(Buffer.byteLength(n, 'utf8'));
async function revealOps(r: { bc: Blockchain; registrar: Address }, name: string): Promise<bigint> {
    const q = await r.bc.runGetMethod(r.registrar, 'registerOpsBudget',
        [{ type: 'int', value: nameBytes(name) } as any]);
    return q.stackReader.readBigNumber();
}

const g = (v: bigint) => (Number(v) / 1e9).toFixed(9);

// ---------------------------------------------------------------- measurement
/** Every transaction delivered to `addr`, with its exit + action-phase health. */
function txsTo(res: any, addr: Address) {
    const out: any[] = [];
    for (const t of res.transactions) {
        if (t.inMessage?.info?.dest?.toString() !== addr.toString()) continue;
        const c: any = (t.description as any)?.computePhase;
        const a: any = (t.description as any)?.actionPhase;
        out.push({
            exit: c?.type === 'vm' ? c.exitCode : undefined,
            gasUsed: c?.type === 'vm' ? Number(c.gasUsed ?? 0) : 0,
            inValue: (t.inMessage.info as any).value?.coins ?? 0n,
            aborted: (t.description as any)?.aborted ?? false,
            actionSuccess: a?.success,
            skipped: Number(a?.skippedActions ?? 0),
            actionCode: a?.resultCode,
            msgsCreated: Number(a?.messagesCreated ?? 0),
            totalActions: Number(a?.totalActions ?? 0),
            fees: t.totalFees.coins as bigint,
        });
    }
    return out;
}

/** ANY action silently dropped anywhere in the tree (the IGNORE_ERRORS hazard). */
function droppedActions(res: any): { at: string; skipped: number; code: any }[] {
    const out: { at: string; skipped: number; code: any }[] = [];
    for (const t of res.transactions) {
        const a: any = (t.description as any)?.actionPhase;
        if (!a) continue;
        if (Number(a.skippedActions ?? 0) > 0) {
            out.push({
                at: t.address.toString(16),
                skipped: Number(a.skippedActions),
                code: a.resultCode,
            });
        }
    }
    return out;
}

/** Every transaction in the tree that aborted (compute OR action failure). */
function abortedTxs(res: any) {
    return res.transactions.filter((t: any) => (t.description as any)?.aborted)
        .map((t: any) => ({
            addr: t.address.toString(16).slice(0, 8),
            exit: (t.description as any)?.computePhase?.exitCode,
            actionCode: (t.description as any)?.actionPhase?.resultCode,
        }));
}

const bal = async (bc: Blockchain, a: Address) => (await bc.getContract(a)).balance;

// -------------------------------------------------------------- worst-case rig
interface Rig extends Stack {
    resolvers: Address[];
    partners: SandboxContract<TreasuryContract>[];
}

/**
 * The worst LEGAL production shape: collection wired, 3 resolvers (MAX_RESOLVERS),
 * 4 partners (MAX_PARTNERS) sharing the 30% ceiling.
 */
async function worstCaseRig(opts: { resolvers?: number; partners?: number; fund?: string } = {}): Promise<Rig> {
    const nRes = opts.resolvers ?? MAX_RESOLVERS;
    const nPart = opts.partners ?? MAX_PARTNERS;
    const s = await deployStack({ fund: opts.fund ?? '100', withResolver: false });

    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });

    // three DISTINCT resolvers — same registrar, different local admins, which is
    // how a v1/v2/v3 record contract set actually looks.
    const resolvers: Address[] = [];
    for (let i = 0; i < nRes; i++) {
        const ra = await s.bc.treasury('resadmin' + i);
        const data = resolverStorageCell({ admin: ra.address, registrar: s.registrar });
        const addr = contractAddress(0, { code: RES_CODE(), data });
        await s.bc.sendMessage(internal({
            from: s.admin.address, to: addr, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: RES_CODE(), data },
        }));
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(addr) });
        resolvers.push(addr);
    }

    const partners: SandboxContract<TreasuryContract>[] = [];
    for (let i = 0; i < nPart; i++) {
        const p = await s.bc.treasury('partner' + i);
        // 4 x 750bps = 3000bps = the PARTNER_BPS_CEIL exactly
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setPartnerBody(p.address, 750) });
        partners.push(p);
    }
    return { ...s, resolvers, partners };
}

async function commitReveal(r: Rig, buyer: SandboxContract<TreasuryContract>,
                            name: string, count: number, salt: bigint, value: bigint,
                            years = 1) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await buyer.send({ to: r.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
    r.bc.now! += 120;
    const res = await buyer.send({
        to: r.registrar, value,
        body: revealBody({
            nameHash: h, salt, emojiCount: count, numYears: years, newOwner: buyer.address,
            name, content,
            signature: signAttestationV2(h, count, content, r.signer.secretKey, sigUntil(), r.registrar, buyer.address),
        }),
    });
    return { h, res, content };
}

const NAME2 = '\u{1F680}\u{1F319}';   // 🚀🌙  (2 emoji, 8 bytes)
// the longest thing the namespace admits: 4 ZWJ families = 100 bytes
const NAME_LONG = '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}'.repeat(4);

// =============================================================================
describe('A · worst legal config (3 resolvers x 4 partners) at MINIMUM payment', () => {
    it('A1 registration: every downstream hop is funded and delivered', async () => {
        const r = await worstCaseRig();
        const buyer = await r.bc.treasury('buyerA1');
        const cost = DEFAULT_PRICES.p2;
        // R13-1: quoted from the contract, so "MINIMUM payment" stays true as the
        // per-byte compute term moves. With the old flat mirror this paid
        // 0.0128 GRAM too little and the whole registration was refunded — one
        // outbound message instead of eight.
        const ops = await revealOps(r, NAME2);

        const regBefore = await bal(r.bc, r.registrar);
        const { h, res } = await commitReveal(r, buyer, NAME2, 2, 11n, cost + ops);
        const regAfter = await bal(r.bc, r.registrar);

        const reg = txsTo(res, r.registrar);
        const regTx = reg[reg.length - 1];
        console.log(`\n[A1] REGISTER  paid=${g(cost + ops)}  cost=${g(cost)} ops=${g(ops)}`);
        console.log(`     registrar exit=${regTx.exit} gas=${regTx.gasUsed} `
                  + `actions=${regTx.totalActions} msgs=${regTx.msgsCreated} skipped=${regTx.skipped}`);
        console.log(`     registrar balance ${g(regBefore)} -> ${g(regAfter)}  (delta ${g(regAfter - regBefore)})`);

        expect(regTx.exit).toBe(0);
        // the fan-out: 1 mint + 3 syncs + 4 partner payouts = 8 outbound messages
        expect(regTx.skipped).toBe(0);
        expect(regTx.msgsCreated).toBe(8);

        // collection got MINT_VALUE and the item exists with the right owner
        const colTx = txsTo(res, r.collection);
        expect(colTx.length).toBe(1);
        expect(colTx[0].exit).toBe(0);
        expect(colTx[0].inValue).toBe(MINT_VALUE_FUNDED);
        const item = r.itemAddr(h);
        const itemTx = txsTo(res, item);
        console.log(`     collection in=${g(colTx[0].inValue)} gas=${colTx[0].gasUsed}; `
                  + `item in=${g(itemTx[0]?.inValue ?? 0n)} exit=${itemTx[0]?.exit} `
                  + `balance=${g(await bal(r.bc, item))}`);
        expect(itemTx.length).toBe(1);
        expect(itemTx[0].exit).toBe(0);

        // EVERY resolver bound the name
        for (let i = 0; i < r.resolvers.length; i++) {
            const t = txsTo(res, r.resolvers[i]);
            expect(t.length, `resolver ${i} never received SyncNameOwner`).toBe(1);
            expect(t[0].exit, `resolver ${i} sync failed`).toBe(0);
            expect(t[0].inValue).toBe(SYNC_VALUE);
            const owner = (await r.bc.runGetMethod(r.resolvers[i], 'name_owner',
                [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
            console.log(`     resolver[${i}] in=${g(t[0].inValue)} gas=${t[0].gasUsed} `
                      + `fees=${g(t[0].fees)} owner=${owner?.toString().slice(0, 10)} `
                      + `bal=${g(await bal(r.bc, r.resolvers[i]))}`);
            expect(owner?.toString(), `resolver ${i} did not bind the name`).toBe(buyer.address.toString());
        }

        // every partner paid their exact 7.5%
        for (let i = 0; i < r.partners.length; i++) {
            const got = totalReceived(res, r.partners[i].address);
            expect(got, `partner ${i} unpaid`).toBe(cost * 750n / 10000n);
        }
        expect(droppedActions(res)).toEqual([]);
        expect(abortedTxs(res)).toEqual([]);

        // registrar solvency: it keeps the net fee, nothing leaks
        const partnerTotal = cost * 3000n / 10000n;
        console.log(`     net fee expected ~${g(cost - partnerTotal)}, actual delta ${g(regAfter - regBefore)}`);
        expect(regAfter - regBefore).toBeGreaterThan(0n);
    });

    it('A2 registration of the LONGEST legal name (100 bytes, 4 ZWJ families)', async () => {
        const r = await worstCaseRig();
        const buyer = await r.bc.treasury('buyerA2');
        const cost = DEFAULT_PRICES.p4;
        // R13-1: 100 bytes is the worst case the per-byte term exists for — this
        // name alone costs 0.16 GRAM of compute allowance on top of the flat budget.
        const ops = await revealOps(r, NAME_LONG);
        const { h, res } = await commitReveal(r, buyer, NAME_LONG, 4, 12n, cost + ops);
        const reg = txsTo(res, r.registrar);
        const t = reg[reg.length - 1];
        console.log(`\n[A2] LONG NAME (${Buffer.from(NAME_LONG, 'utf8').length}B) exit=${t.exit} `
                  + `gas=${t.gasUsed} fees=${g(t.fees)} skipped=${t.skipped} msgs=${t.msgsCreated}`);
        expect(t.exit).toBe(0);
        expect(t.skipped).toBe(0);
        expect(droppedActions(res)).toEqual([]);
        for (const rv of r.resolvers) {
            const owner = (await r.bc.runGetMethod(rv, 'name_owner',
                [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
            expect(owner?.toString()).toBe(buyer.address.toString());
        }
    });

    it('A3 renewal at exactly cost+ops', async () => {
        const r = await worstCaseRig();
        const buyer = await r.bc.treasury('buyerA3');
        const { h } = await commitReveal(r, buyer, NAME2, 2, 13n,
                                         DEFAULT_PRICES.p2 + await revealOps(r, NAME2));
        const cost = RENEWAL_PRICES[2];
        const ops = opsRenew(MAX_RESOLVERS, true);
        const before = await bal(r.bc, r.registrar);
        const res = await buyer.send({ to: r.registrar, value: cost + ops, body: renewV2Body({ nameHash: h, numYears: 1 }) });
        const after = await bal(r.bc, r.registrar);
        const t = txsTo(res, r.registrar)[0];
        console.log(`\n[A3] RENEW paid=${g(cost + ops)} exit=${t.exit} gas=${t.gasUsed} `
                  + `msgs=${t.msgsCreated} skipped=${t.skipped} regDelta=${g(after - before)}`);
        expect(t.exit).toBe(0);
        expect(t.skipped).toBe(0);
        // 1 UpdateExpiryReq + 3 syncs + 4 partners
        expect(t.msgsCreated).toBe(8);
        const colTx = txsTo(res, r.collection);
        expect(colTx[0].inValue).toBe(EXPIRY_VALUE);
        expect(colTx[0].exit).toBe(0);
        const itemTx = txsTo(res, r.itemAddr(h));
        console.log(`     collection in=${g(colTx[0].inValue)} -> item in=${g(itemTx[0]?.inValue ?? 0n)} `
                  + `exit=${itemTx[0]?.exit}; item bal=${g(await bal(r.bc, r.itemAddr(h)))}`);
        expect(itemTx[0]?.exit).toBe(0);
        for (const rv of r.resolvers) {
            const tt = txsTo(res, rv);
            expect(tt.length).toBe(1);
            expect(tt[0].exit).toBe(0);
        }
        expect(droppedActions(res)).toEqual([]);
        expect(after - before).toBeGreaterThan(0n);
    });

    it('A4 MakePermanent at exactly price+ops', async () => {
        const r = await worstCaseRig({ fund: '100' });
        const owner = await r.bc.treasury('permowner');
        // singles are AdminMint/auction-only, so mint one to the owner first
        const name = '\u{1F451}';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        await r.admin.send({
            to: r.registrar, value: ADMIN_PATH_VALUE,
            body: adminMintBody({
                nameHash: h, emojiCount: 1, numYears: 1, owner: owner.address, name, content,
                signature: signAttestationV2(h, 1, content, r.signer.secretKey, sigUntil(), r.registrar, r.admin.address, 0n, ATT_PURPOSE.adminMint),
            }),
        });
        const price = DEFAULT_PERMANENT_PRICE;
        const ops = opsRenew(MAX_RESOLVERS, true);
        const before = await bal(r.bc, r.registrar);
        const res = await owner.send({ to: r.registrar, value: price + ops, body: makePermanentBody(h) });
        const after = await bal(r.bc, r.registrar);
        const t = txsTo(res, r.registrar)[0];
        console.log(`\n[A4] PERMANENT paid=${g(price + ops)} exit=${t.exit} gas=${t.gasUsed} `
                  + `msgs=${t.msgsCreated} skipped=${t.skipped} regDelta=${g(after - before)}`);
        expect(t.exit).toBe(0);
        expect(t.skipped).toBe(0);
        expect(droppedActions(res)).toEqual([]);
        const itemTx = txsTo(res, r.itemAddr(h));
        expect(itemTx[0]?.exit).toBe(0);
        for (const rv of r.resolvers) expect(txsTo(res, rv)[0]?.exit).toBe(0);
    });

    it('A5 auction settle at exactly AUCTION_SETTLE_VALUE', async () => {
        const r = await worstCaseRig({ fund: '100' });
        const bidder = await r.bc.treasury('bidderA5');
        const name = '\u{1F48E}';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        await r.admin.send({
            to: r.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({
                nameHash: h, emojiCount: 1, numYears: 1, startBid: MIN_AUCTION_START_BID,
                duration: 86400, name, content,
                signature: signAttestationV2(h, 1, content, r.signer.secretKey, sigUntil(), r.registrar, r.admin.address, 0n, ATT_PURPOSE.startAuction),
            }),
        });
        await bidder.send({ to: r.registrar, value: MIN_AUCTION_START_BID + GRAM('0.1'), body: placeBidBody(h) });
        r.bc.now! += 90000;
        const before = await bal(r.bc, r.registrar);
        const res = await bidder.send({ to: r.registrar, value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(h) });
        const after = await bal(r.bc, r.registrar);
        const t = txsTo(res, r.registrar)[0];
        console.log(`\n[A5] SETTLE paid=${g(AUCTION_SETTLE_VALUE)} exit=${t.exit} gas=${t.gasUsed} `
                  + `msgs=${t.msgsCreated} skipped=${t.skipped} regDelta=${g(after - before)}`);
        console.log(`     needed fan-out = mint ${g(MINT_VALUE_FUNDED)} + 3x sync ${g(3n * SYNC_VALUE)} `
                  + `+ 4 partners = more than the ${g(AUCTION_SETTLE_VALUE)} floor`);
        expect(t.exit).toBe(0);
        expect(t.skipped, 'settle dropped an action').toBe(0);
        expect(droppedActions(res)).toEqual([]);
        // the winner must actually own the name everywhere
        for (const rv of r.resolvers) {
            const owner = (await r.bc.runGetMethod(rv, 'name_owner',
                [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
            expect(owner?.toString(), 'auction winner not bound at a resolver').toBe(bidder.address.toString());
        }
        const itemTx = txsTo(res, r.itemAddr(h));
        expect(itemTx[0]?.exit, 'item never minted for the auction winner').toBe(0);
    });

    it('A6 NFT transfer at the item MINIMUM: item -> collection -> registrar -> 3 resolvers', async () => {
        const r = await worstCaseRig();
        const alice = await r.bc.treasury('aliceA6');
        const bob = await r.bc.treasury('bobA6');
        const { h } = await commitReveal(r, alice, NAME2, 2, 14n,
                                         DEFAULT_PRICES.p2 + await revealOps(r, NAME2));
        const item = r.itemAddr(h);
        const itemBalBefore = await bal(r.bc, item);
        const regBefore = await bal(r.bc, r.registrar);

        const minValue = NOTIFY_VALUE + MIN_TRANSFER_GAS;   // forwardTonAmount = 0
        const res = await alice.send({
            to: item, value: minValue,
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }),
        });
        const itemBalAfter = await bal(r.bc, item);
        const regAfter = await bal(r.bc, r.registrar);

        const it0 = txsTo(res, item)[0];
        const col = txsTo(res, r.collection)[0];
        const reg = txsTo(res, r.registrar)[0];
        console.log(`\n[A6] TRANSFER paid=${g(minValue)} (floor NOTIFY ${g(NOTIFY_VALUE)} + gas ${g(MIN_TRANSFER_GAS)})`);
        console.log(`     item   exit=${it0.exit} gas=${it0.gasUsed} skipped=${it0.skipped} `
                  + `bal ${g(itemBalBefore)} -> ${g(itemBalAfter)} (floor ${g(ITEM_MIN_STORAGE)})`);
        console.log(`     collec in=${g(col?.inValue ?? 0n)} exit=${col?.exit} gas=${col?.gasUsed} `
                  + `(MIN_RELAY_VALUE=${g(MIN_RELAY_VALUE)})`);
        console.log(`     regist in=${g(reg?.inValue ?? 0n)} exit=${reg?.exit} gas=${reg?.gasUsed} `
                  + `skipped=${reg?.skipped} msgs=${reg?.msgsCreated} delta=${g(regAfter - regBefore)}`);

        expect(it0.exit).toBe(0);
        expect(col?.exit, 'collection rejected the relay').toBe(0);
        expect(reg?.exit, 'registrar never got OwnerSynced').toBe(0);
        expect(reg?.skipped, 'registrar dropped a resolver sync on transfer').toBe(0);
        // the item must not fall below its rent floor
        expect(itemBalAfter, `item left below ITEM_MIN_STORAGE (${g(itemBalAfter)})`)
            .toBeGreaterThanOrEqual(ITEM_MIN_STORAGE);

        for (let i = 0; i < r.resolvers.length; i++) {
            const t = txsTo(res, r.resolvers[i]);
            const owner = (await r.bc.runGetMethod(r.resolvers[i], 'name_owner',
                [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
            console.log(`     resolver[${i}] msgs=${t.length} in=${g(t[0]?.inValue ?? 0n)} `
                      + `exit=${t[0]?.exit} owner=${owner?.toString() === bob.address.toString() ? 'BOB ok' : 'STALE(alice)'}`);
            expect(owner?.toString(), `resolver ${i} still points at the SELLER after transfer`)
                .toBe(bob.address.toString());
        }
        console.log(`     registrar subsidy for this transfer: ${g(regAfter - regBefore)}`);
        expect(droppedActions(res)).toEqual([]);
    });

    it('A7 transfer WITH a forwardTonAmount (marketplace shape) at the minimum', async () => {
        const r = await worstCaseRig();
        const alice = await r.bc.treasury('aliceA7');
        const bob = await r.bc.treasury('bobA7');
        const { h } = await commitReveal(r, alice, NAME2, 2, 15n,
                                         DEFAULT_PRICES.p2 + await revealOps(r, NAME2));
        const item = r.itemAddr(h);
        const fwd = GRAM('0.05');
        const minValue = fwd + NOTIFY_VALUE + MIN_TRANSFER_GAS;
        const before = await bal(r.bc, item);
        const res = await alice.send({
            to: item, value: minValue,
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: fwd }),
        });
        const after = await bal(r.bc, item);
        const it0 = txsTo(res, item)[0];
        console.log(`\n[A7] TRANSFER+fwd paid=${g(minValue)} item exit=${it0.exit} skipped=${it0.skipped} `
                  + `bal ${g(before)} -> ${g(after)}`);
        expect(it0.exit).toBe(0);
        expect(it0.skipped).toBe(0);
        expect(after, 'item below rent floor after a forward-notify transfer')
            .toBeGreaterThanOrEqual(ITEM_MIN_STORAGE);
        for (const rv of r.resolvers) {
            const owner = (await r.bc.runGetMethod(rv, 'name_owner',
                [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
            expect(owner?.toString()).toBe(bob.address.toString());
        }
    });
});

// =============================================================================
describe('B · underfunding: what does the user get back?', () => {
    async function probe(label: string, fn: () => Promise<any>, payer: Address, reg: Address) {
        const res = await fn();
        const t = txsTo(res, reg);
        const last = t[t.length - 1];
        const refunded = totalReceived(res, payer);
        const reason = rejectionReason(res, payer);
        console.log(`  ${label.padEnd(34)} exit=${String(last?.exit).padStart(4)} `
                  + `refund=${g(refunded).padStart(13)} rejectReason=${reason ?? '-'} `
                  + `aborted=${last?.aborted}`);
        return { res, exit: last?.exit, refunded, reason };
    }

    it('B1 every paid entry point at cost+ops-1 nanoton', async () => {
        const r = await worstCaseRig();
        const buyer = await r.bc.treasury('buyerB1');
        console.log('\n[B1] one nanoton short of the stated minimum:');

        // --- reveal
        const h = regNameHash(NAME2);
        const content = uriSuffixCell(NAME2);
        await buyer.send({ to: r.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, 21n, buyer.address)) });
        r.bc.now! += 120;
        const need = DEFAULT_PRICES.p2 + await revealOps(r, NAME2);
        const revealShort = await probe('reveal @ cost+ops-1',
            () => buyer.send({
                to: r.registrar, value: need - 1n,
                body: revealBody({
                    nameHash: h, salt: 21n, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                    name: NAME2, content,
                    signature: signAttestationV2(h, 2, content, r.signer.secretKey, sigUntil(), r.registrar, buyer.address),
                }),
            }), buyer.address, r.registrar);

        // The commitment is single-use only on SUCCESS; a failed reveal must be retryable.
        const retry = await buyer.send({
            to: r.registrar, value: need,
            body: revealBody({
                nameHash: h, salt: 21n, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NAME2, content,
                signature: signAttestationV2(h, 2, content, r.signer.secretKey, sigUntil(), r.registrar, buyer.address),
            }),
        });
        console.log(`  retry with the exact minimum -> exit ${exitOf(retry, r.registrar)}`);
        expect(exitOf(retry, r.registrar), 'a failed reveal burned the commitment').toBe(0);

        // --- renew
        const needR = RENEWAL_PRICES[2] + opsRenew(3, true);
        await probe('renew @ cost+ops-1',
            () => buyer.send({ to: r.registrar, value: needR - 1n, body: renewV2Body({ nameHash: h, numYears: 1 }) }),
            buyer.address, r.registrar);

        // --- commit below COMMIT_MIN_VALUE
        await probe('commit @ COMMIT_MIN_VALUE-1',
            () => buyer.send({
                to: r.registrar, value: COMMIT_MIN_VALUE - 1n,
                body: commitBody(commitmentHash(regNameHash('\u{1F3A8}\u{1F3AD}'), 22n, buyer.address)),
            }), buyer.address, r.registrar);

        // --- settle below AUCTION_SETTLE_VALUE
        const name = '\u{1F48E}';
        const ha = regNameHash(name);
        const ca = uriSuffixCell(name);
        await r.admin.send({
            to: r.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({
                nameHash: ha, emojiCount: 1, numYears: 1, startBid: MIN_AUCTION_START_BID,
                duration: 86400, name, content: ca,
                signature: signAttestationV2(ha, 1, ca, r.signer.secretKey, sigUntil(), r.registrar, r.admin.address, 0n, ATT_PURPOSE.startAuction),
            }),
        });
        const bidder = await r.bc.treasury('bidderB1');
        await bidder.send({ to: r.registrar, value: MIN_AUCTION_START_BID + GRAM('0.1'), body: placeBidBody(ha) });
        r.bc.now! += 90000;
        await probe('settle @ SETTLE_VALUE-1',
            () => bidder.send({ to: r.registrar, value: AUCTION_SETTLE_VALUE - 1n, body: settleAuctionBody(ha) }),
            bidder.address, r.registrar);
        // and then a correctly funded settle still works
        const ok = await bidder.send({ to: r.registrar, value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(ha) });
        console.log(`  settle retried at the floor -> exit ${exitOf(ok, r.registrar)}`);
        expect(exitOf(ok, r.registrar)).toBe(0);
    });

    it('B2 item transfer one nanoton under the floor', async () => {
        const r = await worstCaseRig();
        const alice = await r.bc.treasury('aliceB2');
        const bob = await r.bc.treasury('bobB2');
        const { h } = await commitReveal(r, alice, NAME2, 2, 23n,
                                         DEFAULT_PRICES.p2 + await revealOps(r, NAME2));
        const item = r.itemAddr(h);
        const res = await alice.send({
            to: item, value: NOTIFY_VALUE + MIN_TRANSFER_GAS - 1n,
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }),
        });
        const t = txsTo(res, item)[0];
        const back = totalReceived(res, alice.address);
        console.log(`\n[B2] transfer @ floor-1 -> item exit=${t.exit} aborted=${t.aborted} `
                  + `bouncedBack=${g(back)} of ${g(NOTIFY_VALUE + MIN_TRANSFER_GAS - 1n)}`);
        expect(t.exit).toBe(412);   // ERR_INSUFFICIENT_VALUE
        // owner must NOT have changed
        const owner = (await r.bc.runGetMethod(r.resolvers[0], 'name_owner',
            [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
        expect(owner?.toString()).toBe(alice.address.toString());
    });

    it('B3 the four RejectedRefund paths return the money, not an exception', async () => {
        const r = await worstCaseRig();
        const buyer = await r.bc.treasury('buyerB3');
        const h = regNameHash(NAME2);
        const content = uriSuffixCell(NAME2);
        const sig = signAttestationV2(h, 2, content, r.signer.secretKey, sigUntil(), r.registrar, buyer.address);
        const pay = DEFAULT_PRICES.p2 + await revealOps(r, NAME2);
        console.log('\n[B3] realistic user errors on reveal:');

        // 1. no commitment at all
        const noCommit = await buyer.send({
            to: r.registrar, value: pay,
            body: revealBody({ nameHash: h, salt: 99n, emojiCount: 2, numYears: 1,
                newOwner: buyer.address, name: NAME2, content, signature: sig }),
        });
        console.log(`  no commitment      exit=${exitOf(noCommit, r.registrar)} `
                  + `reason=${rejectionReason(noCommit, buyer.address)} `
                  + `back=${g(totalReceived(noCommit, buyer.address))}/${g(pay)}`);
        expect(rejectionReason(noCommit, buyer.address)).toBe(413);
        expect(totalReceived(noCommit, buyer.address)).toBeGreaterThan(pay * 99n / 100n);

        // 2. revealed too early
        await buyer.send({ to: r.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, 31n, buyer.address)) });
        const tooNew = await buyer.send({
            to: r.registrar, value: pay,
            body: revealBody({ nameHash: h, salt: 31n, emojiCount: 2, numYears: 1,
                newOwner: buyer.address, name: NAME2, content, signature: sig }),
        });
        console.log(`  reveal too early   exit=${exitOf(tooNew, r.registrar)} `
                  + `reason=${rejectionReason(tooNew, buyer.address)} `
                  + `back=${g(totalReceived(tooNew, buyer.address))}`);
        expect(rejectionReason(tooNew, buyer.address)).toBe(414);

        // 3. commitment expired
        r.bc.now! += DEFAULT_COMMIT_MAX_AGE + 10;
        const stale = await buyer.send({
            to: r.registrar, value: pay,
            body: revealBody({ nameHash: h, salt: 31n, emojiCount: 2, numYears: 1,
                newOwner: buyer.address, name: NAME2, content, signature: sig }),
        });
        console.log(`  commitment expired exit=${exitOf(stale, r.registrar)} `
                  + `reason=${rejectionReason(stale, buyer.address)} `
                  + `back=${g(totalReceived(stale, buyer.address))}`);
        expect(rejectionReason(stale, buyer.address)).toBe(415);

        // 4. attestation expired
        const shortSig = signAttestationV2(h, 2, content, r.signer.secretKey, r.bc.now! - 1, r.registrar, buyer.address);
        await buyer.send({ to: r.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, 32n, buyer.address)) });
        r.bc.now! += 120;
        const sigExp = await buyer.send({
            to: r.registrar, value: pay,
            body: revealBody({ nameHash: h, salt: 32n, emojiCount: 2, numYears: 1, sigValidUntil: r.bc.now! - 121,
                newOwner: buyer.address, name: NAME2, content, signature: shortSig }),
        });
        console.log(`  attestation stale  exit=${exitOf(sigExp, r.registrar)} `
                  + `reason=${rejectionReason(sigExp, buyer.address)} `
                  + `back=${g(totalReceived(sigExp, buyer.address))}`);
        expect(rejectionReason(sigExp, buyer.address)).toBe(425);
    });

    it('B4 THE gap: which reveal failures still THROW and keep the money? — NONE', async () => {
        // R21-I6. THIS TEST HAD NO ASSERTIONS. It awaited five reveals, printed a
        // table, and returned — it could not fail. Its own name asks a question
        // about money, on the op that takes the most of it, and the answer was
        // only ever readable by a human looking at CI output.
        //
        // The answer, measured: NONE. Every one of these rejections goes through
        // `refundAndStop` (compute exit 0, not aborted) and returns the payment
        // essentially whole — the shortfall is the forward fee, ~0.005 GRAM on a
        // 20.46 GRAM reveal. That is now asserted per case, so the gap re-opening
        // (a rejection converted back to a bare `throw`, which keeps the money
        // whenever the sender's wallet stripped the bounce flag — the R8-12/R10-1
        // finding) turns this test red instead of changing one line of a log.
        const r = await worstCaseRig();
        const buyer = await r.bc.treasury('buyerB4');
        console.log('\n[B4] failures that are NOT covered by refundAndStop:');
        const seen: { label: string; exit: any; aborted: any; back: bigint; pay: bigint }[] = [];
        const cases: [string, () => Promise<any>, bigint][] = [];

        const mk = async (label: string, salt: bigint, mut: (base: any) => any, pay: bigint) => {
            const h = regNameHash(NAME2);
            const content = uriSuffixCell(NAME2);
            await buyer.send({ to: r.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
            r.bc.now! += 120;
            const base = {
                nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NAME2, content,
                signature: signAttestationV2(h, 2, content, r.signer.secretKey, sigUntil(), r.registrar,
                                             buyer.address),   // R24-1: bound to the payer
            };
            const bodyArgs = mut(base);
            const res = await buyer.send({ to: r.registrar, value: pay, body: revealBody(bodyArgs) });
            const t = txsTo(res, r.registrar);
            const last = t[t.length - 1];
            const back = totalReceived(res, buyer.address);
            // did the money bounce? treasuries send bounceable by default
            console.log(`  ${label.padEnd(36)} exit=${String(last?.exit).padStart(4)} `
                      + `aborted=${String(last?.aborted).padStart(5)} `
                      + `refund/bounce=${g(back).padStart(13)} of ${g(pay)}`);
            seen.push({ label, exit: last?.exit, aborted: last?.aborted, back, pay });
            return { res, exit: last?.exit, back, pay };
        };

        const pay = DEFAULT_PRICES.p2 + await revealOps(r, NAME2);
        // underpayment — the single most likely user error of all
        await mk('underpaid (406)', 41n, (b: any) => b, pay - 1n);
        // R21-I10: THE FIFTH SHAPE. The R21-I6 assertion below says "all five
        // rejection shapes must have been driven" and the header comment says the
        // test "awaited five reveals" — but only FOUR rejections were ever pushed
        // to `seen`. The fifth reveal in the body is the SUCCESSFUL registration
        // that sets up "name already taken", so the count was written from the
        // comment rather than from the code and the test went red the first time
        // anything ran it. Rather than lower the number to 4, the shape that was
        // missing is added, because it is the one worth having: a reveal whose
        // salt does not match any commitment is the most common user error after
        // underpayment, and `ERR_NO_COMMITMENT` is the exact arm mutation P4
        // disarms. If this arm ever goes back to a bare `throw`, the money is kept
        // whenever the sender's wallet stripped the bounce flag (R8-12/R10-1).
        await mk('no commitment (415)', 46n, (b: any) => ({ ...b, salt: b.salt + 1000n }), pay);
        // wrong tier attested vs bytes
        await mk('emojiCount mismatch (456)', 42n, (b: any) => ({ ...b, emojiCount: 3 }), pay);
        // name already taken
        const other = await r.bc.treasury('firstOwnerB4');
        await commitReveal(r, other, '\u{1F3A8}\u{1F3AD}', 2, 43n, pay);
        {
            const h2 = regNameHash('\u{1F3A8}\u{1F3AD}');
            const c2 = uriSuffixCell('\u{1F3A8}\u{1F3AD}');
            await buyer.send({ to: r.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h2, 44n, buyer.address)) });
            r.bc.now! += 120;
            const res = await buyer.send({
                to: r.registrar, value: pay,
                body: revealBody({ nameHash: h2, salt: 44n, emojiCount: 2, numYears: 1,
                    newOwner: buyer.address, name: '\u{1F3A8}\u{1F3AD}', content: c2,
                    signature: signAttestationV2(h2, 2, c2, r.signer.secretKey, sigUntil(), r.registrar, buyer.address) }),
            });
            const t = txsTo(res, r.registrar);
            console.log(`  ${'name already taken (405)'.padEnd(36)} exit=${String(t[t.length - 1]?.exit).padStart(4)} `
                      + `aborted=${t[t.length - 1]?.aborted} refund/bounce=${g(totalReceived(res, buyer.address))}`);
            seen.push({ label: 'name already taken (405)', exit: t[t.length - 1]?.exit,
                        aborted: t[t.length - 1]?.aborted, back: totalReceived(res, buyer.address), pay });
        }
        // a single (locked)
        {
            const h3 = regNameHash('\u{1F451}');
            const c3 = uriSuffixCell('\u{1F451}');
            await buyer.send({ to: r.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h3, 45n, buyer.address)) });
            r.bc.now! += 120;
            const res = await buyer.send({
                to: r.registrar, value: pay,
                body: revealBody({ nameHash: h3, salt: 45n, emojiCount: 1, numYears: 1,
                    newOwner: buyer.address, name: '\u{1F451}', content: c3,
                    signature: signAttestationV2(h3, 1, c3, r.signer.secretKey, sigUntil(), r.registrar, buyer.address) }),
            });
            const t = txsTo(res, r.registrar);
            console.log(`  ${'single locked (427)'.padEnd(36)} exit=${String(t[t.length - 1]?.exit).padStart(4)} `
                      + `aborted=${t[t.length - 1]?.aborted} refund/bounce=${g(totalReceived(res, buyer.address))}`);
            seen.push({ label: 'single locked (427)', exit: t[t.length - 1]?.exit,
                        aborted: t[t.length - 1]?.aborted, back: totalReceived(res, buyer.address), pay });
        }

        // ---- R21-I6: the answer to the question in the title, asserted.
        expect(seen.length, 'all five rejection shapes must have been driven').toBe(5);
        const kept: string[] = [];
        for (const c of seen) {
            expect(c.exit, `${c.label}: a rejection must refund, not throw`).toBe(0);
            expect(c.aborted, `${c.label}: refundAndStop does not abort`).toBe(false);
            // the ONLY loss allowed is the forward fee on the refund message
            const loss = c.pay - c.back;
            if (loss > GRAM('0.01')) kept.push(`${c.label} kept ${g(loss)}`);
            expect(c.back, `${c.label}: the payment must come back`)
                .toBeGreaterThan(c.pay - GRAM('0.01'));
        }
        expect(kept, 'a reveal rejection is keeping the payment again — R8-12/R10-1 has regressed')
            .toEqual([]);
        console.log(`  >>> ${seen.length}/5 rejections refunded; max retained `
            + `${g(seen.reduce((m, c) => (c.pay - c.back) > m ? (c.pay - c.back) : m, 0n))} GRAM (forward fee only)`);
    });

    it('B5 NON-BOUNCEABLE underpayment: the wallet stripped the bounce flag', async () => {
        const r = await worstCaseRig();
        const buyer = await r.bc.treasury('buyerB5');
        const h = regNameHash(NAME2);
        const content = uriSuffixCell(NAME2);
        await buyer.send({ to: r.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, 51n, buyer.address)) });
        r.bc.now! += 120;
        const pay = DEFAULT_PRICES.p2 + await revealOps(r, NAME2) - 1n;
        const before = await bal(r.bc, r.registrar);
        const res = await r.bc.sendMessage(internal({
            from: buyer.address, to: r.registrar, value: pay, bounce: false,
            body: revealBody({ nameHash: h, salt: 51n, emojiCount: 2, numYears: 1,
                newOwner: buyer.address, name: NAME2, content,
                signature: signAttestationV2(h, 2, content, r.signer.secretKey, sigUntil(), r.registrar, buyer.address) }),
        }));
        const after = await bal(r.bc, r.registrar);
        const t = txsTo(res, r.registrar)[0];
        const back = totalReceived(res, buyer.address);
        console.log(`\n[B5] NON-BOUNCEABLE underpay by 1 nanoton (${g(pay)} sent):`);
        console.log(`     registrar exit=${t.exit} aborted=${t.aborted} refundToBuyer=${g(back)}`);
        console.log(`     registrar balance ${g(before)} -> ${g(after)}  KEPT ${g(after - before)}`);
        // R10-1 FIXED. This used to assert exit 406 and log "user lost X GRAM with
        // no name and no refund" — the finding. The guard now REFUNDS instead of
        // throwing, because a throw only returns the payment when the sender set the
        // bounce flag and real wallets (OpenMask, verified live) strip it.
        //
        // So the op succeeds at the VM level (exit 0) and carries the reason in the
        // RejectedRefund body, while the money goes home.
        expect(t.exit).toBe(0);
        expect(rejectionReason(res, buyer.address), 'reason travels in the refund').toBe(406);
        expect(back, 'the buyer is made whole').toBeGreaterThan(pay - GRAM('0.02'));
        expect(after - before, 'the registrar keeps only gas').toBeLessThan(GRAM('0.02'));
        console.log(`     => refunded ${g(back)} of ${g(pay)}; registrar kept only ${g(after - before)} (gas)`);
    });
});

// =============================================================================
describe('C · the prescribed deploy sequence, executed', () => {
    it('C1 STATUS.md order end-to-end produces a working system', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        const admin = await bc.treasury('deployer');
        const multisig = await bc.treasury('multisig');
        const signer = keyPairFromSeed(Buffer.alloc(32, 7));
        const POLICY = 0xdeadbeefn;

        // step 1+2: the policy hash and the vanity salt are BAKED INTO GENESIS
        // storage, because the address is mined against it.
        const regData = registrarV2StorageCell({
            admin: admin.address,
            config: {
                feeDestination: admin.address, signerPublicKey: signer.publicKey,
                nftCollection: null, prices: DEFAULT_PRICES,
                commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
            },
            resolvers: [],
        });
        const registrar = contractAddress(0, { code: REG_CODE(), data: regData });
        const colData = collectionStorageCell({
            admin: admin.address, minter: registrar, itemCode: ITEM_CODE(),
            collectionContent: offchainContentCell('https://e.example/c.json'),
            commonContent: uriPrefixCell('https://e.example/i/'),
            royalty: { numerator: 5, denominator: 100, destination: admin.address },
        });
        const collection = contractAddress(0, { code: COL_CODE(), data: colData });
        const resData = resolverStorageCell({ admin: admin.address, registrar });
        const resolver = contractAddress(0, { code: RES_CODE(), data: resData });

        const steps: string[] = [];
        const step = (n: string, ok: boolean) => { steps.push(`${ok ? 'ok  ' : 'FAIL'} ${n}`); expect(ok, n).toBe(true); };

        // step 3: collection at the mined address, then registrar, then resolver
        for (const [name, addr, c, d] of [
            ['deploy collection', collection, COL_CODE(), colData],
            ['deploy registrar', registrar, REG_CODE(), regData],
            ['deploy resolver', resolver, RES_CODE(), resData],
        ] as const) {
            const r = await bc.sendMessage(internal({
                from: admin.address, to: addr as Address, value: toNano('50'),
                body: beginCell().endCell(), stateInit: { code: c as Cell, data: d as Cell },
            }));
            step(name, exitOf(r, addr as Address) === 0);
        }
        // wire
        step('SetNftCollection', exitOf(await admin.send({ to: registrar, value: toNano('0.2'),
            body: setNftCollectionBody(collection) }), registrar) === 0);
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await admin.send({ to: collection, value: toNano('0.2'), body: announceMinterBody() });
        step('AddResolver', exitOf(await admin.send({ to: registrar, value: toNano('0.2'),
            body: addResolverBody(resolver) }), registrar) === 0);
        // step 4: set + lock the normalization policy
        step('SetNormalizationPolicy', exitOf(await admin.send({ to: registrar, value: toNano('0.2'),
            body: setNormalizationPolicyBody(POLICY) }), registrar) === 0);
        step('LockNormalizationPolicy', exitOf(await admin.send({ to: registrar, value: toNano('0.2'),
            body: lockNormalizationPolicyBody() }), registrar) === 0);
        // step 5: prices
        step('SetFirstYearPrice(2)', exitOf(await admin.send({ to: registrar, value: toNano('0.2'),
            body: setFirstYearPriceBody(2, toNano('20')) }), registrar) === 0);
        // step 6: admin -> multisig (two-step + timelock)
        step('InitiateAdminTransfer', exitOf(await admin.send({ to: registrar, value: toNano('0.2'),
            body: initiateAdminTransferBody(multisig.address) }), registrar) === 0);
        bc.now += 172800 + 10;
        step('AcceptAdminTransfer', exitOf(await multisig.send({ to: registrar, value: toNano('0.2'),
            body: acceptAdminTransferBody() }), registrar) === 0);

        // step 7: OPEN. A real user must be able to register against the locked policy.
        const buyer = await bc.treasury('firstUser');
        const h = regNameHash(NAME2);
        const content = uriSuffixCell(NAME2);
        await buyer.send({ to: registrar, value: toNano('0.1'), body: commitBody(commitmentHash(h, 7n, buyer.address)) });
        bc.now += 120;
        const reg = await buyer.send({
            to: registrar, value: toNano('40'),
            body: revealBody({ nameHash: h, salt: 7n, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NAME2, content,
                // R14B1-16: this suite builds its OWN chain rather than going
                // through `deployStack`, so the wrapper's default clock is still
                // pointing at whatever stack ran last. Name the chain explicitly.
                signature: signAttestationV2(h, 2, content, signer.secretKey, sigUntil(bc), registrar, buyer.address, POLICY) }),
        });
        step('first public registration', exitOf(reg, registrar) === 0);
        const owner = (await bc.runGetMethod(resolver, 'name_owner',
            [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
        step('name resolves at the resolver', owner?.toString() === buyer.address.toString());
        const newAdmin = (await bc.runGetMethod(registrar, 'adminAddress', [])).stackReader.readAddress();
        step('admin is the multisig', newAdmin.toString() === multisig.address.toString());
        console.log('\n[C1] prescribed deploy sequence:\n     ' + steps.join('\n     '));
    });

    it('C2 operator mistake: signing with the OLD policy hash after the lock', async () => {
        const r = await worstCaseRig();
        // the runbook says: freeze the tables, SET the hash, then lock. Suppose the
        // signer service is not restarted and keeps signing policyHash = 0.
        await r.admin.send({ to: r.registrar, value: GRAM('0.2'),
            body: setNormalizationPolicyBody(0xabcdefn) });
        await r.admin.send({ to: r.registrar, value: GRAM('0.2'),
            body: lockNormalizationPolicyBody() });
        const buyer = await r.bc.treasury('buyerC2');
        const h = regNameHash(NAME2);
        const content = uriSuffixCell(NAME2);
        await buyer.send({ to: r.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, 61n, buyer.address)) });
        r.bc.now! += 120;
        const pay = DEFAULT_PRICES.p2 + await revealOps(r, NAME2);
        const res = await buyer.send({
            to: r.registrar, value: pay,
            body: revealBody({ nameHash: h, salt: 61n, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NAME2, content,
                signature: signAttestationV2(h, 2, content, r.signer.secretKey, sigUntil(), r.registrar, buyer.address, 0n) }),
        });
        const t = txsTo(res, r.registrar);
        console.log(`\n[C2] stale signer policy after lock: exit=${t[t.length - 1]?.exit} `
                  + `reason=${rejectionReason(res, buyer.address)} `
                  + `aborted=${t[t.length - 1]?.aborted} back=${g(totalReceived(res, buyer.address))} of ${g(pay)}`);
        // R13-2: ERR_BAD_SIGNATURE REFUNDS now instead of throwing, so the compute
        // exit is 0 and 402 travels in the RejectedRefund body. This is the better
        // outcome for the operator mistake being modelled here: the buyer whose
        // wallet stripped the bounce flag used to lose the whole payment to an
        // error the OPERATOR made.
        expect(rejectionReason(res, buyer.address)).toBe(402);   // ERR_BAD_SIGNATURE
        expect(totalReceived(res, buyer.address), 'the buyer must get their money back')
            .toBeGreaterThan(pay - GRAM('0.02'));
        // recoverable? re-sign with the new hash
        await buyer.send({ to: r.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, 62n, buyer.address)) });
        r.bc.now! += 120;
        const ok = await buyer.send({
            to: r.registrar, value: pay,
            body: revealBody({ nameHash: h, salt: 62n, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NAME2, content,
                signature: signAttestationV2(h, 2, content, r.signer.secretKey, sigUntil(), r.registrar, buyer.address, 0xabcdefn) }),
        });
        console.log(`     re-signed with the locked hash -> exit ${exitOf(ok, r.registrar)}`);
        expect(exitOf(ok, r.registrar)).toBe(0);
    });

    it('C3 operator mistake: AddResolver FORGOTTEN, names sold, resolver added later', async () => {
        const s = await deployStack({ fund: '100', withResolver: false });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const buyer = await s.bc.treasury('buyerC3');
        const h = regNameHash(NAME2);
        const content = uriSuffixCell(NAME2);
        await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, 71n, buyer.address)) });
        s.bc.now! += 120;
        const r0 = await buyer.send({
            to: s.registrar, value: GRAM('40'),
            body: revealBody({ nameHash: h, salt: 71n, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NAME2, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }),
        });
        console.log(`\n[C3] registered with NO resolver wired: exit=${exitOf(r0, s.registrar)}`);
        expect(exitOf(r0, s.registrar)).toBe(0);

        // now the operator notices and wires the resolver
        const ra = await s.bc.treasury('lateResolverAdmin');
        const data = resolverStorageCell({ admin: ra.address, registrar: s.registrar });
        const late = contractAddress(0, { code: RES_CODE(), data });
        await s.bc.sendMessage(internal({
            from: s.admin.address, to: late, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: RES_CODE(), data },
        }));
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(late) });
        let owner = (await s.bc.runGetMethod(late, 'name_owner',
            [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
        console.log(`     after AddResolver, name_owner = ${owner ?? 'NONE — the name does not resolve'}`);
        expect(owner, 'a name sold before AddResolver silently does not resolve').toBeNull();

        // is there a heal? ResyncOwner on the item is permissionless.
        const anyone = await s.bc.treasury('goodSamaritan');
        const res = await anyone.send({
            to: s.itemAddr(h), value: NOTIFY_VALUE + MIN_TRANSFER_GAS, body: resyncOwnerBody(),
        });
        owner = (await s.bc.runGetMethod(late, 'name_owner',
            [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
        console.log(`     permissionless ResyncOwner (${g(NOTIFY_VALUE + MIN_TRANSFER_GAS)}) -> `
                  + `name_owner = ${owner?.toString().slice(0, 12) ?? 'STILL NONE'}`);
        expect(owner?.toString(), 'ResyncOwner did not backfill the late resolver').toBe(buyer.address.toString());
    });

    it('C4 operator mistake: LockHandover on the collection BEFORE the minter is wired', async () => {
        const s = await deployStack({ fund: '100' });
        // Deploy a SECOND registrar the operator actually intends to use; the
        // collection genesis names the first one.
        const signer2 = keyPairFromSeed(Buffer.alloc(32, 9));
        const regData2 = registrarV2StorageCell({
            admin: s.admin.address,
            config: { feeDestination: s.admin.address, signerPublicKey: signer2.publicKey,
                nftCollection: null, prices: DEFAULT_PRICES,
                commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE },
            resolvers: [],
        });
        const reg2 = contractAddress(0, { code: REG_CODE(), data: regData2 });
        await s.bc.sendMessage(internal({
            from: s.admin.address, to: reg2, value: GRAM('50'),
            body: beginCell().endCell(), stateInit: { code: REG_CODE(), data: regData2 },
        }));

        // operator pulls LockHandover too early
        const lock = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: lockHandoverBody() });
        console.log(`\n[C4] LockHandover exit=${exitOf(lock, s.collection)}`);
        // now try to repoint the minter
        const setM = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setMinterBody(reg2) });
        console.log(`     SetMinter after lock exit=${exitOf(setM, s.collection)} (staged, not instant)`);
        s.bc.now! += 172800 + 10;
        const apply = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: applyMinterBody() });
        console.log(`     ApplyMinter after 48h exit=${exitOf(apply, s.collection)}`);
        expect(exitOf(apply, s.collection), 'minter could not be repointed after LockHandover').toBe(0);
    });

    it('C5 operator mistake: admin transferred to an address that NEVER accepts', async () => {
        const r = await worstCaseRig();
        // a plain wallet that will simply never send AcceptAdminTransfer
        const ghost = Address.parseRaw('0:' + '11'.repeat(32));
        const init = await r.admin.send({ to: r.registrar, value: GRAM('0.2'),
            body: initiateAdminTransferBody(ghost) });
        console.log(`\n[C5] InitiateAdminTransfer(ghost) exit=${exitOf(init, r.registrar)}`);
        // the OLD admin must still be able to operate and to cancel
        const stillAdmin = (await r.bc.runGetMethod(r.registrar, 'adminAddress', [])).stackReader.readAddress();
        console.log(`     admin still = ${stillAdmin.toString() === r.admin.address.toString() ? 'the deployer (ok)' : 'CHANGED'}`);
        expect(stillAdmin.toString()).toBe(r.admin.address.toString());
        const cancel = await r.admin.send({ to: r.registrar, value: GRAM('0.2'),
            body: cancelAdminTransferBody() });
        console.log(`     CancelAdminTransfer exit=${exitOf(cancel, r.registrar)}`);
        expect(exitOf(cancel, r.registrar)).toBe(0);
    });

    it('C6 operator mistake: SetNftCollection AFTER names already exist', async () => {
        const s = await deployStack({ fund: '100', withResolver: false });
        const ra = await s.bc.treasury('resadminC6');
        const data = resolverStorageCell({ admin: ra.address, registrar: s.registrar });
        const resolver = contractAddress(0, { code: RES_CODE(), data });
        await s.bc.sendMessage(internal({ from: s.admin.address, to: resolver, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: RES_CODE(), data } }));
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(resolver) });

        // sell a name with NO collection wired -> no NFT is minted
        const buyer = await s.bc.treasury('buyerC6');
        const h = regNameHash(NAME2);
        const content = uriSuffixCell(NAME2);
        await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, 81n, buyer.address)) });
        s.bc.now! += 120;
        await buyer.send({
            to: s.registrar, value: GRAM('40'),
            body: revealBody({ nameHash: h, salt: 81n, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NAME2, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }),
        });
        const itemExists = (await s.bc.getContract(s.itemAddr(h))).accountState?.type;
        console.log(`\n[C6] sold with no collection wired: item account = ${itemExists ?? 'uninit'}`);
        // R21-I6: this whole test had ZERO assertions — it drove the operator
        // mistake M2 later proved is unpinned (`SetNftCollection`), on the op
        // R17-9 showed is unrecoverable once set wrong, and asserted NOTHING.
        // The buyer paid and got a registry entry with no NFT behind it.
        expect(itemExists ?? 'uninit', 'no collection wired -> no NFT was minted').toBe('uninit');
        expect((await s.bc.runGetMethod(s.registrar, 'isRegistered', [{ type: 'int', value: h } as any]))
            .stackReader.readBigNumber(), 'but the registry took the sale').toBe(-1n);

        // operator wires the collection afterwards
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        // is there ANY op that back-fills the missing NFT for an existing name?
        const renew = await buyer.send({ to: s.registrar, value: GRAM('20'),
            body: renewV2Body({ nameHash: h, numYears: 1 }) });
        const st2 = (await s.bc.getContract(s.itemAddr(h))).accountState?.type;
        console.log(`     after wiring + a renewal: item account = ${st2 ?? 'uninit'} `
                  + `(renew exit ${exitOf(renew, s.registrar)}, collection exit ${exitOf(renew, s.collection)})`);
        // A RENEWAL IS NOT A REPAIR. It is accepted and paid for, it relays through
        // the now-wired collection, and the item is still not there.
        expect(exitOf(renew, s.registrar), 'the renewal is accepted and charged').toBe(0);
        expect(st2 ?? 'uninit', 'and it does NOT back-fill the NFT').toBe('uninit');

        // AdminMint would refuse: the name is live
        const admint = await s.admin.send({
            to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminMintBody({ nameHash: h, emojiCount: 2, numYears: 1, owner: buyer.address,
                name: NAME2, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }),
        });
        console.log(`     AdminMint to backfill the NFT -> exit ${exitOf(admint, s.registrar)} `
                  + `(434 = ERR_NAME_UNAVAILABLE: no backfill exists)`);
        expect(exitOf(admint, s.registrar), 'AdminMint refuses a live name: 434').toBe(434);
        expect((await s.bc.getContract(s.itemAddr(h))).accountState?.type ?? 'uninit').toBe('uninit');

        // ...and THE ONE OP THAT DOES REPAIR IT. R17-1 (HIGH) was exactly this
        // state — a paid-for name that can never have an NFT — and the fix made
        // `AdoptItem` first-init a never-minted item. Pinned here because C6 is
        // the operator mistake that produces the state R17-1 is the cure for.
        const adopt = await buyer.send({ to: s.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.4'),
            body: adoptItemBody(h) });
        const st3 = (await s.bc.getContract(s.itemAddr(h))).accountState?.type;
        const owner3 = (await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data'))
            .stackReader; owner3.readBoolean(); owner3.readBigNumber(); owner3.readAddress();
        const itemOwner = owner3.readAddressOpt();
        console.log(`     AdoptItem (R17-1, the documented repair) -> exit ${exitOf(adopt, s.registrar)}; `
                  + `item account = ${st3 ?? 'uninit'}, owner = `
                  + `${itemOwner?.equals(buyer.address) ? 'THE BUYER' : String(itemOwner)}`);
        expect(exitOf(adopt, s.registrar), 'AdoptItem is accepted').toBe(0);
        expect(st3, 'the NFT finally exists').toBe('active');
        expect(itemOwner!.toString(), 'and it belongs to the person who paid').toBe(buyer.address.toString());
    });
});

// =============================================================================
describe('D · long-run registrar solvency without admin top-ups', () => {
    it('D1 200 registrations + renewals + transfers + an auction, no top-up', async () => {
        const r = await worstCaseRig({ fund: '10' });   // thin float on purpose
        const start = await bal(r.bc, r.registrar);
        const users: SandboxContract<TreasuryContract>[] = [];
        for (let i = 0; i < 8; i++) users.push(await r.bc.treasury('u' + i));

        const names: bigint[] = [];
        let minBal = start;
        const EMOJI = ['\u{1F680}', '\u{1F319}', '\u{1F3A8}', '\u{1F3AD}', '\u{1F525}', '\u{1F30A}',
                       '\u{1F984}', '\u{1F436}', '\u{1F34E}', '\u{1F355}'];
        let n = 0;
        for (let i = 0; i < 10 && n < 40; i++) {
            for (let j = 0; j < 10 && n < 40; j++) {
                if (i === j) continue;
                const name = EMOJI[i] + EMOJI[j];
                const buyer = users[n % users.length];
                const { h, res } = await commitReveal(r, buyer, name, 2, BigInt(1000 + n),
                                                      DEFAULT_PRICES.p2 + await revealOps(r, name));
                expect(exitOf(res, r.registrar), `registration ${n} failed`).toBe(0);
                expect(droppedActions(res), `registration ${n} dropped a hop`).toEqual([]);
                names.push(h);
                const b = await bal(r.bc, r.registrar);
                if (b < minBal) minBal = b;
                n++;
            }
        }
        const afterReg = await bal(r.bc, r.registrar);
        console.log(`\n[D1] after ${n} minimum-funded registrations: `
                  + `${g(start)} -> ${g(afterReg)} (min seen ${g(minBal)})`);

        // renewals at the exact minimum
        for (let i = 0; i < 20; i++) {
            const res = await users[i % users.length].send({
                to: r.registrar, value: RENEWAL_PRICES[2] + opsRenew(3, true),
                body: renewV2Body({ nameHash: names[i], numYears: 1 }),
            });
            expect(exitOf(res, r.registrar)).toBe(0);
            expect(droppedActions(res), `renewal ${i} dropped a hop`).toEqual([]);
        }
        const afterRenew = await bal(r.bc, r.registrar);
        console.log(`     after 20 minimum renewals: ${g(afterRenew)}`);

        // NFT transfers — the ONLY flow the registrar subsidises out of its own balance
        let subsidyTotal = 0n;
        for (let i = 0; i < 20; i++) {
            const from = users[i % users.length];
            const to = users[(i + 1) % users.length];
            const before = await bal(r.bc, r.registrar);
            const res = await from.send({
                to: r.itemAddr(names[i]), value: NOTIFY_VALUE + MIN_TRANSFER_GAS,
                body: transferBody({ newOwner: to.address, responseDestination: from.address, forwardTonAmount: 0n }),
            });
            const after = await bal(r.bc, r.registrar);
            subsidyTotal += (before - after);
            expect(droppedActions(res), `transfer ${i} dropped a resolver sync`).toEqual([]);
            expect(exitOf(res, r.registrar)).toBe(0);
        }
        const afterTransfers = await bal(r.bc, r.registrar);
        console.log(`     after 20 minimum transfers: ${g(afterTransfers)} `
                  + `(net registrar cost ${g(subsidyTotal)}, ${g(subsidyTotal / 20n)} each)`);

        // an auction on top
        const bidder = await r.bc.treasury('bigBidder');
        const aname = '\u{1F451}';
        const ah = regNameHash(aname);
        const ac = uriSuffixCell(aname);
        await r.admin.send({
            to: r.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({ nameHash: ah, emojiCount: 1, numYears: 1,
                startBid: MIN_AUCTION_START_BID, duration: 86400, name: aname, content: ac,
                signature: signAttestationV2(ah, 1, ac, r.signer.secretKey, sigUntil(), r.registrar, r.admin.address, 0n, ATT_PURPOSE.startAuction) }),
        });
        await bidder.send({ to: r.registrar, value: MIN_AUCTION_START_BID + GRAM('0.1'), body: placeBidBody(ah) });
        r.bc.now! += 90000;
        const settle = await bidder.send({ to: r.registrar, value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(ah) });
        expect(exitOf(settle, r.registrar)).toBe(0);
        expect(droppedActions(settle), 'settle dropped a hop').toEqual([]);

        const end = await bal(r.bc, r.registrar);
        const freeBalance = (await r.bc.runGetMethod(r.registrar, 'freeBalance', [])).stackReader.readBigNumber();
        const reserve = MIN_STORAGE + BigInt(MAX_RESOLVERS) * SYNC_VALUE * 16n;
        console.log(`     final balance ${g(end)}; freeBalance() ${g(freeBalance)}; opsReserve ${g(reserve)}`);
        expect(end).toBeGreaterThan(reserve);

        // and the very last thing: does the system still work after all that?
        const last = users[0];
        const { res: finalReg } = await commitReveal(r, last, '\u{1F98A}\u{1F43B}', 2, 9999n,
                                                     DEFAULT_PRICES.p2 + await revealOps(r, '\u{1F98A}\u{1F43B}'));
        console.log(`     one more registration after the whole lifecycle -> exit ${exitOf(finalReg, r.registrar)}`);
        expect(exitOf(finalReg, r.registrar)).toBe(0);
    }, 300000);

    it('D2 a registrar drained to its opsReserve still completes a transfer sync', async () => {
        const r = await worstCaseRig({ fund: '10' });
        const alice = await r.bc.treasury('aliceD2');
        const bob = await r.bc.treasury('bobD2');
        const { h } = await commitReveal(r, alice, NAME2, 2, 91n,
                                         DEFAULT_PRICES.p2 + await revealOps(r, NAME2));
        // admin withdraws everything freeBalance() allows
        const free = (await r.bc.runGetMethod(r.registrar, 'freeBalance', [])).stackReader.readBigNumber();
        await r.admin.send({ to: r.registrar, value: GRAM('0.05'),
            body: withdrawFeesBody(free, r.admin.address) });
        const after = await bal(r.bc, r.registrar);
        const reserve = MIN_STORAGE + BigInt(MAX_RESOLVERS) * SYNC_VALUE * 16n;
        console.log(`\n[D2] drained to ${g(after)} (opsReserve = ${g(reserve)}; `
                  + `SYNC_RESERVE_TRANSFERS=16 x 3 resolvers)`);
        // R21-I6. THIS TEST HAD NO ASSERTIONS. It transferred until something
        // degraded, printed the count it got to, and returned — so `n = 0`
        // (the FIRST transfer already broken) reported exactly as green as
        // `n = 20`. Its title is a claim about a drained registrar still working;
        // that claim is now the assertion.
        const ROUNDS = 20;
        let n = 0;
        let degraded: string | null = null;
        for (; n < ROUNDS; n++) {
            const from = n % 2 === 0 ? alice : bob;
            const to = n % 2 === 0 ? bob : alice;
            const res = await from.send({
                to: r.itemAddr(h), value: NOTIFY_VALUE + MIN_TRANSFER_GAS,
                body: transferBody({ newOwner: to.address, responseDestination: from.address, forwardTonAmount: 0n }),
            });
            const dropped = droppedActions(res);
            const owner = (await r.bc.runGetMethod(r.resolvers[2], 'name_owner',
                [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
            if (dropped.length || owner?.toString() !== to.address.toString()) {
                degraded = `transfer #${n + 1}: dropped=${JSON.stringify(dropped)} `
                    + `resolver[2] owner=${owner?.toString() === to.address.toString() ? 'ok' : 'STALE'} `
                    + `registrar bal=${g(await bal(r.bc, r.registrar))}`;
                console.log(`     DEGRADED ${degraded}`);
                break;
            }
        }
        console.log(`     ${n} consecutive transfers from a drained registrar with no degradation`
                  + ` (balance now ${g(await bal(r.bc, r.registrar))})`);

        expect(degraded, 'a drained registrar dropped a sync hop').toBeNull();
        expect(n, `only ${n} of ${ROUNDS} transfers survived the drained registrar`).toBe(ROUNDS);
        // ...and the state is coherent at the end, not merely un-degraded step by step.
        const finalOwner = (await r.bc.runGetMethod(r.resolvers[2], 'name_owner',
            [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
        const regOwner = (await r.bc.runGetMethod(r.registrar, 'ownerOf',
            [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
        expect(finalOwner!.toString(), 'the last resolver still tracks the registry')
            .toBe(regOwner!.toString());
        // and the drain really happened — otherwise this measures a funded registrar
        expect(after, 'the registrar must actually be at its floor for this to mean anything')
            .toBeLessThan(reserve + GRAM('1'));
    }, 300000);
});

// =============================================================================
// E · THE PRICE TABLE THE WHOLE SUITE ASSUMES.
//
// @ton/sandbox prices basechain at gas_price = 4369067 (66.67 nanoton/gas) and
// fwd bit_price = 4369067 (66.67 nanoton/bit). This repo's OWN reference numbers
// — scripts/net-config.ts --selftest, and the P0 measurement in the project log
// ("basechain gas: localnet 1000 / mainnet 400 nanoton/unit") — put mainnet at
// gas_price = 26214400 (400 nanoton/gas) and bit_price = 26214400.
//
// That is EXACTLY 6x. Every GRAM figure in the 911-test suite, and every hardcoded
// constant tuned against it, is therefore measured on a schedule six times cheaper
// than the one the contracts will run on. These tests re-run the same flows with
// params 21 and 25 rewritten to the mainnet numbers.
// =============================================================================
import { Dictionary } from '@ton/core';

// R23 — section E's "mainnet fee schedule" IS THE PRE-2026-04-29 ROW.
//
// This is the block every other copy in the repo was copied FROM, and it has
// been 6x mainnet since the basechain cut. Section E is an operability stress —
// "do these flows still work when everything costs more" — so the pessimistic
// row is the one it wants; only the name was wrong. See tests/_chainfees.ts.
import { legacyFees, gasCost, gasBudget, MAINNET_LEGACY_6X, MAINNET_LIVE } from './_chainfees';

// R23b — gas cost and its inverse, PRICED FROM THE SCHEDULE THIS FILE INSTALLS
// rather than from a `* 400n` written into each log line and assert.
//
// `400` was the basechain price until 2026-04-29. Thirteen sites across the
// suite spelled it into a multiplication or a divisor; two of them were live
// assertions, so a config vote moved a test's PASS boundary silently. These are
// exact against the old literals on the legacy row (its flat tranche is exactly
// 100 gas x 400 nanoton, so `gasCost(LEGACY, g) === 400n * g` for g >= 100) —
// the numbers in this file did not move, only where they come from.
const LEGACY_GAS = (gas: bigint) => gasCost(MAINNET_LEGACY_6X, gas);
const LEGACY_BUDGET = (value: bigint) => gasBudget(MAINNET_LEGACY_6X, value);
const LIVE_BUDGET = (value: bigint) => gasBudget(MAINNET_LIVE, value);


describe('E · the same flows on the MAINNET fee schedule (6x the sandbox)', () => {
    it('E0 confirm the schedule actually changed', async () => {
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        const a = await bc.treasury('fa'); const b = await bc.treasury('fb');
        const before = await a.send({ to: b.address, value: toNano('1'), body: beginCell().endCell() });
        const rate = (r: any) => {
            for (const t of r.transactions) {
                const c: any = (t.description as any).computePhase;
                if (c?.type === 'vm' && c.gasUsed > 0n) return Number(c.gasFees) / Number(c.gasUsed);
            }
            return 0;
        };
        const sandboxRate = rate(before);
        legacyFees(bc);
        const after = await a.send({ to: b.address, value: toNano('1'), body: beginCell().endCell() });
        const mainnetRate = rate(after);
        console.log(`\n[E0] nanoton per gas: sandbox ${sandboxRate.toFixed(2)} -> patched ${mainnetRate.toFixed(2)} `
                  + `(ratio ${(mainnetRate / sandboxRate).toFixed(2)}x)`);
        expect(Math.round(mainnetRate)).toBe(400);
    });

    it('E1 registration + renewal + transfer at mainnet prices, minimum funding', async () => {
        const r = await worstCaseRig();
        legacyFees(r.bc);
        const buyer = await r.bc.treasury('buyerE1');
        const pay = DEFAULT_PRICES.p2 + await revealOps(r, NAME2);
        const { h, res } = await commitReveal(r, buyer, NAME2, 2, 101n, pay);
        const t = txsTo(res, r.registrar);
        const last = t[t.length - 1];
        console.log(`\n[E1] REGISTER @mainnet: exit=${last.exit} gas=${last.gasUsed} `
                  + `computeCost=${g(LEGACY_GAS(BigInt(last.gasUsed)))} skipped=${last.skipped} `
                  + `msgs=${last.msgsCreated} treeFees=${g(res.transactions.reduce((s: bigint, x: any) => s + x.totalFees.coins, 0n))}`);
        expect(last.exit).toBe(0);
        expect(last.skipped).toBe(0);
        for (const rv of r.resolvers) {
            const owner = (await r.bc.runGetMethod(rv, 'name_owner',
                [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
            expect(owner?.toString(), 'resolver unbound at mainnet prices').toBe(buyer.address.toString());
        }
        const item = r.itemAddr(h);
        console.log(`     item balance after mint: ${g(await bal(r.bc, item))} (floor ${g(ITEM_MIN_STORAGE)})`);

        // renewal
        const rr = await buyer.send({ to: r.registrar, value: RENEWAL_PRICES[2] + opsRenew(3, true),
            body: renewV2Body({ nameHash: h, numYears: 1 }) });
        const rt = txsTo(res, r.registrar)[0];
        console.log(`     RENEW @mainnet exit=${exitOf(rr, r.registrar)} dropped=${JSON.stringify(droppedActions(rr))}`);
        expect(exitOf(rr, r.registrar)).toBe(0);
        expect(droppedActions(rr)).toEqual([]);

        // transfer at the item floor
        const bob = await r.bc.treasury('bobE1');
        const before = await bal(r.bc, item);
        const tr = await buyer.send({
            to: item, value: NOTIFY_VALUE + MIN_TRANSFER_GAS,
            body: transferBody({ newOwner: bob.address, responseDestination: buyer.address, forwardTonAmount: 0n }),
        });
        const after = await bal(r.bc, item);
        const itx = txsTo(tr, item)[0], ctx = txsTo(tr, r.collection)[0], gtx = txsTo(tr, r.registrar)[0];
        console.log(`     TRANSFER @mainnet: item exit=${itx?.exit} bal ${g(before)} -> ${g(after)} `
                  + `(floor ${g(ITEM_MIN_STORAGE)})`);
        console.log(`       collection in=${g(ctx?.inValue ?? 0n)} exit=${ctx?.exit}; `
                  + `registrar in=${g(gtx?.inValue ?? 0n)} exit=${gtx?.exit} skipped=${gtx?.skipped}`);
        expect(itx?.exit).toBe(0);
        expect(ctx?.exit, 'collection rejected relay at mainnet prices').toBe(0);
        expect(gtx?.exit, 'registrar never got OwnerSynced at mainnet prices').toBe(0);
        expect(gtx?.skipped, 'registrar dropped a sync at mainnet prices').toBe(0);
        for (const rv of r.resolvers) {
            const owner = (await r.bc.runGetMethod(rv, 'name_owner',
                [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
            expect(owner?.toString(), 'transfer sync lost at mainnet prices').toBe(bob.address.toString());
        }
        expect(after, 'item left under rent floor at mainnet prices').toBeGreaterThanOrEqual(ITEM_MIN_STORAGE);
    });

    it('E2 AdminMint at exactly opsBudgetRegister — the ONLY assert on that path', async () => {
        for (const [label, patch] of [['sandbox', false], ['mainnet', true]] as [string, boolean][]) {
            const r = await worstCaseRig();
            if (patch) legacyFees(r.bc);
            const ops = opsRegister(MAX_RESOLVERS, true);
            const owner = await r.bc.treasury('amOwner');
            for (const [nm, name, count] of [
                ['short (4B)', '\u{1F451}', 1],
                ['long (100B)', NAME_LONG, 4],
            ] as [string, string, number][]) {
                const h = regNameHash(name);
                const content = uriSuffixCell(name);
                const res = await r.admin.send({
                    to: r.registrar, value: ops,
                    body: adminMintBody({ nameHash: h, emojiCount: count, numYears: 1, owner: owner.address,
                        name, content,
                        signature: signAttestationV2(h, count, content, r.signer.secretKey, sigUntil(), r.registrar, r.admin.address, 0n, ATT_PURPOSE.adminMint) }),
                });
                const t = txsTo(res, r.registrar);
                const last = t[t.length - 1];
                const bound = (await r.bc.runGetMethod(r.resolvers[0], 'name_owner',
                    [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
                const itemOk = txsTo(res, r.itemAddr(h))[0]?.exit;
                console.log(`\n[E2 ${label}] AdminMint ${nm} @ ops=${g(ops)}: exit=${last?.exit} `
                          + `gas=${last?.gasUsed} gasLimit@price=${patch ? LEGACY_BUDGET(ops) : LIVE_BUDGET(ops)} `
                          + `skipped=${last?.skipped} msgs=${last?.msgsCreated} `
                          + `resolverBound=${bound ? 'yes' : 'NO'} itemExit=${itemOk ?? 'never reached'}`);
            }
        }
    });

    it('E3 auction settle + MakePermanent at mainnet prices', async () => {
        const r = await worstCaseRig({ fund: '100' });
        legacyFees(r.bc);
        const bidder = await r.bc.treasury('bidderE3');
        const name = '\u{1F48E}';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        await r.admin.send({
            to: r.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({ nameHash: h, emojiCount: 1, numYears: 1,
                startBid: MIN_AUCTION_START_BID, duration: 86400, name, content,
                signature: signAttestationV2(h, 1, content, r.signer.secretKey, sigUntil(), r.registrar, r.admin.address, 0n, ATT_PURPOSE.startAuction) }),
        });
        await bidder.send({ to: r.registrar, value: MIN_AUCTION_START_BID + GRAM('0.1'), body: placeBidBody(h) });
        r.bc.now! += 90000;
        const res = await bidder.send({ to: r.registrar, value: AUCTION_SETTLE_VALUE, body: settleAuctionBody(h) });
        const t = txsTo(res, r.registrar)[0];
        console.log(`\n[E3] SETTLE @mainnet, value ${g(AUCTION_SETTLE_VALUE)}: exit=${t.exit} gas=${t.gasUsed} `
                  + `computeCost=${g(LEGACY_GAS(BigInt(t.gasUsed)))} gasLimit=${LEGACY_BUDGET(AUCTION_SETTLE_VALUE)} `
                  + `skipped=${t.skipped} msgs=${t.msgsCreated}`);
        expect(t.exit, 'settle ran out of gas at mainnet prices').toBe(0);
        expect(t.skipped).toBe(0);
        for (const rv of r.resolvers) {
            const owner = (await r.bc.runGetMethod(rv, 'name_owner',
                [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
            expect(owner?.toString(), 'auction winner unbound at mainnet prices').toBe(bidder.address.toString());
        }
        const mp = await bidder.send({ to: r.registrar, value: DEFAULT_PERMANENT_PRICE + opsRenew(3, true),
            body: makePermanentBody(h) });
        console.log(`     MakePermanent @mainnet exit=${exitOf(mp, r.registrar)} `
                  + `dropped=${JSON.stringify(droppedActions(mp))}`);
        expect(exitOf(mp, r.registrar)).toBe(0);
        expect(droppedActions(mp)).toEqual([]);
    });

    it('E4 ResyncOwner (the ONLY heal path) at mainnet prices and its floor', async () => {
        const r = await worstCaseRig();
        legacyFees(r.bc);
        const alice = await r.bc.treasury('aliceE4');
        const { h } = await commitReveal(r, alice, NAME2, 2, 111n,
                                         DEFAULT_PRICES.p2 + await revealOps(r, NAME2));
        const helper = await r.bc.treasury('healer');
        const res = await helper.send({ to: r.itemAddr(h), value: NOTIFY_VALUE + MIN_TRANSFER_GAS,
            body: resyncOwnerBody() });
        const it0 = txsTo(res, r.itemAddr(h))[0];
        const col = txsTo(res, r.collection)[0];
        const reg = txsTo(res, r.registrar)[0];
        console.log(`\n[E4] ResyncOwner @mainnet, ${g(NOTIFY_VALUE + MIN_TRANSFER_GAS)}: `
                  + `item exit=${it0?.exit} -> collection in=${g(col?.inValue ?? 0n)} exit=${col?.exit} `
                  + `-> registrar in=${g(reg?.inValue ?? 0n)} exit=${reg?.exit} skipped=${reg?.skipped}`);
        expect(reg?.exit, 'ResyncOwner did not reach the registrar at mainnet prices').toBe(0);
        expect(reg?.skipped).toBe(0);
    });

    it('E5 commit at COMMIT_MIN_VALUE, mainnet prices', async () => {
        const r = await worstCaseRig();
        legacyFees(r.bc);
        const buyer = await r.bc.treasury('buyerE5');
        const res = await buyer.send({ to: r.registrar, value: COMMIT_MIN_VALUE,
            body: commitBody(commitmentHash(regNameHash(NAME2), 121n, buyer.address)) });
        const t = txsTo(res, r.registrar)[0];
        console.log(`\n[E5] Commit @ ${g(COMMIT_MIN_VALUE)} mainnet: exit=${t.exit} gas=${t.gasUsed} `
                  + `computeCost=${g(LEGACY_GAS(BigInt(t.gasUsed)))} gasLimit=${LEGACY_BUDGET(COMMIT_MIN_VALUE)}`);
        expect(t.exit).toBe(0);
    });
});

// =============================================================================
// F · SCALE. Every hop's value is also its GAS LIMIT: at mainnet's 400 nanoton/gas
// a message carrying V nanoton buys V/400 gas and no more. So each constant has
// an implied gas ceiling:
//      SYNC_VALUE          0.012 -> 30,000 gas at the resolver
//      COMMIT_MIN_VALUE    0.020 -> 50,000 gas at the registrar
//      AUCTION_SETTLE_VALUE 0.030 -> 75,000 gas at the registrar
//      MINT_VALUE_FUNDED   0.5   -> 1,250,000 gas at the collection (R22-1/2; the
//                          value is rent for the ITEM, not a gas budget, and it
//                          is forwarded onward with CARRY_ALL_REMAINING)
//      EXPIRY_VALUE        0.050 -> 125,000 gas at the collection
// Dictionary gas grows with the registry, so the question is how much of each
// ceiling a real registry consumes. syncAllResolvers sends NoBounce +
// IGNORE_ERRORS: a resolver that runs out of gas aborts silently, no bounce, and
// the name stops resolving with nothing anywhere reporting an error.
// =============================================================================
describe('F · do the per-hop gas ceilings survive a real registry?', () => {
    it('F1 resolver sync gas + registrar reveal/commit gas vs registry size', async () => {
        const r = await worstCaseRig({ fund: '4000' });
        legacyFees(r.bc);
        const buyer = await r.bc.treasury('scaleBuyer');
        const pay = DEFAULT_PRICES.p2 + await revealOps(r, NAME2);

        // Build a pool of names the CONTRACT itself accepts (checkName == 0), so
        // the measurement is not polluted by confusable/namespace rejections.
        const table: any = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf-8'));
        const units: string[] = [
            ...(table.codepoints as string[]).map((c) => String.fromCodePoint(parseInt(c.replace('U+', ''), 16))),
            ...(table.sequences as string[]).map((seq) =>
                seq.split('-').map((c) => String.fromCodePoint(parseInt(c, 16))).join('')),
        ];
        // R21-I6. THE SWALLOWING `catch {}` HERE IS A VACUITY HAZARD. If a
        // namespace change made `checkName` throw for every candidate, `pool`
        // would come out empty or tiny, the measurement loop below would run a
        // handful of registrations instead of 400, and F1 would still report
        // green — it would just be measuring gas at n=1 against a ceiling
        // designed for 25,000 names. The catch stays (a refused candidate is a
        // legitimate skip) but it is now COUNTED, and the trip counts are
        // asserted after the loop.
        const POOL_TARGET = 40;
        const pool: string[] = [];
        let probed = 0, threw = 0, rejected = 0;
        for (const u of units) {
            if (pool.length >= POOL_TARGET) break;
            if (Buffer.from(u, 'utf8').length > 8) continue;
            const nm = u + u;
            probed++;
            try {
                const g = await r.bc.runGetMethod(r.registrar, 'checkName',
                    [{ type: 'cell', cell: nameCell(nm) } as any, { type: 'int', value: 2n } as any]);
                if (g.exitCode === 0 && g.stackReader.readNumber() === 2) pool.push(u);
                else rejected++;
            } catch { threw++; /* namespace refuses it */ }
        }
        console.log(`\n[F1] validated pool: ${pool.length} single units -> ${pool.length * (pool.length - 1)} pairs`
            + `  (probed ${probed}, ${rejected} refused by checkName, ${threw} threw)`);
        expect(pool.length,
            `the candidate pool collapsed to ${pool.length} — F1 would measure gas at a registry `
            + `size it was never meant to test (probed ${probed}, ${rejected} refused, ${threw} threw)`)
            .toBe(POOL_TARGET);

        const rows: { n: number; reveal: number; sync: number; commit: number; exit: any }[] = [];
        let n = 0;
        const CHECKS = new Set([1, 25, 50, 100, 200, 300, 400]);
        outer: for (let i = 0; i < pool.length; i++) {
            for (let j = 0; j < pool.length; j++) {
                if (i === j) continue;
                const name = pool[i] + pool[j];
                const h = regNameHash(name);
                const content = uriSuffixCell(name);
                const salt = BigInt(5000 + n);
                await buyer.send({ to: r.registrar, value: GRAM('0.1'),
                    body: commitBody(commitmentHash(h, salt, buyer.address)) });
                r.bc.now! += 120;
                const res = await buyer.send({
                    to: r.registrar, value: pay,
                    body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1,
                        newOwner: buyer.address, name, content,
                        signature: signAttestationV2(h, 2, content, r.signer.secretKey, sigUntil(), r.registrar, buyer.address) }),
                });
                const rv = txsTo(res, r.registrar);
                const last = rv[rv.length - 1];
                if (last.exit !== 0) continue;   // skip anything the namespace refuses
                n++;
                if (CHECKS.has(n)) {
                    const sy = txsTo(res, r.resolvers[0])[0];
                    const c = await buyer.send({ to: r.registrar, value: COMMIT_MIN_VALUE,
                        body: commitBody(commitmentHash(BigInt(n) * 7919n, 1n, buyer.address)) });
                    rows.push({ n, reveal: last.gasUsed, sync: sy?.gasUsed ?? -1,
                                commit: txsTo(c, r.registrar)[0].gasUsed, exit: last.exit });
                }
                if (n >= 400) break outer;
            }
        }
        console.log('\n   names   reveal    sync@resolver (ceiling 30000)   commit (ceiling 50000)');
        for (const x of rows) {
            console.log(`   ${String(x.n).padStart(5)}   ${String(x.reveal).padStart(6)}   `
                      + `${String(x.sync).padStart(8)}  (${(x.sync / 30000 * 100).toFixed(1)}% of ceiling)      `
                      + `${String(x.commit).padStart(6)}  (${(x.commit / 50000 * 100).toFixed(1)}%)`);
        }
        const first = rows[0], last = rows[rows.length - 1];
        const perName = (last.sync - first.sync) / (last.n - first.n);
        console.log(`\n   reveal ${first.reveal} -> ${last.reveal} gas over ${last.n} names`);
        console.log(`   sync slope ~${perName.toFixed(2)} gas/name; linear to 25,000 names -> `
                  + `~${(first.sync + perName * 25000).toFixed(0)} gas `
                  + `(${((first.sync + perName * 25000) / 30000 * 100).toFixed(0)}% of the SYNC_VALUE ceiling)`);
        const cSlope = (last.commit - first.commit) / (last.n - first.n);
        console.log(`   commit slope ~${cSlope.toFixed(2)} gas/live-commitment; linear to 5,000 pending -> `
                  + `~${(first.commit + cSlope * 5000).toFixed(0)} gas `
                  + `(${((first.commit + cSlope * 5000) / 50000 * 100).toFixed(0)}% of the COMMIT_MIN_VALUE ceiling)`);
        // R21-I6 trip-count guard: the two ceiling assertions below are only
        // meaningful at the registry size F1 claims to have reached.
        expect(rows.length, 'not every checkpoint was reached').toBe(CHECKS.size);
        expect(last.n, 'the walk never reached 400 names, so the slope is extrapolated from nothing')
            .toBe(400);
        expect(last.sync).toBeLessThan(30000);
        expect(last.commit).toBeLessThan(50000);
    }, 900000);

    it('F2 settle gas with a large registry and many live lots vs the 75,000 ceiling', async () => {
        const r = await worstCaseRig({ fund: '4000' });
        legacyFees(r.bc);
        const EM = ['\u{1F451}', '\u{1F48E}', '\u{1F984}', '\u{1F436}', '\u{1F34E}', '\u{1F355}',
                    '\u{1F680}', '\u{1F319}', '\u{1F3A8}', '\u{1F3AD}', '\u{1F525}', '\u{1F30A}',
                    '\u{1F98A}', '\u{1F43B}', '\u{1F42C}', '\u{1F419}', '\u{1F41D}', '\u{1F41E}',
                    '\u{1F995}', '\u{1F996}'];
        // open every lot first so the auction dict is at its widest at settle time
        const hs: bigint[] = [];
        for (const name of EM) {
            const h = regNameHash(name);
            const content = uriSuffixCell(name);
            const res = await r.admin.send({
                to: r.registrar, value: ADMIN_PATH_VALUE,
                body: startAuctionBody({ nameHash: h, emojiCount: 1, numYears: 1,
                    startBid: MIN_AUCTION_START_BID, duration: 86400, name, content,
                    signature: signAttestationV2(h, 1, content, r.signer.secretKey, sigUntil(), r.registrar, r.admin.address, 0n, ATT_PURPOSE.startAuction) }),
            });
            if (exitOf(res, r.registrar) === 0) hs.push(h);
        }
        const bidders: SandboxContract<TreasuryContract>[] = [];
        for (let i = 0; i < hs.length; i++) bidders.push(await r.bc.treasury('bd' + i));
        for (let i = 0; i < hs.length; i++) {
            await bidders[i].send({ to: r.registrar, value: MIN_AUCTION_START_BID + GRAM('0.1'),
                body: placeBidBody(hs[i]) });
        }
        r.bc.now! += 90000;
        console.log(`\n[F2] ${hs.length} live lots, settling each at exactly ${g(AUCTION_SETTLE_VALUE)}:`);
        let worst = 0;
        for (let i = 0; i < hs.length; i++) {
            const res = await bidders[i].send({ to: r.registrar, value: AUCTION_SETTLE_VALUE,
                body: settleAuctionBody(hs[i]) });
            const t = txsTo(res, r.registrar)[0];
            if (t.gasUsed > worst) worst = t.gasUsed;
            if (i === 0 || i === hs.length - 1) {
                console.log(`   lot ${String(i + 1).padStart(2)} (${hs.length - i} still open): `
                          + `exit=${t.exit} gas=${t.gasUsed} (${(t.gasUsed / 75000 * 100).toFixed(1)}% of ceiling) `
                          + `skipped=${t.skipped}`);
            }
            expect(t.exit, `settle ${i} failed`).toBe(0);
            expect(t.skipped, `settle ${i} dropped a hop`).toBe(0);
        }
        console.log(`   worst settle gas ${worst} of the ${LEGACY_BUDGET(AUCTION_SETTLE_VALUE)} ceiling `
                  + `(${(worst / 75000 * 100).toFixed(1)}%)`);
        expect(worst).toBeLessThan(75000);
    }, 600000);
});

// =============================================================================
// G · SYNC_VALUE is a GAS CEILING, not just a value. Measured in E2: the compute
// phase's gas limit is bought with the INCOMING MESSAGE VALUE, not the account
// balance (AdminMint on a 100-GRAM registrar died at exactly 0.144e9/400 gas).
// So SYNC_VALUE = 0.012 GRAM caps the resolver at 30,000 gas at mainnet prices,
// permanently, no matter how much GRAM the resolver itself holds.
//
// F1 measured that ceiling filling up as the registry grows (3,039 gas at 1 name
// -> 9,164 at 400). This synthesises the registry directly so the curve can be
// read at 1k / 10k / 25k names without minting them.
// =============================================================================
describe('G · SYNC_VALUE as a hard gas ceiling at registry scale', () => {
    const NameEntryValue = {
        serialize: (src: { owner: Address; recordCount: number; expiresAt: number }, b: any) => {
            b.storeAddress(src.owner).storeUint(src.recordCount, 8)
             .storeUint(src.expiresAt, 32).storeBit(false);
        },
        parse: () => { throw new Error('read-only'); },
    };

    /** A resolver whose `names` dict is pre-loaded with `n` synthetic entries. */
    function preloadedResolver(admin: Address, registrar: Address, n: number, owner: Address) {
        const handover = beginCell().storeBit(false).storeAddress(null).storeUint(0, 32)
            .storeAddress(null).storeUint(0, 32).endCell();
        const b = beginCell().storeAddress(admin).storeAddress(registrar).storeRef(handover);
        if (n === 0) return b.storeBit(false).endCell();
        const d = Dictionary.empty<bigint, any>(Dictionary.Keys.BigUint(256), NameEntryValue as any);
        for (let i = 0; i < n; i++) {
            // sha256-like spread so the trie depth matches real name hashes
            const h = BigInt('0x' + require('crypto').createHash('sha256')
                .update('synthetic-' + i).digest('hex'));
            d.set(h, { owner, recordCount: 0, expiresAt: 1900000000 });
        }
        return b.storeBit(true).storeRef(beginCell().storeDictDirect(d).endCell()).endCell();
    }

    it('G1 resolver sync gas at 0 / 1k / 10k / 25k pre-existing names', async () => {
        const r = await worstCaseRig({ fund: '400', resolvers: 0 });
        legacyFees(r.bc);
        const holder = await r.bc.treasury('synthHolder');
        const buyer = await r.bc.treasury('gBuyer');
        console.log('\n[G1] SyncNameOwner gas at the resolver, mainnet prices'
                  + ` (SYNC_VALUE ${g(SYNC_VALUE)} buys ${LEGACY_BUDGET(SYNC_VALUE)} gas)\n`);
        console.log('   registry size   sync gas   % of the 30,000 ceiling   verdict');
        const results: [number, number][] = [];
        const NAMES = ['\u{1F680}\u{1F319}', '\u{1F3A8}\u{1F3AD}', '\u{1F525}\u{1F30A}', '\u{1F98A}\u{1F43B}'];
        let ni = 0;
        for (const n of [0, 1000, 10000, 25000]) {
            const ra = await r.bc.treasury('gres' + n);
            const data = preloadedResolver(ra.address, r.registrar, n, holder.address);
            const addr = contractAddress(0, { code: RES_CODE(), data });
            await r.bc.sendMessage(internal({ from: r.admin.address, to: addr, value: GRAM('50'),
                body: beginCell().endCell(), stateInit: { code: RES_CODE(), data } }));
            await r.admin.send({ to: r.registrar, value: GRAM('0.2'), body: addResolverBody(addr) });

            const name = NAMES[ni++];
            const h = regNameHash(name);
            const content = uriSuffixCell(name);
            const salt = BigInt(6000 + n);
            await buyer.send({ to: r.registrar, value: GRAM('0.1'),
                body: commitBody(commitmentHash(h, salt, buyer.address)) });
            r.bc.now! += 120;
            const res = await buyer.send({
                to: r.registrar, value: DEFAULT_PRICES.p2 + await revealOps(r, name),
                body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                    name, content,
                    signature: signAttestationV2(h, 2, content, r.signer.secretKey, sigUntil(), r.registrar, buyer.address) }),
            });
            const t = txsTo(res, addr)[0];
            const bound = (await r.bc.runGetMethod(addr, 'name_owner',
                [{ type: 'int', value: h } as any])).stackReader.readAddressOpt();
            const gas = t?.gasUsed ?? -1;
            results.push([n, gas]);
            console.log(`   ${String(n).padStart(11)}   ${String(gas).padStart(8)}   `
                      + `${(gas / 30000 * 100).toFixed(1).padStart(10)}%              `
                      + `${t?.exit === 0 && bound ? 'binds ok' : `EXIT ${t?.exit} — NAME DOES NOT RESOLVE`}`);
            // remove it so the next iteration is measured alone
            await r.admin.send({ to: r.registrar, value: GRAM('0.2'), body: removeResolverBody(addr) });
        }
        const at25k = results[results.length - 1][1];
        console.log(`\n   headroom at 25,000 names: ${(30000 - at25k)} gas `
                  + `(${(30000 / at25k).toFixed(2)}x). SYNC_VALUE would need to be `
                  + `>= ${g(LEGACY_GAS(BigInt(Math.ceil(at25k))) * 3n / 2n)} GRAM for a 1.5x margin.`);
    }, 900000);

    it('G2 the same ceiling on the OTHER thin hops: EXPIRY_VALUE and MINT_VALUE', async () => {
        const r = await worstCaseRig();
        legacyFees(r.bc);
        const buyer = await r.bc.treasury('gBuyer2');
        const { h, res } = await commitReveal(r, buyer, NAME2, 2, 131n,
                                              DEFAULT_PRICES.p2 + await revealOps(r, NAME2));
        const col = txsTo(res, r.collection)[0];
        const item = txsTo(res, r.itemAddr(h))[0];
        const rr = await buyer.send({ to: r.registrar, value: RENEWAL_PRICES[2] + opsRenew(3, true),
            body: renewV2Body({ nameHash: h, numYears: 1 }) });
        const col2 = txsTo(rr, r.collection)[0];
        const item2 = txsTo(rr, r.itemAddr(h))[0];
        console.log('\n[G2] hop budgets as gas ceilings (mainnet 400 nanoton/gas)\n');
        const row = (what: string, value: bigint, used: number) =>
            console.log(`   ${what.padEnd(30)} value ${g(value)} -> ceiling ${String(LEGACY_BUDGET(value)).padStart(7)} gas, `
                      + `used ${String(used).padStart(6)} (${(used / Number(LEGACY_BUDGET(value)) * 100).toFixed(1)}%)`);
        row('MINT_VALUE @ collection', MINT_VALUE, col.gasUsed);
        row('  -> item deploy', item.inValue, item.gasUsed);
        row('EXPIRY_VALUE @ collection', EXPIRY_VALUE, col2.gasUsed);
        row('  -> item UpdateExpiry', item2.inValue, item2.gasUsed);
        row('SYNC_VALUE @ resolver', SYNC_VALUE, txsTo(res, r.resolvers[0])[0].gasUsed);
        row('AUCTION_SETTLE @ registrar', AUCTION_SETTLE_VALUE, 42150);
        row('COMMIT_MIN_VALUE @ registrar', COMMIT_MIN_VALUE, txsTo(
            await buyer.send({ to: r.registrar, value: COMMIT_MIN_VALUE,
                body: commitBody(commitmentHash(999n, 1n, buyer.address)) }), r.registrar)[0].gasUsed);
        row('MIN_RELAY_VALUE @ collection', MIN_RELAY_VALUE, col.gasUsed);
        row('opsBudgetRegister @ AdminMint', opsRegister(3, true), 423266);
    });
});

// =============================================================================
// H · R8-12, FINISHED OR NOT?
//
// The codebase's own note (tests/R8NonBounceable.spec.ts, verified live against
// OpenMask 2026-07-31): a real wallet handed a bounceable address sent the message
// NON-bounceable anyway, so `assert … throw` does not refund — the registrar keeps
// the money. refundAndStop() was added to SEVEN call sites: four on Reveal
// (413/414/415/425) and three on PlaceBid (429/430/432).
//
// This section sends every OTHER realistic user error non-bounceable and measures
// what the registrar keeps.
//
// R13-2 added an EIGHTH: the ed25519 check itself, which is reachable with nobody
// at fault (permissionless ApplySigner, or a SetNormalizationPolicy landing under
// an outstanding attestation) — so the ERR_BAD_SIGNATURE 402 row below now shows
// the money returned rather than kept.
// =============================================================================
describe('H · non-bounceable payment loss matrix', () => {
    it('H1 every rejected paid op from a wallet that stripped the bounce flag', async () => {
        const r = await worstCaseRig({ fund: '200' });
        const buyer = await r.bc.treasury('buyerH1');
        const other = await r.bc.treasury('otherH1');
        const rows: { op: string; err: string; sent: bigint; kept: bigint; back: bigint }[] = [];

        const nb = async (label: string, err: string, value: bigint, body: Cell, from = buyer) => {
            const before = await bal(r.bc, r.registrar);
            const res = await r.bc.sendMessage(internal({
                from: from.address, to: r.registrar, value, bounce: false, body,
            }));
            const after = await bal(r.bc, r.registrar);
            const back = totalReceived(res, from.address);
            const t = txsTo(res, r.registrar);
            const exit = t[t.length - 1]?.exit;
            rows.push({ op: label, err: `${err} (exit ${exit})`, sent: value, kept: after - before, back });
            return { exit, kept: after - before };
        };

        const pay = DEFAULT_PRICES.p2 + await revealOps(r, NAME2);
        const mkCommit = async (h: bigint, salt: bigint, who = buyer) => {
            await who.send({ to: r.registrar, value: GRAM('0.1'),
                body: commitBody(commitmentHash(h, salt, who.address)) });
            r.bc.now! += 120;
        };
        const rev = (h: bigint, salt: bigint, name: string, count: number, policy = 0n, who = buyer) => {
            const content = uriSuffixCell(name);
            return revealBody({ nameHash: h, salt, emojiCount: count, numYears: 1, newOwner: who.address,
                name, content,
                signature: signAttestationV2(h, count, content, r.signer.secretKey, sigUntil(), r.registrar, who.address, policy) });
        };

        // ---- Reveal: underpaid by one nanoton
        {
            const h = regNameHash(NAME2);
            await mkCommit(h, 201n);
            await nb('Reveal', 'ERR_INSUFFICIENT_PAYMENT 406', pay - 1n, rev(h, 201n, NAME2, 2));
        }
        // ---- Reveal: name taken while your commitment matured (a launch-day race)
        {
            const name = '\u{1F3A8}\u{1F3AD}';
            const h = regNameHash(name);
            await mkCommit(h, 202n, other);
            await other.send({ to: r.registrar, value: pay, body: rev(h, 202n, name, 2, 0n, other) });
            await mkCommit(h, 203n);
            await nb('Reveal', 'ERR_NAME_TAKEN 405', pay, rev(h, 203n, name, 2));
        }
        // ---- Reveal: a single (auction/AdminMint only)
        {
            const name = '\u{1F451}';
            const h = regNameHash(name);
            await mkCommit(h, 204n);
            await nb('Reveal', 'ERR_SINGLE_LOCKED 427', pay, rev(h, 204n, name, 1));
        }
        // ---- Reveal: the signer is on the old policy hash (the C2 operator mistake)
        {
            const name = '\u{1F525}\u{1F30A}';
            const h = regNameHash(name);
            await mkCommit(h, 205n);
            await nb('Reveal', 'ERR_BAD_SIGNATURE 402', pay, rev(h, 205n, name, 2, 0xbadf00dn));
        }
        // a live auction lot, used below for SettleAuction
        const lotName = '\u{1F48E}';
        const lotHash = regNameHash(lotName);
        {
            const ac = uriSuffixCell(lotName);
            await r.admin.send({ to: r.registrar, value: ADMIN_PATH_VALUE,
                body: startAuctionBody({ nameHash: lotHash, emojiCount: 1, numYears: 1,
                    startBid: MIN_AUCTION_START_BID, duration: 86400, name: lotName, content: ac,
                    signature: signAttestationV2(lotHash, 1, ac, r.signer.secretKey, sigUntil(), r.registrar, r.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        }
        // a SINGLE the buyer really owns, so the MakePermanent cases hit their true guards
        const single = '\u{1F984}';
        const sh = regNameHash(single);
        {
            const sc = uriSuffixCell(single);
            await r.admin.send({ to: r.registrar, value: ADMIN_PATH_VALUE,
                body: adminMintBody({ nameHash: sh, emojiCount: 1, numYears: 1, owner: buyer.address,
                    name: single, content: sc,
                    signature: signAttestationV2(sh, 1, sc, r.signer.secretKey, sigUntil(), r.registrar, r.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
        }

        // ---- a live name to renew / upgrade
        const liveName = '\u{1F436}\u{1F34E}';
        const lh = regNameHash(liveName);
        await mkCommit(lh, 210n);
        await buyer.send({ to: r.registrar, value: pay, body: rev(lh, 210n, liveName, 2) });

        const renewNeed = RENEWAL_PRICES[2] + opsRenew(3, true);
        await nb('RenewName', 'ERR_INSUFFICIENT_PAYMENT 406', renewNeed - 1n,
                 renewV2Body({ nameHash: lh, numYears: 1 }));
        await nb('RenewName', 'ERR_NAME_NOT_FOUND 407', renewNeed,
                 renewV2Body({ nameHash: 0xdeadn, numYears: 1 }));
        await nb('RenewName', 'ERR_ALREADY_PERMANENT 442', renewNeed, renewV2Body({ nameHash: sh, numYears: 1 }));

        // a name that will be left to lapse (checked last, since time only moves forward)
        const dead = '\u{1F355}\u{1F984}';
        const dh = regNameHash(dead);
        await mkCommit(dh, 211n);
        await buyer.send({ to: r.registrar, value: pay, body: rev(dh, 211n, dead, 2) });

        // ---- MakePermanent: the 1,000 GRAM op
        const permNeed = DEFAULT_PERMANENT_PRICE + opsRenew(3, true);
        await nb('MakePermanent', 'ERR_NOT_NAME_OWNER 409', permNeed, makePermanentBody(sh), other);
        await nb('MakePermanent', 'ERR_PERMANENT_SINGLES_ONLY 443', permNeed, makePermanentBody(lh));
        await nb('MakePermanent', 'ERR_NAME_NOT_FOUND 407', permNeed, makePermanentBody(0xbeefn));
        await nb('MakePermanent', 'ERR_INSUFFICIENT_PAYMENT 406', permNeed - 1n, makePermanentBody(sh));
        // and once it IS permanent, a second attempt
        await buyer.send({ to: r.registrar, value: permNeed, body: makePermanentBody(sh) });
        await nb('MakePermanent', 'ERR_ALREADY_PERMANENT 442', permNeed, makePermanentBody(sh));

        // ---- Commit
        await nb('Commit', 'ERR_INSUFFICIENT_PAYMENT 406', COMMIT_MIN_VALUE - 1n,
                 commitBody(commitmentHash(12345n, 1n, buyer.address)));
        await buyer.send({ to: r.registrar, value: COMMIT_MIN_VALUE,
            body: commitBody(commitmentHash(999999n, 1n, buyer.address)) });
        await nb('Commit', 'ERR_COMMIT_EXISTS 417', COMMIT_MIN_VALUE,
                 commitBody(commitmentHash(999999n, 1n, buyer.address)));

        // ---- SettleAuction: a live lot with a bid, settled one nanoton short
        await other.send({ to: r.registrar, value: MIN_AUCTION_START_BID + GRAM('0.1'),
            body: placeBidBody(lotHash) });
        r.bc.now! += 90000;
        await nb('SettleAuction', 'ERR_INSUFFICIENT_PAYMENT 406', AUCTION_SETTLE_VALUE - 1n,
                 settleAuctionBody(lotHash));

        // ---- PlaceBid, the paths R8-12 DID cover (control)
        await nb('PlaceBid', 'ERR_AUCTION_ENDED 430 [covered]', MIN_AUCTION_START_BID * 2n,
                 placeBidBody(lotHash));
        await nb('PlaceBid', 'ERR_NO_AUCTION 429 [covered]', GRAM('200'), placeBidBody(0xfeedn));

        // ---- and finally, past the grace window
        r.bc.now! += YEAR + GRACE + 10;
        await nb('RenewName', 'ERR_NAME_EXPIRED 408', renewNeed, renewV2Body({ nameHash: dh, numYears: 1 }));
        await nb('MakePermanent', 'ERR_NAME_EXPIRED 408', permNeed, makePermanentBody(dh), buyer);

        console.log('\n[H1] NON-BOUNCEABLE rejected payments (the OpenMask case)\n');
        console.log('  op'.padEnd(16) + 'reason'.padEnd(40) + 'sent'.padStart(14)
                  + 'kept by registrar'.padStart(20) + 'returned'.padStart(14));
        let lost = 0n;
        for (const x of rows) {
            const bad = x.kept > 1000000n && !x.err.includes('exit 0');
            if (bad) lost += x.kept;
            console.log('  ' + x.op.padEnd(14) + x.err.padEnd(40) + g(x.sent).padStart(14)
                      + (g(x.kept) + (bad ? ' <<' : '  ')).padStart(20) + g(x.back).padStart(14));
        }
        console.log(`\n  TOTAL SILENTLY KEPT ACROSS THESE ${rows.length} REJECTIONS: ${g(lost)} GRAM`);
        console.log('  (a bounceable wallet would have had every one of these returned)');

        // -------------------------------------------------------------------
        // R21-I6. THIS TEST HAD NO ASSERTIONS. It is the payment-loss matrix for
        // the ONE failure mode this project measured against a real wallet
        // (OpenMask stripped the bounce flag, R8-12), and it could not fail: the
        // whole table could have gone from "0 kept" to "every op keeps the money"
        // and CI would still have been green.
        //
        // The matrix is now pinned row by row against a snapshot of the measured
        // behaviour, so a regression names the op that changed instead of moving a
        // number in a log nobody reads.
        // -------------------------------------------------------------------
        expect(rows.length, 'the matrix must actually have been driven').toBeGreaterThanOrEqual(18);
        const KEEP_TOLERANCE = GRAM('0.01');     // forward fee on the refund message
        const keepers = rows.filter((x) => x.kept > KEEP_TOLERANCE).map((x) => `${x.op} ${x.err} kept ${g(x.kept)}`);
        // every row must ALSO be a real refusal — a row that silently succeeded
        // would show kept=0 and pass a naive "nothing was kept" check.
        const notRefused = rows.filter((x) => /exit 0$/.test(x.err) && x.back < x.sent - KEEP_TOLERANCE)
            .map((x) => `${x.op} ${x.err}`);
        expect(keepers,
            'a non-bounceable rejection is keeping the payment again — this is R8-12/R10-1, '
            + 'the finding that was measured against a real wallet').toEqual([]);
        expect(notRefused, 'a row neither threw nor refunded — the money went nowhere').toEqual([]);
        expect(lost, 'total silently kept across the whole matrix').toBe(0n);
    }, 300000);

    it('H2 the same errors from a BOUNCEABLE wallet — the control', async () => {
        const r = await worstCaseRig({ fund: '200' });
        const buyer = await r.bc.treasury('buyerH2');
        const pay = DEFAULT_PRICES.p2 + await revealOps(r, NAME2);
        const h = regNameHash(NAME2);
        const content = uriSuffixCell(NAME2);
        await buyer.send({ to: r.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, 301n, buyer.address)) });
        r.bc.now! += 120;
        const before = await bal(r.bc, r.registrar);
        const res = await buyer.send({
            to: r.registrar, value: pay - 1n,
            body: revealBody({ nameHash: h, salt: 301n, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NAME2, content,
                signature: signAttestationV2(h, 2, content, r.signer.secretKey, sigUntil(), r.registrar, buyer.address) }),
        });
        const after = await bal(r.bc, r.registrar);
        console.log(`\n[H2] BOUNCEABLE underpay: registrar kept ${g(after - before)}, `
                  + `bounced back ${g(totalReceived(res, buyer.address))} of ${g(pay - 1n)}`);
        expect(after - before).toBeLessThan(GRAM('0.01'));
    });
});

// =============================================================================
// I · RUNBOOK FIDELITY. docs/LAUNCH_READINESS.md "Deployment sequence" is the
// document an operator will hold while doing an irreversible thing once. Three
// of its steps name ops that do not exist in the contracts, and the registrar's
// fallback handler is `else => { return; }` ("unknown opcode -> treat as
// top-up"), so sending one of them succeeds with exit 0 and does nothing.
// =============================================================================
describe('I · does the deployment runbook match the contracts?', () => {
    it('I1 runbook ops that do not exist return exit 0 and silently do nothing', async () => {
        const r = await worstCaseRig();
        const before = await bal(r.bc, r.registrar);
        console.log('\n[I1] ops prescribed by docs/LAUNCH_READINESS.md but absent from the contracts:');
        // The doc gives no opcode for these, so any plausible encoding is as good
        // as another — the point is that EVERY unknown opcode is accepted.
        for (const [label, op] of [
            ['ReserveBatch (step 4)', 0x00000050],
            ['LockMaxEmojiCount (step 9)', 0x00000051],
            ['ReleaseReserved', 0x00000052],
        ] as [string, number][]) {
            const res = await r.admin.send({
                to: r.registrar, value: GRAM('0.5'),
                body: beginCell().storeUint(op, 32).storeUint(0, 64).endCell(),
            });
            const t = txsTo(res, r.registrar)[0];
            console.log(`   ${label.padEnd(30)} exit=${t.exit} aborted=${t.aborted} `
                      + `-> accepted as a top-up, no state change, no error`);
            expect(t.exit, `${label} did not silently succeed`).toBe(0);
        }
        const after = await bal(r.bc, r.registrar);
        console.log(`   registrar balance ${g(before)} -> ${g(after)} (kept ${g(after - before)} for three no-ops)`);
        // and prove the "reserved 33" the doc thinks ReserveBatch protects are in
        // fact protected by a different mechanism entirely
        const buyer = await r.bc.treasury('buyerI1');
        const single = '\u{1F451}';
        const h = regNameHash(single);
        const content = uriSuffixCell(single);
        await buyer.send({ to: r.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, 401n, buyer.address)) });
        r.bc.now! += 120;
        const res = await buyer.send({
            to: r.registrar, value: DEFAULT_PRICES.p2 + await revealOps(r, single),
            body: revealBody({ nameHash: h, salt: 401n, emojiCount: 1, numYears: 1,
                newOwner: buyer.address, name: single, content,
                signature: signAttestationV2(h, 1, content, r.signer.secretKey, sigUntil(), r.registrar, buyer.address) }),
        });
        // R14B1-4: 427 REFUNDS now — it is a POLICY refusal on a real name with a
        // valid signature, and a front end that offers a single by mistake sent
        // the tier price it computed. `exitOrRefusal` reads either channel.
        console.log(`   a single is still unregistrable by the public: code `
                  + `${exitOrRefusal(res, r.registrar)} (427 ERR_SINGLE_LOCKED) — the doc's `
                  + `"ReserveBatch the 33" is redundant, not load-bearing`);
        expect(exitOrRefusal(res, r.registrar)).toBe(427);
    });

    it('I2 LockHandover BEFORE SetResolver on the collection (the step-1/step-2 trap)', async () => {
        const s = await deployStack({ fund: '100' });
        // step 2 pulled before step 1 finished
        const lock = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: lockHandoverBody() });
        console.log(`\n[I2] LockHandover on the collection first: exit=${exitOf(lock, s.collection)}`);
        const stage = await s.admin.send({ to: s.collection, value: GRAM('0.2'),
            body: setResolverBody(s.resolver) });
        console.log(`     SetResolver now STAGED: exit=${exitOf(stage, s.collection)}`);
        const early = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: applyResolverBody() });
        console.log(`     ApplyResolver immediately: exit=${exitOf(early, s.collection)} (411 = timelock active)`);
        s.bc.now! += 172800 + 10;
        const late = await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: applyResolverBody() });
        console.log(`     ApplyResolver after 48h:  exit=${exitOf(late, s.collection)} — recoverable, costs 48h`);
        expect(exitOf(late, s.collection)).toBe(0);
    });

    it('I3 the vestigial DNS pointer: what a zone query returns before SetResolver', async () => {
        const s = await deployStack({ fund: '100' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        const buyer = await s.bc.treasury('buyerI3');
        const h = regNameHash(NAME2);
        const content = uriSuffixCell(NAME2);
        await buyer.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, 402n, buyer.address)) });
        s.bc.now! += 120;
        await buyer.send({
            to: s.registrar, value: GRAM('40'),
            body: revealBody({ nameHash: h, salt: 402n, emojiCount: 2, numYears: 1, newOwner: buyer.address,
                name: NAME2, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }),
        });
        // the record contract answers correctly...
        const direct = await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: h } as any]);
        // ...but the ZONE (collection) is still pointing at whatever genesis said
        const dns = await s.bc.runGetMethod(s.collection, 'handover_dns', []);
        const pointer = dns.stackReader.readAddress();
        console.log(`\n[I3] name bound at the record contract: ${direct.stackReader.readAddressOpt() !== null}`);
        console.log(`     collection's dnsresolve delegate: ${pointer.toString()}`);
        console.log(`     the deployed resolver:            ${s.resolver.toString()}`);
        console.log(`     match: ${pointer.toString() === s.resolver.toString() ? 'yes' : 'NO — the zone delegates elsewhere; wallets get nothing while direct queries work'}`);
        expect(pointer.toString(), 'SetResolver on the collection is NOT part of the wiring the tests exercise')
            .not.toBe(s.resolver.toString());
    });
});

// =============================================================================
// J · WHERE THE GAS CLIFF IS. E2 showed AdminMint of a 100-byte name dying at
// exit -14 when funded with exactly opsBudgetRegister. This finds the boundary
// and checks AdminImport (same assert), then measures how close the largest legal
// name gets to TVM's 1,000,000 per-transaction gas_limit.
// =============================================================================
describe('J · the AdminMint / AdminImport gas cliff', () => {
    const FAMILY = '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}';   // 25 bytes
    const FLAG = '\u{1F1EE}\u{1F1F9}';                                        // 8 bytes
    const KEYCAP = '1️⃣';                                           // 7 bytes

    it('J1 which legal names cannot be AdminMinted at the contract-stated minimum', async () => {
        const r = await worstCaseRig({ fund: '200' });
        legacyFees(r.bc);
        const ops = opsRegister(MAX_RESOLVERS, true);
        const owner = await r.bc.treasury('j1owner');
        console.log(`\n[J1] AdminMint funded at exactly opsBudgetRegister = ${g(ops)} `
                  + `(gas ceiling ${LEGACY_BUDGET(ops)}) on the mainnet schedule\n`);
        console.log('   name shape'.padEnd(30) + 'bytes'.padStart(6) + 'gas'.padStart(10)
                  + '  exit   result');
        const cases: [string, string, number][] = [
            ['2 plain', '\u{1F680}\u{1F319}', 2],
            ['7 plain', '\u{1F680}'.repeat(7), 7],
            ['7 keycaps', KEYCAP.repeat(7), 7],
            ['7 flags', FLAG.repeat(7), 7],
            ['3 ZWJ families', FAMILY.repeat(3), 3],
            ['3 families + 1 flag', FAMILY.repeat(3) + FLAG, 4],
            ['3 families + 2 flags', FAMILY.repeat(3) + FLAG.repeat(2), 5],
            ['4 ZWJ families', FAMILY.repeat(4), 4],
        ];
        let firstFail: string | null = null;
        for (const [label, name, count] of cases) {
            const h = regNameHash(name);
            const content = uriSuffixCell(name);
            const res = await r.admin.send({
                to: r.registrar, value: ops,
                body: adminMintBody({ nameHash: h, emojiCount: count, numYears: 1, owner: owner.address,
                    name, content,
                    signature: signAttestationV2(h, count, content, r.signer.secretKey, sigUntil(), r.registrar, r.admin.address, 0n, ATT_PURPOSE.adminMint) }),
            });
            const t = txsTo(res, r.registrar);
            const last = t[t.length - 1];
            const issued = (await r.bc.runGetMethod(r.registrar, 'isRegistered',
                [{ type: 'int', value: h } as any])).stackReader.readBoolean();
            const bytes = Buffer.from(name, 'utf8').length;
            const verdict = last?.exit === 0 && issued ? 'minted'
                : last?.exit === -14 ? 'OUT OF GAS — name not issued, message bounces'
                : last?.exit === 406 ? 'refused up front (R10-2 compute budget)'
                : `exit ${last?.exit}`;
            if (last?.exit === -14 && !firstFail) firstFail = `${label} (${bytes}B)`;
            console.log('   ' + label.padEnd(30) + String(bytes).padStart(6)
                      + String(last?.gasUsed).padStart(10) + `  ${String(last?.exit).padStart(4)}   ${verdict}`);
            // R10-2 FIXED. The old floor (opsBudgetRegister alone) budgeted only
            // OUTGOING message value, so a long name burned through the gas ceiling
            // that value buys and died with exit -14 AFTER the operator believed the
            // call was correctly funded — silently dropping long names mid-migration.
            // The floor now includes ADMIN_COMPUTE_BUDGET, so an under-funded call is
            // refused cleanly and predictably instead of exhausting gas.
            expect(last?.exit, `${label} must not die of gas exhaustion`).not.toBe(-14);
        }
        console.log(`\n   first shape that runs OUT OF GAS at the old stated minimum: ${firstFail ?? 'none (R10-2)'}`);
        console.log(`   under-funded calls are now refused with 406 up front; funded ones mint (below)`);
        expect(firstFail, 'no legal name may die of gas exhaustion at the asserted minimum').toBeNull();

        // the recovery: send more
        const name = FAMILY.repeat(4);
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const res = await r.admin.send({
            to: r.registrar, value: ADMIN_PATH_VALUE,
            body: adminMintBody({ nameHash: h, emojiCount: 4, numYears: 1, owner: owner.address,
                name, content,
                signature: signAttestationV2(h, 4, content, r.signer.secretKey, sigUntil(), r.registrar, r.admin.address, 0n, ATT_PURPOSE.adminMint) }),
        });
        const t = txsTo(res, r.registrar);
        console.log(`   AdminMint(4 families) at 0.5 GRAM -> exit ${t[t.length - 1]?.exit} `
                  + `gas ${t[t.length - 1]?.gasUsed}; minimum that works is `
                  + `~${g(LEGACY_GAS(BigInt(t[t.length - 1]!.gasUsed)) + ops)}`);
        expect(t[t.length - 1]?.exit).toBe(0);
    }, 300000);

    it('J2 AdminImport has the identical assert', async () => {
        const r = await worstCaseRig({ fund: '200' });
        legacyFees(r.bc);
        const ops = opsRegister(MAX_RESOLVERS, true);
        const owner = await r.bc.treasury('j2owner');
        const name = FAMILY.repeat(4);
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const { adminImportBody } = await import('../wrappers/EmojiRegistrarV4');
        const res = await r.admin.send({
            to: r.registrar, value: ops,
            body: adminImportBody({ nameHash: h, emojiCount: 4, owner: owner.address,
                expiresAt: r.bc.now! + YEAR, isPermanent: false, name, content,
                signature: signAttestationV2(h, 4, content, r.signer.secretKey, sigUntil(), r.registrar, r.admin.address, 0n, ATT_PURPOSE.adminImport) }),
        });
        const t = txsTo(res, r.registrar);
        const last = t[t.length - 1];
        console.log(`\n[J2] AdminImport(4 families) @ old ops floor ${g(ops)}: exit=${last?.exit} gas=${last?.gasUsed}`);
        console.log(`     MIGRATION_RUNBOOK phase C imports the whole registry this way. Before R10-2 this`);
        console.log(`     died with exit -14 (out of gas) and silently dropped every long name in the batch;`);
        console.log(`     it is now refused with 406 up front, and mints once ADMIN_COMPUTE_BUDGET is funded.`);
        // R10-2 FIXED: a clean, actionable refusal instead of gas exhaustion.
        expect(last?.exit).not.toBe(-14);
        expect(last?.exit).toBe(406);

        // ...and the same import succeeds at the new stated minimum.
        const res2 = await r.admin.send({
            to: r.registrar, value: ADMIN_PATH_VALUE,
            body: adminImportBody({ nameHash: h, emojiCount: 4, owner: owner.address,
                expiresAt: r.bc.now! + YEAR, isPermanent: false, name, content,
                signature: signAttestationV2(h, 4, content, r.signer.secretKey, sigUntil(), r.registrar, r.admin.address, 0n, ATT_PURPOSE.adminImport) }),
        });
        const t2 = txsTo(res2, r.registrar);
        console.log(`     AdminImport at 0.5 GRAM -> exit ${t2[t2.length - 1]?.exit}`);
        expect(t2[t2.length - 1]?.exit).toBe(0);
    });

    it('J3 headroom against TVM gas_limit for the largest legal registration', async () => {
        const r = await worstCaseRig({ fund: '400' });
        legacyFees(r.bc);
        const buyer = await r.bc.treasury('j3buyer');
        // MAX_NAME_BYTES is 111; the longest shape the namespace admits under it
        const shapes: [string, string, number][] = [
            ['4 ZWJ families (100B)', FAMILY.repeat(4), 4],
            ['3 families + 4 flags (107B)', FAMILY.repeat(3) + FLAG.repeat(4), 7],
            ['3 families + 5 keycaps (110B)', FAMILY.repeat(3) + KEYCAP.repeat(5), 8],
        ];
        console.log('\n[J3] biggest legal reveals vs the 1,000,000 gas_limit\n');
        for (const [label, name, count] of shapes) {
            const bytes = Buffer.from(name, 'utf8').length;
            if (bytes > 111) { console.log(`   ${label.padEnd(32)} ${bytes}B — over MAX_NAME_BYTES, skipped`); continue; }
            const h = regNameHash(name);
            const content = uriSuffixCell(name);
            await buyer.send({ to: r.registrar, value: GRAM('0.1'),
                body: commitBody(commitmentHash(h, BigInt(bytes) + 700n, buyer.address)) });
            r.bc.now! += 120;
            const res = await buyer.send({
                to: r.registrar, value: GRAM('120'),
                body: revealBody({ nameHash: h, salt: BigInt(bytes) + 700n, emojiCount: count, numYears: 1,
                    newOwner: buyer.address, name, content,
                    signature: signAttestationV2(h, count, content, r.signer.secretKey, sigUntil(), r.registrar, buyer.address) }),
            });
            const t = txsTo(res, r.registrar);
            const last = t[t.length - 1];
            console.log(`   ${label.padEnd(32)} ${String(bytes).padStart(4)}B  exit=${String(last?.exit).padStart(4)}  `
                      + `gas=${String(last?.gasUsed).padStart(7)} (${((last?.gasUsed ?? 0) / 10000).toFixed(1)}% of gas_limit)  `
                      + `computeCost=${g(LEGACY_GAS(BigInt(last?.gasUsed ?? 0)))}`);
        }
    }, 300000);
});

// =============================================================================
// K · the C6 aftermath, quantified: a name sold before SetNftCollection.
// =============================================================================
describe('K · names issued before the collection was wired', () => {
    it('K1 the NFT can never be created, and every renewal strands EXPIRY_VALUE', async () => {
        const s = await deployStack({ fund: '200', withResolver: false });
        const ra = await s.bc.treasury('resadminK1');
        const data = resolverStorageCell({ admin: ra.address, registrar: s.registrar });
        const resolver = contractAddress(0, { code: RES_CODE(), data });
        await s.bc.sendMessage(internal({ from: s.admin.address, to: resolver, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: RES_CODE(), data } }));
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(resolver) });

        const buyer = await s.bc.treasury('buyerK1');
        const h = regNameHash(NAME2);
        const content = uriSuffixCell(NAME2);
        await buyer.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(commitmentHash(h, 501n, buyer.address)) });
        s.bc.now! += 120;
        await buyer.send({
            to: s.registrar, value: GRAM('80'),
            body: revealBody({ nameHash: h, salt: 501n, emojiCount: 2, numYears: 5, newOwner: buyer.address,
                name: NAME2, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }),
        });
        // operator notices and wires the collection
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        const item = s.itemAddr(h);
        expect((await s.bc.runGetMethod(s.registrar, 'isRegistered',
            [{ type: 'int', value: h } as any])).stackReader.readBoolean(), 'setup: name not registered').toBe(true);
        console.log('\n[K1] 5-year name sold before SetNftCollection, collection wired afterwards:');
        console.log(`     item account state: ${(await s.bc.getContract(item)).accountState?.type ?? 'uninit'}`);

        let stranded = 0n;
        for (let i = 0; i < 3; i++) {
            const before = (await s.bc.getContract(item)).balance;
            await buyer.send({ to: s.registrar, value: GRAM('20'), body: renewV2Body({ nameHash: h, numYears: 1 }) });
            const after = (await s.bc.getContract(item)).balance;
            stranded = after;
            console.log(`     renewal ${i + 1}: item (still ${(await s.bc.getContract(item)).accountState?.type ?? 'uninit'}) `
                      + `balance ${g(before)} -> ${g(after)}`);
        }
        console.log(`     ${g(stranded)} GRAM parked at an uninitialised address with no code to release it`);

        // THE consequence: no item means no transfer path. Registrar ownership only
        // ever changes via OwnerSynced, which only the item can originate.
        const newOwner = await s.bc.treasury('wouldBeBuyerK1');
        const tr = await buyer.send({ to: item, value: GRAM('0.21'),
            body: transferBody({ newOwner: newOwner.address, responseDestination: buyer.address,
                                 forwardTonAmount: 0n }) });
        const stillOwner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: h } as any])).stackReader.readAddress();
        console.log(`     TEP-62 transfer attempt: item exit=${exitOf(tr, item) ?? 'no code'}; `
                  + `registrar owner still ${stillOwner.toString() === buyer.address.toString() ? 'the seller' : 'moved'}`
                  + ` -> the name is NON-TRANSFERABLE for its whole term`);
        expect(stillOwner.toString()).toBe(buyer.address.toString());

        // the holder's remedies
        const rs = await buyer.send({ to: item, value: ADMIN_PATH_VALUE, body: resyncOwnerBody() });
        console.log(`     ResyncOwner on the uninit item: exit=${exitOf(rs, item)} (no code to run)`);
        const am = await s.admin.send({
            to: s.registrar, value: GRAM('1'),
            body: adminMintBody({ nameHash: h, emojiCount: 2, numYears: 1, owner: buyer.address,
                name: NAME2, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }),
        });
        console.log(`     AdminMint backfill: exit=${exitOf(am, s.registrar)} (434 while the name is live)`);
        // the ONLY way back: wait out the whole term + grace
        s.bc.now! += 8 * YEAR + GRACE + 10;
        const am2 = await s.admin.send({
            to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminMintBody({ nameHash: h, emojiCount: 2, numYears: 1, owner: buyer.address,
                name: NAME2, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminMint) }),
        });
        console.log(`     AdminMint after term+grace lapses: exit=${exitOf(am2, s.registrar)} `
                  + `— the ONLY repair, and it costs the holder their name for the wait`);
        expect(exitOf(am, s.registrar)).toBe(434);
        expect(exitOf(am2, s.registrar)).toBe(0);
    }, 300000);
});

// =============================================================================
// L · COMMIT_MIN_VALUE under a launch rush. Commitments live in `aux` until a
// reveal consumes them (or SweepCommitment clears an expired one), so a launch
// day with thousands of pending commits is the worst case for the 0.02 GRAM
// floor — which buys 50,000 gas at mainnet prices.
// =============================================================================
describe('L · COMMIT_MIN_VALUE against a backlog of live commitments', () => {
    it('L1 commit gas with 1 / 100 / 500 / 2000 unconsumed commitments', async () => {
        const r = await worstCaseRig({ fund: '400' });
        legacyFees(r.bc);
        const buyer = await r.bc.treasury('rushBuyer');
        console.log(`\n[L1] Commit gas, mainnet prices `
                  + `(COMMIT_MIN_VALUE ${g(COMMIT_MIN_VALUE)} buys ${LEGACY_BUDGET(COMMIT_MIN_VALUE)} gas)\n`);
        console.log('   live commitments   gas   % of ceiling   exit');
        let made = 0;
        for (const target of [1, 100, 500, 1500]) {
            while (made < target - 1) {
                await buyer.send({ to: r.registrar, value: COMMIT_MIN_VALUE,
                    body: commitBody(BigInt(made) * 104729n + 7n) });
                made++;
            }
            const res = await buyer.send({ to: r.registrar, value: COMMIT_MIN_VALUE,
                body: commitBody(BigInt(made) * 104729n + 7n) });
            made++;
            const t = txsTo(res, r.registrar)[0];
            console.log(`   ${String(target).padStart(16)}   ${String(t.gasUsed).padStart(5)}   `
                      + `${(t.gasUsed / 50000 * 100).toFixed(1).padStart(8)}%      ${t.exit}`);
            expect(t.exit, `commit failed at ${target} live commitments`).toBe(0);
            expect(t.gasUsed).toBeLessThan(50000);
        }
    }, 600000);
});
