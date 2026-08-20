/**
 * R26DressRehearsal.spec.ts — THE FULL DRESS REHEARSAL, AGAINST THE R26 BUILD.
 *
 * =============================================================================
 * WHY THIS FILE EXISTS
 * =============================================================================
 * R25's confidence rested on a MyLocalTon private-network rehearsal: a real
 * node, a real deploy, real wiring, a real registration, a real DNS walk,
 * transfers, records, revenue, renewals and a live auction settle. Every number
 * in claude/r25-localnet-rehearsal-results.md came off that run.
 *
 * THAT RUN WAS AGAINST THE R25 BYTECODE. R26 moved two code hashes:
 *
 *     emoji_registrar_v4   EB32B1E63089E2BA  ->  B14FE09011DBA7E4
 *     emoji_nft_item       6BDFC95F0726B9FB  ->  61C10A364B38EF07
 *
 * The collection's CODE did not move, but its genesis storage carries the
 * registrar address, so the collection ADDRESS moved — and every item address
 * derives from the collection address. **Every address in the system moved.**
 * A rehearsal transcript for the R25 deployment describes a deployment that no
 * longer exists.
 *
 * A real node is not reachable from this container. This file is the
 * substitute: THE SAME JOURNEY, IN @ton/sandbox, ON THE R26 BUILD, AT THE
 * MAINNET FEE SCHEDULE. It follows the sequence of docs/LOCALNET_STEPS.md,
 * docs/LOCALNET_RUN_R16.md and docs/LOCALNET_DRESS_REHEARSAL.md §10 so it is a
 * faithful stand-in rather than a differently-shaped unit suite, and it prints
 * a transcript an operator can read against the real one.
 *
 * -----------------------------------------------------------------------------
 * WHAT THIS DOES **NOT** REPLACE — read this before quoting it as evidence
 * -----------------------------------------------------------------------------
 *   x  A REAL NODE'S MESSAGE ROUTING. @ton/sandbox executes transactions
 *      depth-first and synchronously. There is no shard, no queue, no
 *      reordering, no delivery delay. F-12's sync-nonce defence exists for a
 *      reorder this harness cannot produce (docs/LOCALNET_DRESS_REHEARSAL.md
 *      §11, "Shard reordering (P4)").
 *   x  VALIDATORS. No external messages, no wallet signatures, no v4 seqno, no
 *      collation. Every send here is an internal message from a treasury; a
 *      real deploy is an external message signed by a wallet holding a
 *      mnemonic.
 *   x  STORAGE-FEE ACCRUAL OVER TIME. `bc.now` is moved by assignment; the
 *      executor does not charge rent for the elapsed seconds. Every
 *      "does this account stay solvent for ten years" claim in this repo comes
 *      from scripts/p2-rent-freeze.ts and the R22/R23 rent model, NOT from here.
 *   x  THE HTTP API LAYER. tonapi, toncenter, the signer service, Vercel's
 *      metadata pipeline and Tonkeeper's resolver are all off-chain and all
 *      untouched. The chain answering correctly does not prove a wallet asks.
 *
 * WHAT IT DOES EXERCISE, and this is the whole point: THE ACTUAL COMPILED R26
 * BYTECODE, end to end, every contract, in the order the runbook performs them,
 * with every constant read off a chain getter or a shipped wrapper rather than
 * mirrored into this file.
 *
 * -----------------------------------------------------------------------------
 * FEE SCHEDULE
 * -----------------------------------------------------------------------------
 * The whole journey runs at `MAINNET_LIVE` — params 21/25 as fetched from
 * mainnet on 2026-08-13 (tests/_chainfees.ts, docs/config-baseline.txt), i.e.
 * 66.6667 nanoton/gas. The critical VALUE FLOORS are re-run against
 * `MAINNET_LEGACY_6X`, the pessimistic row mainnet ran until 2026-04-29,
 * because the contracts are immutable and a config vote can put it back.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Address, Cell, beginCell } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';

import {
    deployStack, wireCollection, registerOps, stateBudget, attest, sigUntil,
    exitOf, exitOrRefusal, rejectionReason, totalReceived, regNameHash,
    uriSuffixCell, GRAM, YEAR, ADMIN_PATH_VALUE, ATT_PURPOSE, Stack,
    REG_CODE, COL_CODE, ITEM_CODE, RES_CODE,
} from './_fixture';
import {
    applyFeeSchedule, scheduleMismatches, MAINNET_LIVE, MAINNET_LEGACY_6X,
    nanotonPerGas, maxTxGasPrice, fwdCost, gm, FeeSchedule,
} from './_chainfees';
import {
    commitBody, commitmentHash, revealBody, renewV2Body, setNftCollectionBody,
    setNormalizationPolicyBody, startAuctionBody, placeBidBody, settleAuctionBody,
    withdrawFeesBody, adoptItemBody, ADOPT_ITEM_MIN_VALUE, verifyAttestation,
    DEFAULT_AUCTION_DURATION, MIN_AUCTION_START_BID,
} from '../wrappers/EmojiRegistrarV4';
import {
    announceMinterBody, setResolverBody, itemSetRecordBody, transferBody,
    readNftData, readNameData, ErrItem,
} from '../wrappers/EmojiNft';
import { CATEGORY_WALLET, walletRecordCell, parseWalletRecord } from '../wrappers/EmojiResolverV2';
import { policyHash } from '../wrappers/normalization';
import { askDns } from '../scripts/preflightCore';
import { QueryShape, expectedRouterBits, DNS_SMC_ADDRESS_TAG, DNS_NEXT_RESOLVER_TAG } from '../scripts/deployPlan';

// ===========================================================================
// THE BUILD THIS REHEARSAL IS FOR. Not a mirror of a constant — a claim about
// the artifacts in build/, which is exactly what an operator must re-check
// before a mainnet deploy (`npm run verify:hashes`).
// ===========================================================================
const R26_HASHES = {
    emoji_registrar_v4: '429B0BC5A0DABB93',
    emoji_nft_collection: '5906AEC77F285718',
    emoji_nft_item: 'AA2B986243C3679A',
    emoji_resolver_v2: 'F361D2B140F00C86',
} as const;
/**
 * Builds this rehearsal has ALREADY been re-pinned past. None may match today —
 * that is the point of the assertion, and the list only grows. R25 is the build
 * the original localnet run used; R26 is the build the rehearsal was written
 * against; R31 (the four above) is current.
 */
const R25_HASHES = {
    emoji_registrar_v4: 'EB32B1E63089E2BA',
    emoji_nft_item: '6BDFC95F0726B9FB',
    // R26 — superseded by R31 (R30-1/R30-2 registrar, R31-1/2/3 the rest)
    emoji_registrar_v4_r26: 'B14FE09011DBA7E4',
    emoji_nft_collection_r26: '650EAADF5DFC425A',
    emoji_nft_item_r26: '61C10A364B38EF07',
    emoji_resolver_v2_r26: '5313741FF4CCE412',
} as const;

const NAME = '\u{1F680}\u{1F319}';          // 🚀🌙 — the runbook's name, 2 emoji
const NAME_UNITS = 2;
const SINGLE = '\u{1F984}';                 // 🦄 — a single, so it is auction-only
const CONTROL = '\u{1F41F}\u{1F420}';       // 🐟🐠 — the negative-control name
const INTERLEAVE = '\u{1F41B}\u{1F41C}';    // 🐛🐜 — for the stage/confirm race

const short = (c: Cell) => c.hash().toString('hex').slice(0, 16).toUpperCase();
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
const g = gm;                                // GRAM, 9dp
const log = (s: string) => console.log('  ' + s);

// ===========================================================================
// THE RIG — the sandbox equivalent of `npx tsx scripts/deploy-localnet.ts`.
// ===========================================================================
interface Rig extends Stack {
    buyer: SandboxContract<TreasuryContract>;
    bob: SandboxContract<TreasuryContract>;
    carol: SandboxContract<TreasuryContract>;
    settler: SandboxContract<TreasuryContract>;
    sched: FeeSchedule;
}

/**
 * Deploy + wire, in the order scripts/deployPlan.ts emits and
 * scripts/deploy-localnet.ts sends:
 *
 *   1  deploy registrar        (its storage names nftCollection = null)
 *   2  deploy collection       (its storage names the registrar as minter)
 *   3  SetNftCollection  -> registrar    R24-4: STAGES the pointer
 *   4  AnnounceMinter    -> collection   R24-4: the collection ACKNOWLEDGES,
 *                                        relaying ConfirmNftCollection
 *   5  SetResolver       -> collection   points collection_resolver() at itself
 *
 * `withResolver: false` because the plan ships ZERO resolvers and never runs
 * AddResolver (preflight D-1 is FAIL-severity on a non-zero resolver count).
 */
async function rig(o: { sched?: FeeSchedule; fund?: string; wire?: boolean } = {}): Promise<Rig> {
    const sched = o.sched ?? MAINNET_LIVE;
    const s = await deployStack({ withResolver: false, fund: o.fund ?? '50' });
    applyFeeSchedule(s.bc, sched);
    if (o.wire !== false) {
        await wireCollection(s);
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(s.collection) });
    }
    return {
        ...s, sched,
        buyer: await s.bc.treasury('buyer'),
        bob: await s.bc.treasury('bob'),
        carol: await s.bc.treasury('carol'),
        settler: await s.bc.treasury('settler'),
    };
}

/** Publish the ruleset the signer is authorised to apply, and read it back. */
async function publishPolicy(r: Rig): Promise<bigint> {
    await r.admin.send({ to: r.registrar, value: GRAM('0.05'),
        body: setNormalizationPolicyBody(policyHash()) });
    return (await getTuple(r.bc, r.registrar, 'normalizationPolicy')).readBigNumber();
}

async function getTuple(bc: Blockchain, at: Address, method: string, args: bigint[] = []) {
    const r = await bc.runGetMethod(at, method,
        args.map(v => ({ type: 'int', value: v } as any)));
    return r.stackReader;
}
const getInt = async (bc: Blockchain, at: Address, m: string, a: bigint[] = []) =>
    (await getTuple(bc, at, m, a)).readBigNumber();
const getAddrOpt = async (bc: Blockchain, at: Address, m: string, a: bigint[] = []) =>
    (await getTuple(bc, at, m, a)).readAddressOpt();

/**
 * A full commit -> reveal, funded the way a front end must fund it:
 * `priceRegister(units, years)` from the chain plus `registerOpsBudget(bytes)`
 * from the chain. Nothing here is mirrored from a contract constant (R13-1).
 */
async function register(r: Rig, o: {
    name: string; units: number; years?: number; buyer?: SandboxContract<TreasuryContract>;
    policy?: bigint; salt?: bigint; extra?: bigint; bounce?: boolean; value?: bigint;
}) {
    const buyer = o.buyer ?? r.buyer;
    const years = o.years ?? 1;
    const nameHash = regNameHash(o.name);
    const salt = o.salt ?? 0xd0f1n;
    const content = uriSuffixCell(o.name);
    const price = await getInt(r.bc, r.registrar, 'priceRegister',
        [BigInt(o.units), BigInt(years)]);
    const ops = await registerOps(r.bc, r.registrar, o.name);
    const value = o.value ?? price + ops + (o.extra ?? 0n);

    const commit = await buyer.send({ to: r.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)), bounce: o.bounce });
    r.bc.now! += 120;                      // past DEFAULT_COMMIT_MIN_DELAY (60s)
    const reveal = await buyer.send({ to: r.registrar, value,
        bounce: o.bounce,
        body: revealBody({
            nameHash, salt, emojiCount: o.units, numYears: years,
            newOwner: buyer.address, name: o.name, content,
            sigValidUntil: sigUntil(r.bc),
            signature: attest(nameHash, o.units, content, r.signer.secretKey,
                              sigUntil(r.bc), r.registrar, buyer.address,
                              o.policy ?? 0n),
        }) });
    return { nameHash, item: r.itemAddr(nameHash), price, ops, value, commit, reveal, content };
}

/** Total gas+fwd+storage fees burned across a result — the "what did it cost" line. */
function txFees(res: { transactions: any[] }): bigint {
    return res.transactions.reduce((s: bigint, t: any) => s + (t.totalFees?.coins ?? 0n), 0n);
}

// ###########################################################################
// P0 · THE BUILD, AND THE CHAIN IT IS BEING REHEARSED ON
// ###########################################################################
describe('P0 · the build under test, and the fee schedule it is measured at', () => {
    it('build/ carries the R26 hashes, and they are NOT the R25 ones', () => {
        const got = {
            emoji_registrar_v4: short(REG_CODE()),
            emoji_nft_collection: short(COL_CODE()),
            emoji_nft_item: short(ITEM_CODE()),
            emoji_resolver_v2: short(RES_CODE()),
        };
        for (const [k, v] of Object.entries(got)) {
            const moved = (R25_HASHES as any)[k] !== undefined && (R25_HASHES as any)[k] !== v;
            log(`${k.padEnd(22)} ${v}${moved ? `   (R25 was ${(R25_HASHES as any)[k]} — MOVED)` : ''}`);
        }
        expect(got).toEqual(R26_HASHES);
        expect(got.emoji_registrar_v4).not.toBe(R25_HASHES.emoji_registrar_v4);
        expect(got.emoji_nft_item).not.toBe(R25_HASHES.emoji_nft_item);
    });

    it('the sandbox zerostate IS mainnet live, and stays so after applyFeeSchedule', async () => {
        const bc = await Blockchain.create();
        const before = scheduleMismatches(bc, MAINNET_LIVE);
        applyFeeSchedule(bc, MAINNET_LIVE);
        const after = scheduleMismatches(bc, MAINNET_LIVE);
        log(`zerostate vs MAINNET_LIVE  : ${before.length} mismatches (R23: must be 0)`);
        log(`after applyFeeSchedule     : ${after.length} mismatches`);
        log(`live   ${nanotonPerGas(MAINNET_LIVE).toFixed(4)} nanoton/gas   `
            + `max_tx_gas_price ${g(maxTxGasPrice(MAINNET_LIVE))}`);
        log(`legacy ${nanotonPerGas(MAINNET_LEGACY_6X).toFixed(4)} nanoton/gas   `
            + `max_tx_gas_price ${g(maxTxGasPrice(MAINNET_LEGACY_6X))}   `
            + `(${(nanotonPerGas(MAINNET_LEGACY_6X) / nanotonPerGas(MAINNET_LIVE)).toFixed(1)}x)`);
        expect(before).toEqual([]);
        expect(after).toEqual([]);
    }, 120_000);

    it('applying MAINNET_LEGACY_6X really changes param 21/25 (so the pessimistic legs mean something)', async () => {
        const bc = await Blockchain.create();
        applyFeeSchedule(bc, MAINNET_LEGACY_6X);
        expect(scheduleMismatches(bc, MAINNET_LEGACY_6X)).toEqual([]);
        expect(scheduleMismatches(bc, MAINNET_LIVE).length).toBeGreaterThan(0);
        log(`legacy row installed; ${scheduleMismatches(bc, MAINNET_LIVE).length} fields differ from live`);
    }, 120_000);
});

// ###########################################################################
// THE REHEARSAL PROPER — one chain, one journey, in runbook order.
// ###########################################################################
let R: Rig;
let PUBLISHED_POLICY = 0n;
let MAIN: Awaited<ReturnType<typeof register>>;
let HAMMER = 0n;
let AUCTION_EXPIRY = 0;

describe('the R26 dress rehearsal — one chain, the whole journey', () => {
    beforeAll(async () => {
        R = await rig({ sched: MAINNET_LIVE, wire: false });
    }, 300_000);

    // =======================================================================
    // P1 · DEPLOY AND WIRE
    // =======================================================================
    it('P1a · both halves of the R24-4 handshake land, and only then does the registrar mint', async () => {
        expect(await getAddrOpt(R.bc, R.registrar, 'nftCollection')).toBeNull();
        expect(await getAddrOpt(R.bc, R.registrar, 'pendingNftCollection')).toBeNull();

        // step 3 — SetNftCollection STAGES
        const stage = await R.admin.send({ to: R.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(R.collection) });
        expect(exitOf(stage, R.registrar)).toBe(0);
        const pending = await getAddrOpt(R.bc, R.registrar, 'pendingNftCollection');
        expect(pending!.toString()).toBe(R.collection.toString());
        expect(await getAddrOpt(R.bc, R.registrar, 'nftCollection')).toBeNull();

        // step 4 — AnnounceMinter makes the COLLECTION relay ConfirmNftCollection
        const confirm = await R.admin.send({ to: R.collection, value: GRAM('0.2'),
            body: announceMinterBody() });
        expect(exitOf(confirm, R.collection)).toBe(0);
        expect(exitOf(confirm, R.registrar)).toBe(0);
        const live = await getAddrOpt(R.bc, R.registrar, 'nftCollection');
        expect(live!.toString()).toBe(R.collection.toString());
        expect(await getAddrOpt(R.bc, R.registrar, 'pendingNftCollection')).toBeNull();

        // step 5 — SetResolver, so collection_resolver() publishes the truth
        await R.admin.send({ to: R.collection, value: GRAM('0.2'), body: setResolverBody(R.collection) });
        const cr = await getTuple(R.bc, R.collection, 'collection_resolver');
        expect(cr.readAddress().toString()).toBe(R.collection.toString());

        log(`registrar   ${eq(R.registrar)}`);
        log(`collection  ${eq(R.collection)}`);
        log(`stage   -> pendingNftCollection ${eq(pending!)}   nftCollection null`);
        log(`confirm -> nftCollection        ${eq(live!)}      pending cleared`);
        log(`SetResolver -> collection_resolver() = the collection itself`);
        log(`resolverCount() = ${await getInt(R.bc, R.registrar, 'resolverCount')} (D-1 requires 0)`);
        expect(await getInt(R.bc, R.registrar, 'resolverCount')).toBe(0n);
    }, 300_000);

    it('P1b · a registration INTERLEAVED between stage and confirm does not brick the wiring', async () => {
        // Own throwaway chain: this deliberately produces a name with no NFT,
        // which is precisely the state the rehearsal chain must not carry.
        const t = await rig({ wire: false });
        await t.admin.send({ to: t.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(t.collection) });

        const reg = await register(t, { name: INTERLEAVE, units: 2 });
        expect(exitOrRefusal(reg.reveal, t.registrar)).toBe(0);
        expect(await getInt(t.bc, t.registrar, 'totalNames')).toBe(1n);
        const shell = await t.bc.getContract(reg.item);
        expect(shell.accountState?.type).not.toBe('active');   // nothing minted

        // The R24-4 promotion gate is `nftCollection == null || totalNames == 0`,
        // so a live registry does NOT block the FIRST wiring. Confirm still lands.
        const confirm = await t.admin.send({ to: t.collection, value: GRAM('0.2'), body: announceMinterBody() });
        expect(exitOf(confirm, t.registrar)).toBe(0);
        expect((await getAddrOpt(t.bc, t.registrar, 'nftCollection'))!.toString())
            .toBe(t.collection.toString());

        // and the orphaned name is repairable by the permissionless AdoptItem
        const heal = await t.buyer.send({ to: t.registrar, value: ADOPT_ITEM_MIN_VALUE + GRAM('0.2'),
            body: adoptItemBody(reg.nameHash) });
        expect(exitOrRefusal(heal, t.registrar)).toBe(0);
        const healed = await t.bc.getContract(reg.item);
        expect(healed.accountState?.type).toBe('active');

        log(`stage -> register -> confirm : totalNames=1, nftCollection wired anyway`);
        log(`orphan item ${eq(reg.item)} minted nothing, then AdoptItem healed it`);
        log(`  item state after AdoptItem : ${healed.accountState?.type}, balance ${g(healed.balance)}`);
    }, 300_000);

    // =======================================================================
    // P2 · PUBLISH THE NORMALIZATION POLICY
    // =======================================================================
    it('P2 · SetNormalizationPolicy publishes policyHash(), the 0 sentinel is refused 466', async () => {
        const [before, lockedBefore] = [
            await getInt(R.bc, R.registrar, 'normalizationPolicy'), false];
        expect(before).toBe(0n);

        // the sentinel — R17-27, refused one op earlier than R14B1-11's lock guard
        const zero = await R.admin.send({ to: R.registrar, value: GRAM('0.05'),
            body: setNormalizationPolicyBody(0n) });
        expect(exitOf(zero, R.registrar)).toBe(466);
        expect(await getInt(R.bc, R.registrar, 'normalizationPolicy')).toBe(0n);

        PUBLISHED_POLICY = await publishPolicy(R);
        const st = await getTuple(R.bc, R.registrar, 'normalizationPolicy');
        const onChain = st.readBigNumber();
        const locked = st.readBoolean();

        log(`wrappers/normalization.policyHash() 0x${policyHash().toString(16)}`);
        log(`normalizationPolicy() on chain      0x${onChain.toString(16)}`);
        log(`SetNormalizationPolicy(0)           exit ${exitOf(zero, R.registrar)} (466 ERR_BAD_POLICY_HASH)`);
        log(`policyLocked                        ${locked}  (launch pulls the lock LAST — R16 phase 6 C5)`);
        expect(onChain).toBe(policyHash());
        expect(PUBLISHED_POLICY).toBe(policyHash());
        expect(locked).toBe(false);
        expect(lockedBefore).toBe(false);

        // R25-L8's OTHER half: the PRE-SPEND check must agree with the chain.
        // `verifyAttestation` takes `policyHash` as a required field precisely so a
        // caller who omitted it when signing cannot be told "looks fine" here and
        // then answered 402 on chain. Both directions, against the key the chain
        // publishes rather than the one this file happens to hold.
        const chainKey = await getInt(R.bc, R.registrar, 'signerKey');
        const keyBuf = Buffer.from(chainKey.toString(16).padStart(64, '0'), 'hex');
        expect(keyBuf.equals(R.signer.publicKey)).toBe(true);

        const nh = regNameHash(NAME), content = uriSuffixCell(NAME);
        const until = sigUntil(R.bc);
        const sig = attest(nh, NAME_UNITS, content, R.signer.secretKey, until,
                           R.registrar, R.buyer.address, onChain);
        const base = { nameHash: nh, emojiCount: NAME_UNITS, content, sigValidUntil: until,
                       registrar: R.registrar, boundSender: R.buyer.address,
                       signature: sig, signerPublicKey: keyBuf };
        const withPolicy = verifyAttestation({ ...base, policyHash: onChain });
        const withoutPolicy = verifyAttestation({ ...base, policyHash: 0n });
        const wrongSender = verifyAttestation({ ...base, policyHash: onChain, boundSender: R.bob.address });
        log(`verifyAttestation  policyHash=published ${withPolicy}   policyHash=0 ${withoutPolicy}`
            + `   wrong boundSender ${wrongSender}`);
        expect(withPolicy).toBe(true);
        expect(withoutPolicy).toBe(false);
        expect(wrongSender).toBe(false);
    }, 300_000);

    // =======================================================================
    // P3 · THE FIRST REGISTRATION
    // =======================================================================
    it('P3 · commit -> reveal registers 🚀🌙, mints the item, and get_nft_data agrees', async () => {
        MAIN = await register(R, { name: NAME, units: NAME_UNITS, policy: PUBLISHED_POLICY });
        expect(exitOrRefusal(MAIN.reveal, R.registrar)).toBe(0);

        // the registry record
        expect(await getInt(R.bc, R.registrar, 'isRegistered', [MAIN.nameHash])).toBe(-1n);
        const owner = await getAddrOpt(R.bc, R.registrar, 'ownerOf', [MAIN.nameHash]);
        expect(owner!.toString()).toBe(R.buyer.address.toString());
        const expiry = Number(await getInt(R.bc, R.registrar, 'expiryOf', [MAIN.nameHash]));
        expect(expiry).toBe(R.bc.now! + YEAR);
        expect(await getInt(R.bc, R.registrar, 'emojiCountOf', [MAIN.nameHash])).toBe(BigInt(NAME_UNITS));

        // the mint
        const itemState = await R.bc.getContract(MAIN.item);
        expect(itemState.accountState?.type).toBe('active');
        const nft = readNftData(await getTuple(R.bc, MAIN.item, 'get_nft_data'));
        expect(nft.init).toBe(true);
        expect(nft.index).toBe(MAIN.nameHash);
        expect(nft.collection.toString()).toBe(R.collection.toString());
        expect(nft.owner!.toString()).toBe(R.buyer.address.toString());
        expect(nft.content.equals(MAIN.content)).toBe(true);

        // the project getters a wallet and an explorer read off the item
        const nd = readNameData(await getTuple(R.bc, MAIN.item, 'get_name_data'));
        expect(nd.index).toBe(MAIN.nameHash);
        expect(nd.owner!.toString()).toBe(R.buyer.address.toString());
        expect(nd.expiresAt).toBe(expiry);
        expect(nd.emojiCount).toBe(NAME_UNITS);
        expect(nd.isReserved).toBe(false);
        const domSl = (await getTuple(R.bc, MAIN.item, 'get_domain')).readCell().beginParse();
        const domain = domSl.loadBuffer(domSl.remainingBits / 8).toString('utf8');
        const fullSl = (await getTuple(R.bc, MAIN.item, 'get_full_domain')).readCell().beginParse();
        // TEP-81 internal form: `ton\0emojiverse\0<label>\0`. The separators are
        // real NUL bytes — printed literally they turn this transcript into a
        // binary file for `grep`, so they are escaped for the log only.
        const full = fullSl.loadBuffer(fullSl.remainingBits / 8).toString('utf8').replace(/\0/g, '\\0');
        expect(domain).toBe(NAME);                     // R20-7: the label the item was minted with

        const back = totalReceived(MAIN.reveal, R.buyer.address);
        log(`name        ${NAME}  nameHash 0x${MAIN.nameHash.toString(16).slice(0, 16)}…`);
        log(`priceRegister(${NAME_UNITS},1)  ${g(MAIN.price)}`);
        log(`registerOpsBudget(${Buffer.byteLength(NAME, 'utf8')}B) ${g(MAIN.ops)}`);
        log(`reveal sent ${g(MAIN.value)}   refunded ${g(back)}   net paid ${g(MAIN.value - back)}`);
        log(`tx fees     ${g(txFees(MAIN.reveal))}   over ${MAIN.reveal.transactions.length} transactions`);
        log(`item        ${eq(MAIN.item)}  state ${itemState.accountState?.type}  balance ${g(itemState.balance)}`);
        log(`expiry      ${expiry}  (= now + 1y)`);
        log(`get_domain  "${domain}"   get_full_domain "${full}"   tier ${nd.emojiCount}  reserved ${nd.isReserved}`);
        // the buyer paid the price; the ops budget is not a fee — most of it is
        // the item's own prepaid record-rent (R20-5b / R22-1 MINT_VALUE_FUNDED)
        expect(MAIN.value - back).toBeGreaterThanOrEqual(MAIN.price);
        expect(MAIN.value - back).toBeLessThanOrEqual(MAIN.price + MAIN.ops);
        expect(itemState.balance).toBeGreaterThan(GRAM('0.36'));
    }, 300_000);

    // =======================================================================
    // P4 · THE NEGATIVE CONTROL THAT MATTERS MOST (R25-L8)
    // =======================================================================
    it('P4 · the SAME reveal with the policy argument OMITTED is refused — as a REFUND, exit 0', async () => {
        const bad = await register(R, { name: CONTROL, units: 2, salt: 0xbadn /* policy omitted */ });

        const reason = rejectionReason(bad.reveal, R.buyer.address);
        const exit = exitOf(bad.reveal, R.registrar);
        const back = totalReceived(bad.reveal, R.buyer.address);

        log(`reveal signed with policyHash = 0 against a chain publishing 0x${PUBLISHED_POLICY.toString(16).slice(0, 12)}…`);
        log(`  RejectedRefund reason ${reason}  (402 ERR_BAD_SIGNATURE)`);
        log(`  compute exit          ${exit}    <- MUST be 0: the shape is a refund, not a throw`);
        log(`  sent ${g(bad.value)}  refunded ${g(back)}  lost ${g(bad.value - back)}`);
        expect(reason).toBe(402);
        expect(exit).toBe(0);                       // R8-12: refund-and-return, never throw
        expect(await getInt(R.bc, R.registrar, 'isRegistered', [bad.nameHash])).toBe(0n);
        expect(back).toBeGreaterThan(bad.value * 99n / 100n);

        // and the control's control: the same name, a fresh salt, WITH the policy
        const good = await register(R, { name: CONTROL, units: 2, salt: 0xc0den,
                                         policy: PUBLISHED_POLICY });
        expect(exitOrRefusal(good.reveal, R.registrar)).toBe(0);
        expect(await getInt(R.bc, R.registrar, 'isRegistered', [good.nameHash])).toBe(-1n);
        log(`  same name WITH the published policy -> registered, exit 0 (not an over-fix)`);
    }, 300_000);

    // =======================================================================
    // P5 · THE DNS WALK
    // =======================================================================
    it('P5 · all three router shapes walk collection -> item and return the wallet record', async () => {
        // the holder publishes a wallet record on their own item first
        const wrote = await R.buyer.send({ to: MAIN.item, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(R.buyer.address) }) });
        expect(exitOrRefusal(wrote, MAIN.item)).toBe(0);

        for (const shape of ['zoneTable', 'rootWalk', 'tonParent'] as const) {
            const q = QueryShape[shape](NAME);
            const hop1 = await askDns(R.bc.provider(R.collection), q, CATEGORY_WALLET);
            // TEP-81 resolved_bits is 8m: the router consumes every byte of the
            // query EXCEPT the trailing separator, which the item eats as its own
            // self-reference byte. Both hops must be byte-aligned or a conforming
            // client refuses to continue (wrappers/tonDnsClient.ts, R14-6).
            expect(hop1.bits).toBe(expectedRouterBits(shape, NAME));   // 8 * (len-1)
            expect(hop1.bits % 8).toBe(0);
            expect(hop1.bits).toBe(8 * (q.length - 1));
            expect(hop1.tag).toBe(DNS_NEXT_RESOLVER_TAG);
            expect(hop1.address!.toString()).toBe(MAIN.item.toString());

            const rest = q.subarray(hop1.bits / 8);
            expect(rest.length).toBe(1);                               // exactly "\0"
            const hop2 = await askDns(R.bc.provider(hop1.address!), rest, CATEGORY_WALLET);
            expect(hop2.bits).toBe(rest.length * 8);                   // 8 * m, terminal
            expect(hop2.bits % 8).toBe(0);
            expect(hop1.bits + hop2.bits).toBe(q.length * 8);           // the whole query
            expect(hop2.tag).toBe(DNS_SMC_ADDRESS_TAG);
            expect(hop2.address!.toString()).toBe(R.buyer.address.toString());
            expect(parseWalletRecord(hop2.cell!).toString()).toBe(R.buyer.address.toString());

            log(`${shape.padEnd(10)} q=${q.length}B/${q.length * 8}b  `
                + `hop1 ${hop1.bits}b -> item  hop2 ${hop2.bits}b (of ${rest.length * 8}b)  `
                + `sum ${hop1.bits + hop2.bits}b -> ${eq(hop2.address!)}`);
        }

        // AN UNREGISTERED LABEL STILL GETS A DELEGATION, and that is correct: the
        // R12 router is pure address derivation (index = nameHash), so it answers
        // for any well-formed label without holding per-name state. The walk dies
        // at hop 2, on an item account that was never deployed — which is the
        // honest place for it to die and the reason the zone does not grow.
        const MISS = '\u{1F996}\u{1F996}';                       // 🦖🦖
        const missQ = QueryShape.zoneTable(MISS);
        const miss1 = await askDns(R.bc.provider(R.collection), missQ, CATEGORY_WALLET);
        expect(miss1.bits).toBe(expectedRouterBits('zoneTable', MISS));
        expect(miss1.tag).toBe(DNS_NEXT_RESOLVER_TAG);
        expect(miss1.address!.toString()).toBe(R.itemAddr(regNameHash(MISS)).toString());
        const missState = await R.bc.getContract(miss1.address!);
        expect(missState.accountState?.type).not.toBe('active');
        const miss2 = await askDns(R.bc.provider(miss1.address!),
                                   missQ.subarray(miss1.bits / 8), CATEGORY_WALLET);
        log(`unregistered ${MISS} -> hop1 ${miss1.bits}b delegates to a NEVER-DEPLOYED item `
            + `(${missState.accountState?.type ?? 'nonexistent'}); hop2 bits ${miss2.bits}`
            + `${miss2.err ? ` err="${miss2.err}"` : ''}, address ${miss2.address ?? 'null'}`);
        expect(miss2.address).toBeNull();
    }, 300_000);

    // =======================================================================
    // P6 · RECORDS
    // =======================================================================
    it('P6 · write / read / overwrite / delete a wallet record on the item', async () => {
        const readWallet = async () => {
            const a = await askDns(R.bc.provider(MAIN.item),
                Buffer.from([0]), CATEGORY_WALLET);
            return a;
        };
        const count = async () => Number(await getInt(R.bc, MAIN.item, 'get_records'));

        // A stock wallet's hardcoded 0.015 must clear (R20-5 / R19-T7): the item
        // arrived holding ITEM_FULL_RENT, so the write is not paying for rent.
        const w1 = await R.buyer.send({ to: MAIN.item, value: GRAM('0.015'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(R.buyer.address) }) });
        expect(exitOrRefusal(w1, MAIN.item)).toBe(0);
        const after1 = await readWallet();
        expect(after1.address!.toString()).toBe(R.buyer.address.toString());
        const n1 = await count();

        // overwrite -> a different address, same category, still one record
        const w2 = await R.buyer.send({ to: MAIN.item, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(R.bob.address) }) });
        expect(exitOrRefusal(w2, MAIN.item)).toBe(0);
        const after2 = await readWallet();
        expect(after2.address!.toString()).toBe(R.bob.address.toString());
        const n2 = await count();
        expect(n2).toBe(n1);

        // delete -> Maybe = 0, no ref
        const w3 = await R.buyer.send({ to: MAIN.item, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: null }) });
        expect(exitOrRefusal(w3, MAIN.item)).toBe(0);
        const after3 = await readWallet();
        expect(after3.cell).toBeNull();
        const n3 = await count();
        expect(n3).toBe(n1 - 1);

        log(`write  0.015 (a stock wallet's hardcoded value) -> exit 0, wallet = buyer,  records ${n1}`);
        log(`over   -> wallet = ${eq(after2.address!).slice(0, 12)}… (bob),               records ${n2}`);
        log(`delete -> dnsresolve returns a null record,                       records ${n3}`);

        // R26-3: 353 bits, Maybe SET, zero refs. Pre-R26 this was a bare exit 9.
        const op = itemSetRecordBody({ category: 1n, record: beginCell().endCell() })
            .beginParse().loadUint(32);
        const evil = beginCell().storeUint(op, 32).storeUint(0n, 64)
            .storeUint(CATEGORY_WALLET, 256).storeBit(true).endCell();
        expect(evil.bits.length).toBe(353);
        expect(evil.refs.length).toBe(0);
        const bad = await R.buyer.send({ to: MAIN.item, value: GRAM('0.05'), body: evil, bounce: false });
        const badBack = totalReceived(bad, R.buyer.address);
        log(`R26-3  353b Maybe=1 no-ref, bounce STRIPPED -> exit ${exitOrRefusal(bad, MAIN.item)} `
            + `(${ErrItem.badRecordBody} ERR_BAD_RECORD_BODY), refunded ${g(badBack)} of 0.05`);
        expect(exitOrRefusal(bad, MAIN.item)).not.toBe(9);
        expect(rejectionReason(bad, R.buyer.address)).toBe(ErrItem.badRecordBody);
        expect(badBack).toBeGreaterThan(GRAM('0.04'));

        // leave a live record behind, so P7 can show the transfer wipe
        await R.buyer.send({ to: MAIN.item, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(R.buyer.address) }) });
        expect((await readWallet()).address!.toString()).toBe(R.buyer.address.toString());
    }, 300_000);

    // =======================================================================
    // P7 · TRANSFER
    // =======================================================================
    it('P7a · a TEP-62 transfer fires ownership_assigned + excesses, moves the owner, wipes records, resyncs the registrar', async () => {
        const fwd = GRAM('0.02');
        const value = GRAM('0.2');
        const itemBefore = (await R.bc.getContract(MAIN.item)).balance;
        const res = await R.buyer.send({ to: MAIN.item, value, body: transferBody({
            newOwner: R.bob.address, responseDestination: R.buyer.address,
            forwardTonAmount: fwd, forwardPayload: beginCell().storeUint(0xfeed, 32).endCell(),
        }) });
        expect(exitOrRefusal(res, MAIN.item)).toBe(0);

        // the two TEP-62 messages
        const bodies: number[] = [];
        for (const t of res.transactions) {
            for (const m of t.outMessages.values()) {
                const sl = (m.body as Cell).beginParse();
                if (sl.remainingBits >= 32) bodies.push(sl.preloadUint(32));
            }
        }
        const OP_OWNERSHIP_ASSIGNED = 0x05138d91, OP_EXCESSES = 0xd53276db;
        expect(bodies).toContain(OP_OWNERSHIP_ASSIGNED);
        expect(bodies).toContain(OP_EXCESSES);

        const nft = readNftData(await getTuple(R.bc, MAIN.item, 'get_nft_data'));
        expect(nft.owner!.toString()).toBe(R.bob.address.toString());
        const regOwner = await getAddrOpt(R.bc, R.registrar, 'ownerOf', [MAIN.nameHash]);
        expect(regOwner!.toString()).toBe(R.bob.address.toString());

        const wiped = await askDns(R.bc.provider(MAIN.item), Buffer.from([0]), CATEGORY_WALLET);
        expect(wiped.cell).toBeNull();

        const toBob = totalReceived(res, R.bob.address);
        const toBuyer = totalReceived(res, R.buyer.address);
        const itemAfter = (await R.bc.getContract(MAIN.item)).balance;

        log(`transfer ${g(value)}  fwd ${g(fwd)}  ownership_assigned + excesses BOTH present`);
        log(`  item owner   -> ${eq(nft.owner!)}`);
        log(`  registrar    -> ${eq(regOwner!)}   (item -> SyncOwner -> collection -> OwnerSynced)`);
        log(`  new owner received ${g(toBob)} (== forward_amount)  `
            + `response_destination received ${g(toBuyer)}`);
        log(`  item balance ${g(itemBefore)} -> ${g(itemAfter)}   `
            + `(R20-5b: keep = min(held, ITEM_FULL_RENT); the surplus goes back, the budget stays)`);
        log(`  seller's wallet record: WIPED in the same transaction`);
        expect(toBob).toBe(fwd);                       // the forward is exact, not "at least"
        expect(toBuyer).toBeGreaterThan(0n);
        // THE R20-5b PROPERTY, AND THE REASON `toBuyer` EXCEEDS THE VALUE SENT.
        // The item keeps its standing balance capped at ITEM_FULL_RENT and returns
        // everything above it — including this message's own value — to
        // response_destination. So a sold item arrives at the buyer STILL FUNDED
        // for its ten-year record rent (the R19/T7 property that used to survive
        // exactly one owner), and no value is locked inside a traded NFT.
        expect(itemAfter).toBe(GRAM('0.48'));          // ITEM_FULL_RENT, exactly
        expect(itemAfter).toBeLessThan(itemBefore);

        // …and the item's own books balance to the nanoton: what it held plus what
        // arrived equals what it kept, what it sent, and what it burned.
        const itemTx = res.transactions.find((t: any) =>
            t.address.toString(16).padStart(64, '0') === MAIN.item.hash.toString('hex'));
        let sentOut = 0n, carriedFwd = 0n;
        for (const m of itemTx.outMessages.values()) {
            sentOut += (m.info as any).value?.coins ?? 0n;
            // `info.value` is already net of the hop's forward fee; the part the
            // message carries onward is not in `totalFees` (which only books the
            // `first_frac` credited to this shard), so it is its own ledger line.
            carriedFwd += (m.info as any).forwardFee ?? 0n;
        }
        const burned = itemTx.totalFees.coins as bigint;
        log(`  item ledger  ${g(itemBefore)} + ${g(value)} = ${g(itemAfter)} kept `
            + `+ ${g(sentOut)} sent + ${g(carriedFwd)} fwd + ${g(burned)} burned`);
        expect(itemBefore + value).toBe(itemAfter + sentOut + carriedFwd + burned);
    }, 300_000);

    it('P7b · the transfer value FLOOR is exactly 0.04 GRAM, on BOTH fee schedules', async () => {
        // NOTIFY_VALUE (0.02) + MIN_TRANSFER_GAS (0.02). No getter publishes it,
        // so it is MEASURED by bisection here rather than mirrored — and measured
        // on the pessimistic row too, because the item is immutable.
        const probe = async (sched: FeeSchedule) => {
            const t = await rig({ sched });
            await publishPolicy(t);
            const pol = await getInt(t.bc, t.registrar, 'normalizationPolicy');
            const reg = await register(t, { name: NAME, units: NAME_UNITS, policy: pol });
            expect(exitOrRefusal(reg.reveal, t.registrar)).toBe(0);

            const tryAt = async (v: bigint) => {
                const snap = t.bc.snapshot();
                const r = await t.buyer.send({ to: reg.item, value: v, body: transferBody({
                    newOwner: t.bob.address, responseDestination: t.buyer.address }) });
                const ok = exitOrRefusal(r, reg.item) === 0
                    && rejectionReason(r, t.buyer.address) === null;
                const code = ok ? 0 : (rejectionReason(r, t.buyer.address) ?? exitOrRefusal(r, reg.item));
                await t.bc.loadFrom(snap);
                return { ok, code };
            };

            const at = await tryAt(GRAM('0.04'));
            const below = await tryAt(GRAM('0.04') - 1n);
            // bisect the true boundary so the number is found, not assumed
            let lo = GRAM('0.03'), hi = GRAM('0.05');
            expect((await tryAt(hi)).ok).toBe(true);
            expect((await tryAt(lo)).ok).toBe(false);
            while (hi - lo > 1n) {
                const mid = (lo + hi) / 2n;
                if ((await tryAt(mid)).ok) hi = mid; else lo = mid;
            }
            return { at, below, floor: hi, sched };
        };

        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
            const p = await probe(sched);
            log(`${sched.name}`);
            log(`  0.04          -> ${p.at.ok ? 'ACCEPTED' : `refused ${p.at.code}`}`);
            log(`  0.04 - 1 nano -> ${p.below.ok ? 'ACCEPTED' : `refused ${p.below.code}`} `
                + `(${ErrItem.insufficientValue} ERR_INSUFFICIENT_VALUE)`);
            log(`  bisected floor = ${g(p.floor)}`);
            expect(p.at.ok).toBe(true);
            expect(p.below.ok).toBe(false);
            expect(p.below.code).toBe(ErrItem.insufficientValue);
            expect(p.floor).toBe(GRAM('0.04'));
        }
    }, 600_000);

    // =======================================================================
    // P8 · RENEWAL
    // =======================================================================
    it('P8a · RenewName at the registrar extends the term and does NOT wipe records (the R16-2 over-fix control)', async () => {
        // bob owns the name now; give it a record so the over-fix control is real
        await R.bob.send({ to: MAIN.item, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(R.bob.address) }) });
        const before = Number(await getInt(R.bc, R.registrar, 'expiryOf', [MAIN.nameHash]));
        const renewPrice = await getInt(R.bc, R.registrar, 'priceRenew', [BigInt(NAME_UNITS), 1n]);

        // RenewName carries an ops term on top of the price (F-6/F-7: partner
        // forwards, the resolver fan-out and the item's UpdateExpiry hop), and it
        // is not published by a getter — so it is MEASURED here rather than
        // mirrored. Paying exactly the price is refused, and refunded.
        {
            const snap = R.bc.snapshot();
            const bare = await R.bob.send({ to: R.registrar, value: renewPrice,
                body: renewV2Body({ nameHash: MAIN.nameHash, numYears: 1 }) });
            const code = rejectionReason(bare, R.bob.address);
            log(`renew at EXACTLY priceRenew -> reason ${code} (406 ERR_INSUFFICIENT_PAYMENT), `
                + `refunded ${g(totalReceived(bare, R.bob.address))} of ${g(renewPrice)}`);
            expect(code).toBe(406);
            expect(exitOf(bare, R.registrar)).toBe(0);          // refund, never a throw
            expect(Number(await getInt(R.bc, R.registrar, 'expiryOf', [MAIN.nameHash]))).toBe(before);
            await R.bc.loadFrom(snap);
        }

        const res = await R.bob.send({ to: R.registrar, value: renewPrice + GRAM('0.5'),
            body: renewV2Body({ nameHash: MAIN.nameHash, numYears: 1 }) });
        expect(exitOrRefusal(res, R.registrar)).toBe(0);

        const after = Number(await getInt(R.bc, R.registrar, 'expiryOf', [MAIN.nameHash]));
        expect(after).toBe(before + YEAR);
        const itemExpiry = (await getTuple(R.bc, MAIN.item, 'get_name_record')).readNumber();
        expect(itemExpiry).toBe(after);
        const rec = await askDns(R.bc.provider(MAIN.item), Buffer.from([0]), CATEGORY_WALLET);
        expect(rec.address!.toString()).toBe(R.bob.address.toString());

        log(`priceRenew(${NAME_UNITS},1) ${g(renewPrice)}   sent ${g(renewPrice + GRAM('0.5'))}`);
        log(`  expiry ${before} -> ${after}  (+${(after - before) / 86400 | 0} days)`);
        log(`  item term pushed to ${itemExpiry}; wallet record SURVIVED (R16-2 over-fix control)`);
        const tr = await getTuple(R.bc, R.registrar, 'traction');
        tr.readBigNumber(); tr.readBigNumber(); tr.readBigNumber();
        log(`  traction().totalRenewals = ${tr.readBigNumber()}`);
    }, 300_000);

    it('P8b · R26-4 · the wallet "Renew" button at the ITEM refunds 477, bounceable AND non-bounceable', async () => {
        const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
        const ERR_RENEW_AT_REGISTRAR = 477;
        const body = () => beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32)
            .storeUint(0n, 64).storeUint(0n, 256).endCell();

        for (const bounce of [true, false]) {
            const r = await R.bob.send({ to: MAIN.item, value: GRAM('0.02'), body: body(), bounce });
            const back = totalReceived(r, R.bob.address);
            log(`bounce=${String(bounce).padEnd(5)} -> reason ${rejectionReason(r, R.bob.address)} `
                + `(${ERR_RENEW_AT_REGISTRAR} ERR_RENEW_AT_REGISTRAR), refunded ${g(back)} of 0.020000000`);
            expect(rejectionReason(r, R.bob.address)).toBe(ERR_RENEW_AT_REGISTRAR);
            expect(back).toBeGreaterThan(0n);         // pre-R26 non-bounceable was 0
        }
        // and the record the holder owns is untouched by the refused Renew
        const rec = await askDns(R.bc.provider(MAIN.item), Buffer.from([0]), CATEGORY_WALLET);
        expect(rec.address!.toString()).toBe(R.bob.address.toString());
        log(`records untouched by the refusal — a confused holder loses nothing`);
    }, 300_000);

    // =======================================================================
    // P9 · THE AUCTION
    // =======================================================================
    it('P9 · start a single, two bids, settle — escrow balances to exactly 0 and the winner holds the term', async () => {
        const nameHash = regNameHash(SINGLE);
        const content = uriSuffixCell(SINGLE);
        const years = 1;

        // singles are auction/AdminMint only (427), so this is the ONLY door
        const start = await R.admin.send({ to: R.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({
                nameHash, emojiCount: 1, numYears: years,
                startBid: MIN_AUCTION_START_BID, duration: DEFAULT_AUCTION_DURATION,
                name: SINGLE, content, sigValidUntil: sigUntil(R.bc),
                signature: attest(nameHash, 1, content, R.signer.secretKey, sigUntil(R.bc),
                                  R.registrar, R.admin.address, PUBLISHED_POLICY,
                                  ATT_PURPOSE.startAuction),
            }) });
        expect(exitOf(start, R.registrar)).toBe(0);
        expect(await getInt(R.bc, R.registrar, 'hasAuction', [nameHash])).toBe(-1n);
        expect(await getInt(R.bc, R.registrar, 'liveAuctionCount')).toBe(1n);
        expect(await getInt(R.bc, R.registrar, 'totalEscrowedBids')).toBe(0n);

        // bid 1 — the start bid itself
        const bid1 = await getInt(R.bc, R.registrar, 'minNextBid', [nameHash]);
        expect(bid1).toBe(MIN_AUCTION_START_BID);
        const b1 = await R.bob.send({ to: R.registrar, value: bid1, body: placeBidBody(nameHash) });
        expect(exitOrRefusal(b1, R.registrar)).toBe(0);
        expect(await getInt(R.bc, R.registrar, 'totalEscrowedBids')).toBe(bid1);

        // bid 2 — exactly minNextBid, and bob must be refunded IN FULL (F-3)
        const bid2 = await getInt(R.bc, R.registrar, 'minNextBid', [nameHash]);
        expect(bid2).toBeGreaterThan(bid1);
        const b2 = await R.carol.send({ to: R.registrar, value: bid2, body: placeBidBody(nameHash) });
        expect(exitOrRefusal(b2, R.registrar)).toBe(0);
        const refunded = totalReceived(b2, R.bob.address);
        expect(refunded).toBe(bid1);                            // PAY_FEES_SEPARATELY
        expect(await getInt(R.bc, R.registrar, 'totalEscrowedBids')).toBe(bid2);

        // settle, permissionlessly, from a wallet with no stake in the lot
        const endsAt = Number(await getInt(R.bc, R.registrar, 'auctionEndsAt', [nameHash]));
        R.bc.now = endsAt + 1;
        const settle = await R.settler.send({ to: R.registrar, value: GRAM('0.05'),
            body: settleAuctionBody(nameHash) });
        expect(exitOrRefusal(settle, R.registrar)).toBe(0);

        HAMMER = bid2;
        AUCTION_EXPIRY = endsAt + years * YEAR;
        const winner = await getAddrOpt(R.bc, R.registrar, 'ownerOf', [nameHash]);
        const expiry = Number(await getInt(R.bc, R.registrar, 'expiryOf', [nameHash]));
        const item = R.itemAddr(nameHash);
        const st = await R.bc.getContract(item);
        const nft = readNftData(await getTuple(R.bc, item, 'get_nft_data'));

        log(`lot ${SINGLE}  start ${g(MIN_AUCTION_START_BID)}  duration ${DEFAULT_AUCTION_DURATION}s`);
        log(`  bid1 ${g(bid1)} (bob)      escrow ${g(bid1)}`);
        log(`  bid2 ${g(bid2)} (carol)    escrow ${g(bid2)}   bob refunded ${g(refunded)} IN FULL`);
        log(`  settle at endsAt+1 by a third party for 0.05`);
        log(`  winner ${eq(winner!)}  == carol ${winner!.equals(R.carol.address)}`);
        log(`  term   endsAt ${endsAt} + ${years}y = ${expiry}  (R17-24: the clock runs from the HAMMER)`);
        log(`  item   ${eq(item)}  ${st.accountState?.type}  balance ${g(st.balance)}`);
        log(`  escrow ${await getInt(R.bc, R.registrar, 'totalEscrowedBids')}   liveLots `
            + `${await getInt(R.bc, R.registrar, 'liveAuctionCount')}`);

        expect(winner!.toString()).toBe(R.carol.address.toString());
        expect(expiry).toBe(AUCTION_EXPIRY);
        expect(nft.owner!.toString()).toBe(R.carol.address.toString());
        expect(st.accountState?.type).toBe('active');
        expect(await getInt(R.bc, R.registrar, 'totalEscrowedBids')).toBe(0n);
        expect(await getInt(R.bc, R.registrar, 'liveAuctionCount')).toBe(0n);
        expect(await getInt(R.bc, R.registrar, 'hasAuction', [nameHash])).toBe(0n);
    }, 600_000);

    // =======================================================================
    // P10 · REVENUE
    // =======================================================================
    it('P10 · traction() equals the price schedule to the nanoton, and WithdrawFees delivers it', async () => {
        const t = await getTuple(R.bc, R.registrar, 'traction');
        const totalRevenue = t.readBigNumber();
        const totalNames = t.readBigNumber();
        const totalRegistrations = t.readBigNumber();
        const totalRenewals = t.readBigNumber();

        // every term the schedule says was charged, asked of the chain
        const regMain = await getInt(R.bc, R.registrar, 'priceRegister', [BigInt(NAME_UNITS), 1n]);
        const regCtl = await getInt(R.bc, R.registrar, 'priceRegister', [2n, 1n]);
        const renew = await getInt(R.bc, R.registrar, 'priceRenew', [BigInt(NAME_UNITS), 1n]);
        const expected = regMain + regCtl + renew + HAMMER;

        log(`priceRegister(2,1) x2 (🚀🌙 + 🐟🐠)  ${g(regMain + regCtl)}`);
        log(`priceRenew(2,1)                      ${g(renew)}`);
        log(`auction hammer                       ${g(HAMMER)}`);
        log(`  expected totalRevenue              ${g(expected)}`);
        log(`  traction().totalRevenue            ${g(totalRevenue)}`);
        log(`  names ${totalNames}  registrations ${totalRegistrations}  renewals ${totalRenewals}`);
        expect(totalRevenue).toBe(expected);         // no partners, no referrer: gross == net
        expect(totalNames).toBe(3n);
        expect(totalRegistrations).toBe(3n);
        expect(totalRenewals).toBe(1n);

        // and it is actually payable to the destination the config names
        const feeDest = (await getTuple(R.bc, R.registrar, 'feeDestination')).readAddress();
        const free = await getInt(R.bc, R.registrar, 'freeBalance');
        const amount = free < totalRevenue ? free : totalRevenue;
        const w = await R.admin.send({ to: R.registrar, value: GRAM('0.05'),
            body: withdrawFeesBody(amount, feeDest) });
        expect(exitOf(w, R.registrar)).toBe(0);

        // to the nanoton: what left the registrar, minus the forward fee the
        // chain charged for the hop, is exactly what was asked for.
        let fwdFee = 0n, delivered = 0n;
        for (const tx of w.transactions) {
            for (const m of tx.outMessages.values()) {
                const info: any = m.info;
                if (info?.dest?.toString() !== feeDest.toString()) continue;
                delivered += info.value?.coins ?? 0n;
                fwdFee += info.forwardFee ?? 0n;
            }
        }
        // The send is plain (no PAY_FEES_SEPARATELY), so the hop's forward fee
        // comes out of the payout. Derived from the installed schedule — an empty
        // body is 0 cells / 0 bits, so it is exactly the lump price.
        const hopFee = fwdCost(R.sched, 0n, 0n);
        log(`feeDestination ${eq(feeDest)}`);
        log(`  freeBalance ${g(free)}   withdrew ${g(amount)}`);
        log(`  delivered ${g(delivered)}   short by ${g(amount - delivered)} `
            + `= fwdCost(${R.sched.name}, 0 cells, 0 bits) ${g(hopFee)}`);
        log(`  of which the message carries info.forwardFee ${g(fwdFee)} `
            + `(the rest was charged to the sender at action time)`);
        expect(amount).toBeLessThanOrEqual(free);
        expect(amount - delivered).toBe(hopFee);
        expect(totalReceived(w, feeDest)).toBe(delivered);
    }, 300_000);

    // =======================================================================
    // P11 · THE FINAL INVARIANT SWEEP
    // =======================================================================
    it('P11 · escrow 0, lots 0, registrar solvent, state budget inside the config-43 wall', async () => {
        const escrow = await getInt(R.bc, R.registrar, 'totalEscrowedBids');
        const lots = await getInt(R.bc, R.registrar, 'liveAuctionCount');
        const free = await getInt(R.bc, R.registrar, 'freeBalance');
        const acct = await R.bc.getContract(R.registrar);
        const sb = await stateBudget(R.bc, R.registrar);

        log(`totalEscrowedBids  ${escrow}`);
        log(`liveAuctionCount   ${lots}`);
        log(`registrar balance  ${g(acct.balance)}   freeBalance ${g(free)}   `
            + `owed (rent+escrow reserve) ${g(acct.balance - free)}`);
        log(`stateBudget        used ${sb.used} / ceiling ${sb.ceiling} / hardWall ${sb.hardWall} `
            + `(config 43)`);
        log(`                   names ${sb.names}  commitments ${sb.commitments}  lots ${sb.lots}`);

        expect(escrow).toBe(0n);
        expect(lots).toBe(0n);
        expect(free).toBeGreaterThanOrEqual(0n);           // solvent: balance >= what it owes
        expect(acct.balance).toBeGreaterThan(free);        // the reserve is real, not zero

        // V7-1: `freeBalance()` and the WithdrawFees guard share one definition,
        // and this is the assertion that proves it on THIS build — the getter an
        // operator reads (MIGRATION_RUNBOOK step 4) must be the exact boundary the
        // contract enforces, or the account drains into a freeze.
        {
            const snap = R.bc.snapshot();
            const feeDest = (await getTuple(R.bc, R.registrar, 'feeDestination')).readAddress();
            const okAll = await R.admin.send({ to: R.registrar, value: GRAM('0.05'),
                body: withdrawFeesBody(free, feeDest) });
            expect(exitOf(okAll, R.registrar)).toBe(0);
            await R.bc.loadFrom(snap);
            const over = await R.admin.send({ to: R.registrar, value: GRAM('0.05'),
                body: withdrawFeesBody(free + 1n, feeDest) });
            log(`WithdrawFees(freeBalance)     -> exit 0`);
            log(`WithdrawFees(freeBalance + 1) -> exit ${exitOf(over, R.registrar)} `
                + `(449 ERR_WITHDRAW_EXCEEDS_FREE) — the getter IS the boundary`);
            expect(exitOf(over, R.registrar)).toBe(449);
            await R.bc.loadFrom(snap);
        }

        expect(sb.used).toBeLessThan(sb.ceiling);
        expect(sb.ceiling).toBeLessThanOrEqual(sb.hardWall);
        expect(sb.hardWall).toBe(65536);                   // TON config 43
        expect(sb.names).toBe(3);
        expect(sb.lots).toBe(0);

        // and every item this rehearsal minted is still an active account
        for (const [label, h] of [['🚀🌙', regNameHash(NAME)], ['🦄', regNameHash(SINGLE)],
                                  ['🐟🐠', regNameHash(CONTROL)]] as [string, bigint][]) {
            const st = await R.bc.getContract(R.itemAddr(h));
            log(`item ${label.padEnd(6)} ${eq(R.itemAddr(h))}  ${st.accountState?.type}  ${g(st.balance)}`);
            expect(st.accountState?.type).toBe('active');
        }
    }, 300_000);

    // =======================================================================
    // P11b · THE SAME VALUE FLOORS ON THE PESSIMISTIC ROW
    // =======================================================================
    it('P11b · the registration is funded by registerOpsBudget() on BOTH schedules', async () => {
        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
            const t = await rig({ sched });
            await publishPolicy(t);
            const pol = await getInt(t.bc, t.registrar, 'normalizationPolicy');
            const before = (await t.bc.getContract(t.registrar)).balance;
            const reg = await register(t, { name: NAME, units: NAME_UNITS, policy: pol });
            expect(exitOrRefusal(reg.reveal, t.registrar)).toBe(0);
            const after = (await t.bc.getContract(t.registrar)).balance;
            const item = await t.bc.getContract(reg.item);

            log(`${sched.name}`);
            log(`  price ${g(reg.price)} + ops ${g(reg.ops)} = ${g(reg.value)} attached (the exact quote)`);
            log(`  registrar balance ${g(before)} -> ${g(after)}  (delta ${g(after - before)})`);
            log(`  item funded ${g(item.balance)}   tx fees ${g(txFees(reg.reveal))}`);
            // the whole R13-1 / R20-5b claim: the CONTRACT'S OWN QUOTE is enough,
            // and the registrar ends the transaction net POSITIVE by ~the price.
            expect(after - before).toBeGreaterThan(0n);
            expect(after - before).toBeGreaterThanOrEqual(reg.price * 9n / 10n);
            expect(item.balance).toBeGreaterThan(GRAM('0.36'));
        }
    }, 600_000);

    it('P11c · the two documented PUBLIC value floors — 0.015 record write, 0.05 settle — on BOTH schedules', async () => {
        for (const sched of [MAINNET_LIVE, MAINNET_LEGACY_6X]) {
            const t = await rig({ sched });
            await publishPolicy(t);
            const pol = await getInt(t.bc, t.registrar, 'normalizationPolicy');

            // R20-5 / R19-T7: a stock wallet hardcodes 0.015 for a record write and
            // cannot be told otherwise. The item arrives holding ITEM_FULL_RENT so
            // the write is not paying rent — but it still has to buy its own gas,
            // and gas is what the pessimistic row multiplies by six.
            const reg = await register(t, { name: NAME, units: NAME_UNITS, policy: pol });
            expect(exitOrRefusal(reg.reveal, t.registrar)).toBe(0);
            const w = await t.buyer.send({ to: reg.item, value: GRAM('0.015'),
                body: itemSetRecordBody({ category: CATEGORY_WALLET,
                                          record: walletRecordCell(t.buyer.address) }) });
            const rec = await askDns(t.bc.provider(reg.item), Buffer.from([0]), CATEGORY_WALLET);

            // V7-16: "anyone can settle for 0.05 GRAM" is a documented public
            // interface, and R16-1 measured a winner losing 1,720 GRAM when the
            // settle could not afford its own actions. Re-measured on both rows.
            const nh = regNameHash(SINGLE), content = uriSuffixCell(SINGLE);
            await t.admin.send({ to: t.registrar, value: ADMIN_PATH_VALUE,
                body: startAuctionBody({
                    nameHash: nh, emojiCount: 1, numYears: 1,
                    startBid: MIN_AUCTION_START_BID, duration: DEFAULT_AUCTION_DURATION,
                    name: SINGLE, content, sigValidUntil: sigUntil(t.bc),
                    signature: attest(nh, 1, content, t.signer.secretKey, sigUntil(t.bc),
                                      t.registrar, t.admin.address, pol, ATT_PURPOSE.startAuction),
                }) });
            await t.bob.send({ to: t.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(nh) });
            t.bc.now = Number(await getInt(t.bc, t.registrar, 'auctionEndsAt', [nh])) + 1;
            const settle = await t.settler.send({ to: t.registrar, value: GRAM('0.05'),
                body: settleAuctionBody(nh) });
            const winner = await getAddrOpt(t.bc, t.registrar, 'ownerOf', [nh]);
            const escrow = await getInt(t.bc, t.registrar, 'totalEscrowedBids');
            const skipped = settle.transactions.reduce((n: number, tx: any) =>
                n + ((tx.description?.actionPhase?.skippedActions ?? 0) as number), 0);

            log(`${sched.name}`);
            log(`  SetRecord @ 0.015 (stock wallet) -> exit ${exitOrRefusal(w, reg.item)}, `
                + `record ${rec.address ? 'written' : 'MISSING'}`);
            log(`  Settle    @ 0.05  (public floor) -> exit ${exitOrRefusal(settle, t.registrar)}, `
                + `winner ${winner ? eq(winner).slice(0, 10) + '…' : 'none'}, escrow ${escrow}, `
                + `skippedActions ${skipped}`);
            expect(exitOrRefusal(w, reg.item)).toBe(0);
            expect(rec.address!.toString()).toBe(t.buyer.address.toString());
            expect(exitOrRefusal(settle, t.registrar)).toBe(0);
            expect(winner!.toString()).toBe(t.bob.address.toString());
            expect(escrow).toBe(0n);
            expect(skipped).toBe(0);       // R16-1: a skipped action is a lost bid
        }
    }, 600_000);
});

// ###########################################################################
// WHAT A SANDBOX CANNOT REHEARSE. Explicit skips, each with the reason and the
// artefact that DOES cover it — so the gap is visible in the transcript rather
// than absent from it.
// ###########################################################################
describe('P12 · deliberately not rehearsed here', () => {
    it.skip('real node message routing / shard reordering (F-12 sync-nonce under a real reorder) '
        + '— @ton/sandbox executes depth-first and synchronously; needs MyLocalTon, '
        + 'docs/LOCALNET_DRESS_REHEARSAL.md §11', () => {});

    it.skip('validators, external messages and wallet-signed deploys — every send here is an '
        + 'internal message from a treasury; the real deploy is an external message from a '
        + 'v4 wallet (scripts/deploy-localnet.ts)', () => {});

    it.skip('storage-fee accrual over real elapsed time — `bc.now` is assignment, not rent; '
        + 'the freeze horizon comes from scripts/p2-rent-freeze.ts and the R22/R23 rent model', () => {});

    it.skip('the HTTP API layer — tonapi/toncenter resolution, the signer service and the Vercel '
        + 'metadata pipeline are off-chain; the chain answering does not prove a wallet asks '
        + '(docs/LOCALNET_RUN_R16.md phase 7)', () => {});

    it.skip('the first three mainnet DNS hops (.ton root -> .ton collection -> emojiverse.ton item) '
        + '— those are mainnet contracts; covered offline against their real bytecode in '
        + 'tests/MainnetDnsChain.spec.ts', () => {});

    it.skip('LockNormalizationPolicy / LockPrices / LockImports — the launch-day one-way locks are '
        + 'pulled LAST and would close the policy-abort path this rehearsal needs '
        + '(docs/LOCALNET_RUN_R16.md phase 6 C5)', () => {});
});
