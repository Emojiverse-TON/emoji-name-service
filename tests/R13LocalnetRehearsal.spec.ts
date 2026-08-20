/**
 * R13LocalnetRehearsal.spec.ts — THE MYLOCALTON DRESS REHEARSAL, IN A SANDBOX.
 *
 * ============================================================================
 * WHAT THIS FILE IS FOR
 * ============================================================================
 * `docs/LOCALNET_DRESS_REHEARSAL.md` is a procedure a human runs at a terminal
 * against MyLocalTon. This file runs the SAME CODE — literally the same modules,
 * `scripts/deployPlan.ts` and `scripts/preflightCore.ts` — against @ton/sandbox,
 * so every claim in that document is measured rather than asserted.
 *
 * It cannot run MyLocalTon. What it CAN do, and does:
 *
 *   A  prove the plan is internally coherent, offline
 *   B  deploy it and run the full preflight, expecting zero FAILs
 *   C  break the deployment in five specific ways and prove the preflight
 *      CATCHES each one — a checklist nobody has seen fail is not a checklist
 *   D  run the whole first registration AT MYLOCALTON'S MEASURED FEE SCHEDULE
 *      (1000 nanoton/gas — 15x the sandbox default and 2.5x mainnet), which is
 *      the single largest difference between this file and the real rehearsal
 *   E  the Tonkeeper leg: every paid step sent WITHOUT the bounce flag
 *   F  R9-3's percent-encoding, end to end from the chain's bytes
 *
 * Fee schedule, measured on the owner's own MyLocalTon in the P0 pass
 * (claude/p0-p2-private-network-results.md) and re-stated here because every
 * GRAM figure below depends on it:
 *
 *                      sandbox default   MyLocalTon   mainnet
 *   basechain gas         66.67           1000          400     nanoton/gas
 *   fwd lump_price        0.0004          0.001         0.0004  GRAM
 *   storage cell_price    500             500           135
 *
 * So a value constant that "has 3x headroom" in the rest of the suite has 0.2x
 * of that headroom on the machine the rehearsal runs on. That is what D exists
 * to find before he does.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, Cell, Dictionary, beginCell, toNano, fromNano } from '@ton/core';
import { keyPairFromSeed, KeyPair } from '@ton/crypto';
import { readFileSync } from 'fs';
import {
    buildDeployPlan, planCost, DeployPlan, Artifact, QueryShape, expectedRouterBits,
    CATEGORY_WALLET, DNS_NEXT_RESOLVER_TAG, DNS_SMC_ADDRESS_TAG, nameHashOf,
    walletRecordCell, readDnsRecord,
} from '../scripts/deployPlan';
import { preflight, formatPreflight, askDns, PROBE_LABEL } from '../scripts/preflightCore';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    encodeUriSuffix, decodeUriSuffix, DEFAULT_PRICES, addResolverBody, setAttestationClock,
} from '../wrappers/EmojiRegistrarV4';
import { itemSetRecordBody, setResolverBody } from '../wrappers/EmojiNft';
import { exitOrRefusal, rejectionCode, rejectionReason, sigUntil } from './_fixture';
import { resolve as clientResolve } from '../wrappers/tonDnsClient';

const code = (n: Artifact | string) =>
    Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));

const NAME = '🚀🌙';
const eq = (a: Address) => a.toString({ bounceable: true, urlSafe: true });
const g = (n: bigint) => (Number(n) / 1e9).toFixed(6) + ' GRAM';
/** A syntactically valid stand-in for offline plan tests. */
const ZERO_ADDR = new Address(0, Buffer.alloc(32));
/**
 * R17-28 / R18. The address-determinism plans below used `ZERO_ADDR` as a
 * placeholder admin, and `buildDeployPlan` defaults `royaltyDestination` to the
 * admin — so every one of them built a collection whose `royalty_params`
 * published `EQAAAA…` to every marketplace. `assertDeployableCollection` now
 * mirrors the on-chain `assertRoyaltyValid` (non-zero + basechain, matching
 * `SetRoyalty`'s 410 / 461), so that plan is no longer constructible, which is
 * the point of the guard.
 *
 * These tests only need a FIXED admin, not a zero one — the addresses they
 * compare are deterministic for any constant. The refusal itself is pinned in
 * its own test below rather than being routed around silently.
 */
const PLAN_ADMIN = new Address(0, Buffer.alloc(32, 0xa1));

// ============================================================================
// FEE SCHEDULES
// ============================================================================
// R23. THE ANSWER WAS PRINTED IN THIS FILE'S OWN CONSOLE OUTPUT FOR FOUR MONTHS.
//
// The table this block used to declare read
//
//     NANOTON_PER_GAS = { sandbox: 66.67, localnet: 1000, mainnet: 400 }
//
// and the "param 21 gas_price at each schedule" test below asserted every row of
// it, green, on every CI run. 66.67 is not a sandbox quirk: it is what TON
// basechain has charged since 2026-04-29, and 400 is what it charged before. So
// the row labelled `sandbox` WAS mainnet and the row labelled `mainnet` was
// mainnet's previous schedule — six times too expensive — and eleven other files
// were installing that row under the name `mainnetFees()`.
//
// The schedules now come from tests/_chainfees.ts, which carries the provenance
// and the refresh procedure, and the labels below say which is which. The three
// rows are unchanged as VALUES, so every number this rehearsal has published
// still stands; only the names moved.
//
// Localnet stays a separate row because it is a different chain: MyLocalTon runs
// its own genesis config at 1,000 nanoton/gas, 15x the live chain and 2.5x even
// the legacy row, which is exactly why a dress rehearsal there is worth running.
import {
    MAINNET_LIVE, MAINNET_LEGACY_6X, MYLOCALTON_MEASURED,
    legacyFees, localnetFees, nanotonPerGas, readGasPrices,
} from './_chainfees';

const NANOTON_PER_GAS = {
    /** the sandbox zerostate row, which IS live mainnet (asserted below) */
    live: nanotonPerGas(MAINNET_LIVE),
    localnet: nanotonPerGas(MYLOCALTON_MEASURED),
    legacy: nanotonPerGas(MAINNET_LEGACY_6X),
} as const;

// ============================================================================
// THE SANDBOX DRIVER — the sandbox equivalent of scripts/deploy-localnet.ts
// ============================================================================
// It walks `plan.deploys` and `plan.wiring` in order, exactly as the CLI does.
// The only difference is the transport: `treasury.send` instead of a v4 wallet's
// signed external. That difference is enumerated in the runbook.
async function runPlan(bc: Blockchain, admin: SandboxContract<TreasuryContract>,
                       plan: DeployPlan, opts: { skipWiring?: string[] } = {}) {
    for (const d of plan.deploys) {
        await admin.send({
            to: d.address, value: d.value, body: beginCell().endCell(),
            init: { code: d.code, data: d.data }, bounce: false,
        });
    }
    for (const w of plan.wiring) {
        if (opts.skipWiring?.some(s => w.label.startsWith(s))) continue;
        await admin.send({ to: w.to, value: w.value, body: w.body });
    }
}

interface Rig {
    bc: Blockchain;
    admin: SandboxContract<TreasuryContract>;
    buyer: SandboxContract<TreasuryContract>;
    signer: KeyPair;
    plan: DeployPlan;
}

async function rig(o: {
    fees?: (bc: Blockchain) => void;
    planOverrides?: Partial<Parameters<typeof buildDeployPlan>[0]>;
    skipWiring?: string[];
    fund?: string;
} = {}): Promise<Rig> {
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    // R14B1-16: MAX_SIG_WINDOW (3600s) means an attestation's validity is
    // measured against a chain clock, and this suite builds its own chains rather
    // than going through `deployStack`. Every signing site below names `r.bc`
    // explicitly; this keeps the wrapper default honest for anything that does not.
    setAttestationClock(bc);
    if (o.fees) o.fees(bc);
    const admin = await bc.treasury('admin', { balance: toNano(o.fund ?? '1000000') });
    const buyer = await bc.treasury('buyer', { balance: toNano('1000000') });
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));
    const plan = buildDeployPlan({
        admin: admin.address, signerPublicKey: signer.publicKey, code,
        ...(o.planOverrides ?? {}),
    });
    await runPlan(bc, admin, plan, { skipWiring: o.skipWiring });
    return { bc, admin, buyer, signer, plan };
}

/** The full commit -> reveal a buyer performs. `bounce` is the Tonkeeper knob. */
async function register(r: Rig, name: string, units: number, o: {
    value?: bigint; bounce?: boolean; years?: number; skipWait?: boolean; salt?: bigint;
} = {}) {
    const nameHash = regNameHash(name);
    const salt = o.salt ?? 0xd0f1n;
    const content = uriSuffixCell(name);
    const sender = r.buyer.address;
    const bounce = o.bounce ?? true;

    const commit = await r.bc.sendMessage(internal({
        from: sender, to: r.plan.registrar, value: toNano('0.1'), bounce,
        body: commitBody(commitmentHash(nameHash, salt, sender)),
    }));
    if (!o.skipWait) r.bc.now! += 120;
    const reveal = await r.bc.sendMessage(internal({
        from: sender, to: r.plan.registrar, value: o.value ?? toNano('25'), bounce,
        body: revealBody({
            nameHash, salt, emojiCount: units, numYears: o.years ?? 1,
            newOwner: sender, name, content,
            signature: signAttestationV2(nameHash, units, content, r.signer.secretKey,
                                         sigUntil(r.bc), r.plan.registrar, sender),
        }),
    }));
    return { nameHash, item: r.plan.itemFor(nameHash), commit, reveal, content };
}

/** Total nanoton that came back to `who` across a result. */
function receivedBy(res: { transactions: any[] }, who: Address): bigint {
    let sum = 0n;
    for (const t of res.transactions)
        for (const m of t.outMessages.values())
            if (m.info.dest?.toString() === who.toString()) sum += (m.info as any).value?.coins ?? 0n;
    return sum;
}

// ============================================================================
describe('A · the plan is coherent before anything is deployed', () => {
    it('ships ZERO resolvers and does not deploy the legacy resolver', async () => {
        const plan = buildDeployPlan({
            admin: PLAN_ADMIN,
            signerPublicKey: Buffer.alloc(32, 7), code,
        });
        expect(plan.config.resolverCount).toBe(0);
        expect(plan.resolver).toBeNull();
        expect(plan.deploys.map(d => d.label)).toEqual(['registrar', 'collection']);
        // the wiring must NOT contain AddResolver in any form
        for (const w of plan.wiring) expect(w.label).not.toMatch(/AddResolver/i);
        // R24-4: WIRING IS THREE MESSAGES NOW, NOT TWO. `SetNftCollection` only
        // STAGES the pointer into `Aux.pendingNftCollection`; the live
        // `cfg.nftCollection` is written only by a `ConfirmNftCollection` that
        // arrives FROM the staged address, and the only thing that can send one
        // is the collection's own admin-only `AnnounceMinter` (addressed to
        // `storage.minter`). Until that lands, `nftCollection()` reads null and a
        // Reveal takes the money and mints nothing — so a plan that omitted the
        // second step would deploy a registrar that never mints.
        expect(plan.wiring.map(w => w.label.split(' ')[0]))
            .toEqual(['SetNftCollection', 'AnnounceMinter', 'SetResolver']);
    });

    it('the code hashes are the ones README_BACKEND.md must quote', async () => {
        const plan = buildDeployPlan({
            admin: PLAN_ADMIN,
            signerPublicKey: Buffer.alloc(32, 7), code,
        });
        console.log('\n  build hashes:', JSON.stringify(plan.codeHashes, null, 2).replace(/\n/g, '\n  '));
        // R15 cleanup moved the REGISTRAR ONLY:
        //   registrar   6F732039BAD49113 -> BBE1E98F85E9A0D4
        // Three dead declarations (opsReserve, countLiveAuctions, countPartners)
        // and one dead struct (UpdateNameExpiryFwd) were already being eliminated
        // by the compiler and are hash-neutral; what moved the hash is the removal
        // of a dead `ops` local in SettleAuction (which was emitting a real walk of
        // the auctions map on every settle), plus the de-duplication of the
        // three-times-written free-balance expression into freeBalanceOf() and of
        // the twice-inlined effectiveTimelock reader.
        //
        // R16 moved THREE of the four:
        //   registrar   BBE1E98F85E9A0D4 -> AB78CC6F292C47DB
        //   collection  7CF94061444275C5 -> A275977FCAA5ADCE
        //   item        BC2C3326515DD0BE -> 328EAD3576E03664
        //
        // R16-1 (registrar only) clamps SettleAuction's policy-abort escrow refund
        // to `getOriginalBalance() - MIN_STORAGE`, exactly as F-1 already clamps the
        // outbid refund. That send carries IGNORE_ERRORS and fires after the lot is
        // deleted, so on a short float it was a SILENTLY SKIPPED action and the
        // winner lost the whole bid — measured 1,720.109967782 GRAM to 0.
        //
        // R16-2 (all three) threads the registry's syncNonce down the UpdateExpiry
        // chain so the item can tell "stale term, same holder" — R12-1-FIX's case,
        // still exempt from the record wipe — from "not this issuance at all",
        // which must wipe. Without it, an authoritative extension on a diverged
        // item un-masked the PREVIOUS holder's wallet record on a name somebody
        // else had just paid for.
        //
        // ** THE ITEM HASH MOVED, SO EVERY ITEM ADDRESS MOVED AND THE COLLECTION
        //    VANITY SALT MUST BE RE-MINED BEFORE THE FIRST MAINNET MINT. **
        //
        // The resolver is byte-identical and has been since R7.
        // R16 batch 2 moved the REGISTRAR ONLY: AB78CC6F292C47DB -> C4158D2EB4D807B4.
        // Two one-line basechain guards, both mirroring R7-17's SetPartner assert:
        //   R16V-1  PlaceBid refuses a non-basechain bidder (refundAndStop, since
        //           it is a permissionless PAID path), so `auc.highBidder` can no
        //           longer be an address whose PAY_FEES_SEPARATELY refund costs the
        //           float ~3x. That removes R16-1's fastest route to a deficit —
        //           NOT the deficit itself, which a basechain war still reaches.
        //   R16-3   AddResolver refuses a non-basechain resolver (throws, since it
        //           is admin-only), closing the fourth member of the family the
        //           referrer (F-11) and partner (R7-17) guards already covered.
        //
        // The collection and item did NOT move in this batch, so item addresses are
        // stable relative to the R16-2 build. The re-mining requirement from that
        // build still stands.
        //
        // R18 — the R17 fix batch — moved THREE of the four again:
        //   registrar   C4158D2EB4D807B4 -> 741344583456551E
        //   collection  A275977FCAA5ADCE -> 641A35DF60106A1D
        //   item        328EAD3576E03664 -> F4A9AE6E69E6BD7E
        //
        // Registrar: R17-6 replaced `escrowAndCount`'s unbounded walk with two
        // incremental c4 counters (`escrowedTotal`, `liveLots`) — A STORAGE LAYOUT
        // CHANGE, so an R17-era data cell is not loadable by this code; R17-5 added
        // NAMES_SOFT_CAP with a clean refund instead of a silent action-code 50;
        // R17-10 raised MIN_STORAGE to 0.15 and RENT_RESERVE_PER_NAME to 0.008
        // (R22-4: 0.010);
        // R17-7/R17-9/R17-13/R17-29/R17-37 and R15-8/R15-9/R15-1 added the 467-476
        // refusals.
        // Collection: R17-8 removed the admin arm from UpdateExpiryReq, R17-28
        // added the royalty-destination guard, R17-30 ported the URI floor onto the
        // admin `Mint` door, R17-34 converted unknown-op to a refund.
        // Item: R17-1 lets `AdoptItem` first-init a never-minted item, R17-3 blocks
        // the transfer of a nonce-0 item (423), R17-10 scales the rent reserve with
        // `recordCount`, R17-34 converts unknown-op to a refund, and R17-1's TEP-62
        // half makes `get_nft_data`/`get_name_data` answer `any_address` + a
        // non-null content cell instead of a TVM null a strict reader throws on.
        //
        // R20 — the wallet-compatibility round — moved the same three AGAIN:
        //   registrar   741344583456551E -> DF6B8A11047069C7
        //   collection  641A35DF60106A1D -> FAFF3635BB85F94E
        //   item        F4A9AE6E69E6BD7E -> 9E9F0B3791770749
        //
        // Item: R20-1 took the transfer floor from 0.21 to 0.04 (NOTIFY_VALUE
        // 0.16 -> 0.02, MIN_TRANSFER_GAS 0.05 -> 0.02) so Tonkeeper's 0.05 and
        // MyTonWallet's 0.1 both clear it; R20-2 took NOTIFY_MAX 0.4 -> 0.39, one
        // hundredth under basechain max_tx_gas_price, which is what TEP-62 §1.3
        // required; R20-3 added change_dns_record#4eb1f0f9 as an alias onto the
        // SetRecord write path; R20-4 refuses the key==0 RENEW shape with a
        // dedicated 477; R20-5 moved RECORD_RENT_RESERVE to the mint with
        // ITEM_FULL_RENT 0.36 (0.48 since R22-1) carried across sales; R20-7 added `label` to
        // ItemStorage and serves get_domain / get_full_domain.
        // Registrar: R20-5b's MINT_VALUE_FUNDED (0.366, 0.5 since R22-1/R22-2, for an issuance; a repair
        // still sends MINT_VALUE 0.08, so AdoptItem stays at a 0.1 floor) and
        // R20-6's full percent-encoding of the URI suffix over a <=3-cell TEP-64
        // snake chain.
        // Collection: the R20-6 URI walk and the R20-7 minter-gated label relay.
        //
        // ** R20-7 CHANGED THE ITEM'S STORAGE LAYOUT, not merely its code:
        //    ItemStorage gained `label: cell?`, mirrored in ItemInitState, which
        //    is hashed into every item ADDRESS. Third round running. The
        //    COLLECTION VANITY SALT MUST BE RE-MINED BEFORE THE FIRST MAINNET
        //    MINT. **  (The collection hash moved too, which moves the collection
        //    address for a given salt, which moves every item under it.)
        //
        // R21 — the TSA fix round — moved the same three ONE MORE TIME, code only:
        //   registrar   DF6B8A11047069C7 -> 585BCE1297C6EE77
        //   collection  FAFF3635BB85F94E -> CD70CD6FEB990C8F
        //   item        9E9F0B3791770749 -> F334498CD0B916BF
        //
        // Registrar: R21-1 validates `Reveal`'s `parties` REF, not just the 704-bit
        // envelope R18 checked (new refusal 478 ERR_BAD_BODY_REF); R21-2 puts R18's
        // body-length predicate on the two permissionless repair arms, PushTerm and
        // AdoptItem. Item: R21-2's `askTransferBodyIsWellFormed` walker in front of
        // the TEP-62 transfer, refunding 468 instead of throwing exit 9 on a body
        // it cannot parse. Collection: R21-3 names the negative-index refusal on
        // get_nft_address_by_index (479 ERR_BAD_ITEM_INDEX) instead of letting STU
        // raise a bare exit 5.
        //
        // NO STORAGE LAYOUT CHANGED IN R21 — ItemStorage, ItemInitState and the
        // registrar's c4 are untouched — but the ITEM CODE HASH is hashed into
        // every item address regardless, so the vanity-salt re-mine above still
        // stands and still has to happen before the first mainnet mint.
        //
        // R22 — the rent-solvency round — moved TWO, and only by two constants:
        //   registrar   585BCE1297C6EE77 -> 46B217DE3E706844
        //   item        F334498CD0B916BF -> 49C95BD48490DA65
        //   collection  CD70CD6FEB990C8F  (unchanged)
        //
        // R23 — the fee-recalibration round — moved THE SAME TWO, again only by
        // constants:
        //   registrar   46B217DE3E706844 -> E09D2AB9357A5A32
        //   item        49C95BD48490DA65 -> 729F31EA377ECF1A
        //   collection  CD70CD6FEB990C8F  (unchanged at that point)
        //
        // That half of R23's diff is `REGISTER_COMPUTE_PER_BYTE` 0.002 -> 0.003
        // (the marginal cost of a name byte had grown to 0.002377 on the
        // pessimistic row, so the allowance was 0.84x — under water) and
        // `NOTIFY_MAX` 0.39 -> 0.05 (it was sized as "one hundredth under basechain
        // max_tx_gas_price", and max_tx_gas_price fell 6x on 2026-04-29, so
        // TEP-62 §1.3 — which SUBTRACTS it — got six times stricter). Neither is a
        // layout change; the item hash moving is what forces the re-mine.
        //
        // R23's SECURITY SWEEP then moved ALL FOUR, to the hashes pinned below —
        // the resolver for the first time since R7 and the collection for the
        // first time since R21:
        //   registrar   E09D2AB9357A5A32 -> BFA6D6F4191F568C
        //   collection  CD70CD6FEB990C8F -> 6AF661032059E9A7
        //   item        729F31EA377ECF1A -> 4C003EEAD3783C52
        //   resolver    80F5745235B51CAD -> 7BFE19CF5355A12E
        //
        // R24 then moved TWO of the four, and NOT the item — so every item
        // ADDRESS is unchanged and the vanity salt does NOT need re-mining:
        //   registrar   BFA6D6F4191F568C -> AC1092413F566DA3   (R24-1..R24-6)
        //   collection  6AF661032059E9A7 -> 83BF3A15E5CC2C9E   (R24-4 AnnounceMinter)
        //   item        4C003EEAD3783C52 (unchanged)
        //   resolver    7BFE19CF5355A12E (unchanged)
        //
        // R24 ROUND TWO moved the REGISTRAR AGAIN, and only the registrar:
        //   registrar   AC1092413F566DA3 -> 684350F263ED6161
        //   collection  83BF3A15E5CC2C9E (unchanged)
        //   item        4C003EEAD3783C52 (unchanged — R24-3's sweep there is
        //               comments only, which is why the hash did not move)
        //   resolver    7BFE19CF5355A12E (unchanged)
        //
        // R25 moved the registrar and the item:
        //   registrar   684350F263ED6161 -> EB32B1E63089E2BA
        //   item        4C003EEAD3783C52 -> 6BDFC95F0726B9FB   (R25-5 writes
        //               isReserved in the adopt branch) — every item ADDRESS moved
        //   collection  83BF3A15E5CC2C9E (unchanged)
        //   resolver    7BFE19CF5355A12E (unchanged)
        //
        // R26 moved ALL FOUR. There is no "unchanged" row this round:
        //   registrar   EB32B1E63089E2BA -> B14FE09011DBA7E4   (R26-1/1b tag
        //               characters, R26-2 dangling ZWJ)
        //   item        6BDFC95F0726B9FB -> 61C10A364B38EF07   (R26-3 SetRecord
        //               ref guard, R26-4 renew refund)
        //   collection  83BF3A15E5CC2C9E -> 650EAADF5DFC425A   (R26-5 SyncOwner
        //               shape guard — found by the R26 fuzz campaign)
        //   resolver    7BFE19CF5355A12E -> 5313741FF4CCE412   (R26-6, same class)
        //
        // R26-5 and R26-6 are the fifth and sixth arms of ONE bug — a `lazy` load
        // firing on the first field access with no length guard in front of it —
        // after R21-2, R23-4 and R26-3. The vanity salt must be re-mined, and it
        // cannot be mined until the whole production deploy config is frozen: the
        // collection address is a function of the admin address, the signer public
        // key, both metadata URIs, the price schedule and the royalty destination,
        // each of which was measured to move it.
        //
        // The round-two diff, in one line each: R24-7 deletes `Auction.policyHash`
        // (orphaned by R24-2) and the `auctionPolicyHash` getter, which is what
        // keeps the dict leaf under 1023 bits once a large bid lands — with it
        // present a lot at the audit suite's 800M GRAM start bid measured 1,054
        // bits and threw exit 8 AFTER `PlaceBid` had taken the money; R24-5b
        // removes the cell-headroom guard from `Reveal` (a reveal is cell-neutral,
        // so the guard could only refuse safe purchases, and at the ceiling it
        // froze the whole public purchase path) and adds it to `StartAuction`;
        // R24-6b makes the now-permissionless `CancelAuction` refund on all three
        // refusal arms instead of confiscating; R24-4b adds `CancelNftCollection`
        // (0x0000002b) so the staged pointer has an exit; R24-4's peer-loop guard
        // also recognises `aux.pendingNftCollection`.
        //
        // These are BEHAVIOUR changes, not constants — the `R23-*` tags in
        // contracts/ carry the reasoning in place, and README_BACKEND.md lists
        // them per contract. In one line each: R23-1 a rawName with a ref subtree
        // is refused (457); R23-2 a subdomain slice carrying refs is (0, null) in
        // all three routers; R23-3 the last `throw 0xffff` (resolver) becomes a
        // 465 refund and op 0 a top-up; R23-4 body-shape guards refund 468 instead
        // of exit 9 + confiscation; R23-5 UpdateExpiry writes the term only for the
        // issuance the item holds; R23-6/R23-7 registrar getters answer instead of
        // throwing on a miss / addr_none; R23-8 Reveal refunds 473 past the expiry
        // horizon; R23-9 a record under 16 bits is refused (new 480); R23-12 the
        // resolver's same-owner SyncNameOwner is extend-only; R23-EMJ `.emj` is a
        // second co-equal zone label and a bare zone label answers as the zone.
        //
        // STILL NO STORAGE LAYOUT CHANGE — ItemStorage, ItemInitState and the
        // registrar's c4 are what R20 left — but the item and collection code
        // hashes both moved, so the vanity-salt re-mine above applies to this
        // build too.
        //
        // R22-1: ITEM_FULL_RENT 0.36 -> 0.48 and MINT_VALUE_FUNDED 0.366 -> 0.5.
        // R21's own code growth had put the worst-case freeze horizon at 9.96 y
        // inside a 10-year MAX_TOTAL_TERM, and the worst case R20 sized 0.36
        // against was not the worst case the contracts allow: the real maximum is
        // 93 cells / 55,637 bits (111-byte name, 3-cell suffix, eight 4-cell /
        // 4,092-bit records on spread category keys) = 0.049148444 GRAM/yr, a
        // ten-year break-even of 0.3915. 0.48 buys 11.80 y, +18.0%. No storage
        // layout, no opcode, no control flow — but the item code hash moved
        // AGAIN, so the re-mine above applies to this build too.
        // R25 ROUND: the registrar moved for R25-1/R25-4/R25-6/R25-7/R25-8 and the
        // ITEM MOVED AGAIN for R25-5 (the adopt branch now clears `isReserved` on
        // an owner change — a real storage write, not a comment). So EVERY ITEM
        // ADDRESS MOVES and the vanity salt must be re-mined before step 2 of the
        // deploy, exactly as R25-B3 says. These four are the current build; re-run
        // `npm run build` and update this block plus README_BACKEND.md and
        // INTEGRATION_READINESS.md whenever a contract changes.
        //
        // R31 moved all four AGAIN, on top of R26's four:
        //   registrar   B14FE09011DBA7E4 -> 429B0BC5A0DABB93  (R30-1 ZWJ-continuer
        //               rule, R30-2 CancelAuction shape guard hoisted)
        //   item        61C10A364B38EF07 -> AA2B986243C3679A  (R31-1 record doors
        //               refund instead of throw, R31-2 peer-loop guards)
        //   collection  650EAADF5DFC425A -> 5906AEC77F285718  (R31-2, R31-3)
        //   resolver    5313741FF4CCE412 -> F361D2B140F00C86  (R31-2, R31-3)
        expect(plan.codeHashes.emoji_registrar_v4).toBe('429B0BC5A0DABB93');
        expect(plan.codeHashes.emoji_resolver_v2).toBe('F361D2B140F00C86');
        expect(plan.codeHashes.emoji_nft_collection).toBe('5906AEC77F285718');
        expect(plan.codeHashes.emoji_nft_item).toBe('AA2B986243C3679A');
    });

    it('a vanitySalt moves the COLLECTION address and nothing else', async () => {
        const base = { admin: PLAN_ADMIN,
                       signerPublicKey: Buffer.alloc(32, 7), code };
        const a = buildDeployPlan(base);
        const b = buildDeployPlan({ ...base, vanitySalt: 12345n });
        expect(a.registrar.equals(b.registrar)).toBe(true);        // registrar is unaffected
        expect(a.collection.equals(b.collection)).toBe(false);     // collection moves
        // ...and therefore EVERY item address moves with it. This is the whole
        // reason docs/VANITY_ADDRESS.md says to mine before the first mint.
        const h = nameHashOf(NAME);
        expect(a.itemFor(h).equals(b.itemFor(h))).toBe(false);
        console.log(`\n  salt 0     collection ${eq(a.collection)}  item ${eq(a.itemFor(h))}`);
        console.log(`  salt 12345 collection ${eq(b.collection)}  item ${eq(b.itemFor(h))}`);
    });

    it('a commonUri without a trailing slash is refused AT PLAN TIME', async () => {
        expect(() => buildDeployPlan({
            admin: PLAN_ADMIN,
            signerPublicKey: Buffer.alloc(32, 7), code,
            commonUri: 'https://api.emojiverse.xyz/item',
        })).toThrow(/does not end in '\/'/);
    });

    it('R17-28: a plan whose royalty destination is unspendable is refused AT PLAN TIME', () => {
        // `royaltyDestination` defaults to `admin`, so the operator who leaves it
        // alone inherits whatever the admin is. `SetRoyalty` refuses a zero hash
        // (410 ERR_ZERO_ADDRESS) and a non-basechain destination (461
        // ERR_BAD_PAYOUT_WC); the constructor read its storage cell verbatim, so
        // the exact states the setter refuses were still DEPLOYABLE — and unlike
        // the ratio, a bad destination is invisible afterwards: `royalty_params`
        // answers happily and the loss lands on somebody else's secondary sale.
        expect(() => buildDeployPlan({
            admin: ZERO_ADDR, signerPublicKey: Buffer.alloc(32, 7), code,
        })).toThrow(/royalty destination is the ZERO address/);
        expect(() => buildDeployPlan({
            admin: PLAN_ADMIN, signerPublicKey: Buffer.alloc(32, 7), code,
            royaltyDestination: ZERO_ADDR,
        })).toThrow(/royalty destination is the ZERO address/);
        expect(() => buildDeployPlan({
            admin: PLAN_ADMIN, signerPublicKey: Buffer.alloc(32, 7), code,
            royaltyDestination: new Address(-1, Buffer.alloc(32, 0xa1)),
        })).toThrow(/not basechain/);
        // and the shipping shape is unaffected
        expect(() => buildDeployPlan({
            admin: PLAN_ADMIN, signerPublicKey: Buffer.alloc(32, 7), code,
        })).not.toThrow();
    });

    it('the plan cost is what the deploy script asks the faucet for', async () => {
        const plan = buildDeployPlan({
            admin: PLAN_ADMIN,
            signerPublicKey: Buffer.alloc(32, 7), code });
        // 20 registrar + 5 collection + 0.2 + 0.2 + 0.2 wiring
        // R24-4 added the third wiring message (AnnounceMinter), so the faucet
        // ask moves 25.4 -> 25.6.
        expect(planCost(plan)).toBe(toNano('25.6'));
        console.log(`\n  plan moves ${g(planCost(plan))}; the script requires balance >= ${g(planCost(plan) + toNano('3'))}`);
    });
});

// ============================================================================
describe('B · the deploy the script performs, verified by the preflight it runs', () => {
    let r: Rig;
    beforeEach(async () => { r = await rig(); });

    it('every preflight check is green on a clean deploy', async () => {
        const res = await preflight(a => r.bc.provider(a), r.plan);
        console.log('\n' + formatPreflight(res));
        expect(res.failed.map(c => `${c.id} ${c.label}\n      ${c.detail}`)).toEqual([]);
        // R25-L8. This was `toEqual([])`, and H-9 makes it `['H-9']` — which is a
        // STRONGER assertion, not a relaxed one. A freshly deployed registrar has
        // not published a normalization policy: normalizationPolicy() is the 0
        // sentinel, every attestation it accepts binds a hash that commits to
        // nothing, and V7-29 is therefore off. That is fine on a rehearsal and is
        // a launch blocker on mainnet, so preflight says so every time.
        //
        // Pinning the exact list is the point: it asserts that publishing the
        // policy is the ONLY thing a clean deploy is still missing. If a future
        // change makes something else warn, this fails and someone reads it.
        //
        // R27-I3 — AND THAT IS EXACTLY WHAT HAPPENED, SO HERE IS THE READING.
        //
        // I-3 is the placeholder-URI check, added because `deployPlan.ts` defaults
        // both metadata URIs to `https://emojiverse.example/…` (RFC 2606) and
        // I-2 could not see it: I-2 compares the chain's composed URI against the
        // PLAN's own base, so a plan carrying the placeholder agreed with itself
        // and passed a FAIL-severity check. Measured consequence of shipping that:
        // every NFT ever minted is a blank tile in Tonkeeper, GetGems and
        // tonviewer, retroactively — recoverable by one `SetContent`, but only
        // before LockHandover and only if someone notices.
        //
        // This fixture builds its plan from those defaults, so I-3 warning here is
        // the check WORKING. It is WARN on a rehearsal (a placeholder is the
        // correct value on a private network) and FAIL under `MAINNET=1`, which is
        // the whole design. Both entries are launch blockers and neither is a
        // defect in the deploy script.
        expect(res.warned.map(c => c.id)).toEqual(['H-9', 'I-3']);
        // and it is a real checklist, not three items
        expect(res.checks.length).toBeGreaterThanOrEqual(24);
    });

    it('the three router shapes all land on the SAME item address', async () => {
        const want = r.plan.itemFor(nameHashOf(PROBE_LABEL));
        const seen: string[] = [];
        for (const shape of ['zoneTable', 'rootWalk', 'tonParent'] as const) {
            const q = QueryShape[shape](PROBE_LABEL);
            const a = await askDns(r.bc.provider(r.plan.collection), q, CATEGORY_WALLET);
            console.log(`  ${shape.padEnd(10)} q=${q.length}B  bits=${a.bits}/${expectedRouterBits(shape, PROBE_LABEL)}  -> ${a.address ? eq(a.address) : a.err}`);
            expect(a.bits).toBe(expectedRouterBits(shape, PROBE_LABEL));
            expect(a.tag).toBe(DNS_NEXT_RESOLVER_TAG);
            seen.push(a.address!.toString());
        }
        expect(new Set(seen).size).toBe(1);
        expect(seen[0]).toBe(want.toString());
    });

    it('collection_resolver() names the collection, not a contract nobody reaches', async () => {
        const p = await r.bc.provider(r.plan.collection).get('collection_resolver', []);
        expect(p.stack.readAddress().toString()).toBe(r.plan.collection.toString());
    });
});

// ============================================================================
describe('C · negative controls — the preflight actually catches things', () => {
    const idsFailing = (res: Awaited<ReturnType<typeof preflight>>) => res.failed.map(c => c.id);

    it('C-1 fires when SetNftCollection was never delivered', async () => {
        const r = await rig({ skipWiring: ['SetNftCollection'] });
        const res = await preflight(a => r.bc.provider(a), r.plan);
        console.log('  failing:', idsFailing(res).join(', '));
        expect(idsFailing(res)).toContain('C-1');
        // and the consequence the remedy claims, measured: the buyer PAYS and gets no NFT.
        //
        // NOTE ON MEASUREMENT: `bc.sendMessage(internal({from: buyer…}))` INJECTS a
        // message; it does not debit the buyer's account. So a treasury balance
        // delta here measures refunds RECEIVED, not spend. Everything below is
        // sent-minus-returned arithmetic for that reason.
        const sent = toNano('25');
        const { item, reveal } = await register(r, NAME, 2, { value: sent });
        expect(exitOrRefusal(reveal, r.plan.registrar)).toBe(0);      // accepted
        expect((await r.bc.getContract(item)).accountState?.type ?? 'uninit').toBe('uninit');
        const back = receivedBy(reveal, r.buyer.address);
        console.log(`  buyer sent ${g(sent)}, got ${g(back)} back -> paid ${g(sent - back)}`);
        console.log(`  and the item at ${eq(item)} does not exist`);
        expect(sent - back).toBeGreaterThan(toNano('19'));            // the whole tier price, for nothing
    });

    it('D-1 fires the moment anybody runs AddResolver', async () => {
        const r = await rig({ planOverrides: { withLegacyResolver: true } });
        const clean = await preflight(a => r.bc.provider(a), r.plan);
        expect(idsFailing(clean)).not.toContain('D-1');
        await r.admin.send({ to: r.plan.registrar, value: toNano('0.2'),
                             body: addResolverBody(r.plan.resolver!) });
        const dirty = await preflight(a => r.bc.provider(a), r.plan);
        console.log('  failing after AddResolver:', idsFailing(dirty).join(', '));
        expect(idsFailing(dirty)).toContain('D-1');
    });

    it('D-2 warns when SetResolver was skipped (the getter still points at admin)', async () => {
        const r = await rig({ skipWiring: ['SetResolver'] });
        const res = await preflight(a => r.bc.provider(a), r.plan);
        console.log('  warning:', res.warned.map(c => `${c.id} -> ${c.detail}`).join(' | '));
        expect(res.warned.map(c => c.id)).toContain('D-2');
        expect(res.failed.map(c => c.id)).toEqual([]);   // it is a footgun, not a break
    });

    it('E-1 fires when the collection carries an itemCode that is not the build', async () => {
        // The realistic version of this: the collection was deployed before a
        // contract change and `build/` has moved on. Simulate by planning with a
        // DIFFERENT item code and then checking against the true plan.
        const bc = await Blockchain.create();
        bc.now = 1800000000;
        const admin = await bc.treasury('admin', { balance: toNano('1000000') });
        const signer = keyPairFromSeed(Buffer.alloc(32, 7));
        const stalePlan = buildDeployPlan({
            admin: admin.address, signerPublicKey: signer.publicKey,
            code: (n: string) => code(n === 'emoji_nft_item' ? 'dns_probe' : n) as any,
        });
        await runPlan(bc, admin, stalePlan);
        // now check that deployment against the plan the CURRENT build produces,
        // pinned to the same collection address
        const truePlan = buildDeployPlan({
            admin: admin.address, signerPublicKey: signer.publicKey, code });
        const res = await preflight(a => bc.provider(a), {
            ...truePlan, collection: stalePlan.collection, registrar: stalePlan.registrar,
        } as DeployPlan);
        console.log('  failing:', res.failed.map(c => c.id).join(', '));
        expect(res.failed.map(c => c.id)).toContain('E-1');   // derived item != chain item
        // ...and every router shape with it, because the router derives the item
        // address from the SAME itemCode. Note B-2 (collection code hash) still
        // PASSES: the collection's own bytecode is fine, it is the itemCode inside
        // its storage that is stale — which is exactly why E-1 has to exist
        // separately from the code-hash checks.
        for (const id of ['F-1', 'F-2', 'F-3']) expect(res.failed.map(c => c.id)).toContain(id);
        expect(res.failed.map(c => c.id)).not.toContain('B-2');
    });

    it('H-7 fires when the deploy signer and the registration signer differ', async () => {
        const r = await rig();
        const wrong = { ...r.plan, config: { ...r.plan.config,
            signerPublicKey: keyPairFromSeed(Buffer.alloc(32, 9)).publicKey.toString('hex') } };
        const res = await preflight(a => r.bc.provider(a), wrong as DeployPlan);
        expect(res.failed.map(c => c.id)).toContain('H-7');
        // the consequence: a Reveal signed by the other key is REFUSED
        const nameHash = regNameHash(NAME);
        const content = uriSuffixCell(NAME);
        await r.bc.sendMessage(internal({ from: r.buyer.address, to: r.plan.registrar,
            value: toNano('0.1'), body: commitBody(commitmentHash(nameHash, 1n, r.buyer.address)) }));
        r.bc.now! += 120;
        const bad = await r.bc.sendMessage(internal({
            from: r.buyer.address, to: r.plan.registrar, value: toNano('25'),
            body: revealBody({ nameHash, salt: 1n, emojiCount: 2, numYears: 1,
                newOwner: r.buyer.address, name: NAME, content,
                signature: signAttestationV2(nameHash, 2, content,
                    keyPairFromSeed(Buffer.alloc(32, 9)).secretKey, sigUntil(r.bc), r.plan.registrar, r.buyer.address) }) }));
        const codeSeen = rejectionCode(bad, r.plan.registrar, r.buyer.address);
        console.log('  reveal with the wrong signer key ->', codeSeen);
        expect(codeSeen).not.toBe(0);
    });

    it('H-3 fires when the chain\'s commit window is not the plan\'s', async () => {
        const r = await rig();
        const wrong = { ...r.plan, config: { ...r.plan.config, commitMinDelay: 999 } };
        const res = await preflight(a => r.bc.provider(a), wrong as DeployPlan);
        expect(res.failed.map(c => c.id)).toContain('H-3');
    });
});

// ============================================================================
describe('D · the whole rehearsal at MyLocalTon fee params (1000 nanoton/gas)', () => {
    it('confirms the schedule actually changed before trusting any number below', async () => {
        // Read gas_price straight back out of param 21 rather than inferring it
        // from a transaction: `flat_gas_price` covers the first `flat_gas_limit`
        // units unconditionally, so on a tiny transfer the inferred rate is the
        // flat floor (measured 292 nanoton/gas against a 400 schedule) and the
        // check would be testing the wrong thing.
        const gasPriceOf = (bc: Blockchain) => Number(readGasPrices(bc, 21).gasPrice) / 65536;
        for (const [what, apply, want] of [
            // R23: the unpatched sandbox is not a toy schedule — it is the live
            // mainnet row, byte for byte (tests/_chainfees.ts). This row is the
            // reason the mislabelling was visible here all along and read as
            // "the sandbox is cheap" rather than "the patch is stale".
            ['sandbox = LIVE', undefined, NANOTON_PER_GAS.live],
            ['legacy 6x', legacyFees, NANOTON_PER_GAS.legacy],
            ['MyLocalTon', localnetFees, NANOTON_PER_GAS.localnet],
        ] as [string, ((b: Blockchain) => void) | undefined, number][]) {
            const bc = await Blockchain.create();
            bc.now = 1800000000;
            if (apply) apply(bc);
            const rate = gasPriceOf(bc);
            console.log(`  ${what.padEnd(16)} param21 gas_price = ${rate} nanoton/gas (want ${want})`);
            expect(Math.abs(rate - want)).toBeLessThan(1);
        }
        console.log(`  -> MyLocalTon is ${(NANOTON_PER_GAS.localnet / NANOTON_PER_GAS.live).toFixed(1)}x the LIVE chain`
                  + ` and ${(NANOTON_PER_GAS.localnet / NANOTON_PER_GAS.legacy).toFixed(1)}x the legacy row`);
    }, 120000);

    it('the SAME registration costs measurably more gas-money at each schedule', async () => {
        const cost = async (fees?: (bc: Blockchain) => void) => {
            const r = await rig({ fees });
            const sent = toNano('25');
            const { reveal, nameHash } = await register(r, NAME, 2, { value: sent });
            const o = await r.bc.provider(r.plan.registrar)
                .get('ownerOf', [{ type: 'int', value: nameHash }]);
            expect(o.stack.readAddress().toString()).toBe(r.buyer.address.toString());
            let fee = 0n;
            for (const t of reveal.transactions) fee += t.totalFees.coins;
            return fee;
        };
        // R23: the first row is the LIVE mainnet schedule, not a sandbox default,
        // so this is the real chain-fee cost of one registration today — and the
        // second row is what the same registration cost before 2026-04-29 and
        // would cost again if the cut were reverted. Both are printed because
        // both are real; neither is a hypothetical.
        const live = await cost(undefined);
        const legacy = await cost(legacyFees);
        const local = await cost(localnetFees);
        console.log(`\n  total tx fees for ONE registration (commit+reveal+mint+item deploy):`);
        console.log(`    mainnet LIVE     ${g(live)}`);
        console.log(`    legacy 6x        ${g(legacy)}   (${(Number(legacy) / Number(live)).toFixed(1)}x)`);
        console.log(`    MyLocalTon       ${g(local)}   (${(Number(local) / Number(live)).toFixed(1)}x)`);
        expect(local).toBeGreaterThan(legacy);
        expect(legacy).toBeGreaterThan(live);
    }, 180000);

    it('the FULL first registration works at localnet prices, and costs this much', async () => {
        const r = await rig({ fees: localnetFees });
        const res0 = await preflight(a => r.bc.provider(a), r.plan);
        expect(res0.failed.map(c => c.id)).toEqual([]);

        const sent = toNano('25');
        const { nameHash, item, reveal } = await register(r, NAME, 2, { value: sent });
        expect(exitOrRefusal(reveal, r.plan.registrar)).toBe(0);

        const owner = await r.bc.provider(r.plan.registrar)
            .get('ownerOf', [{ type: 'int', value: nameHash }]);
        expect(owner.stack.readAddress().toString()).toBe(r.buyer.address.toString());
        const st = await r.bc.getContract(item);
        expect(st.accountState?.type).toBe('active');

        const rec = await r.bc.sendMessage(internal({
            from: r.buyer.address, to: item, value: toNano('0.1'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(r.buyer.address) }),
        }));
        expect(exitOrRefusal(rec, item)).toBe(0);

        const back = receivedBy(reveal, r.buyer.address);
        console.log(`\n  price (2-emoji tier) ${g(DEFAULT_PRICES.p2)}`);
        console.log(`  reveal sent          ${g(sent)}`);
        console.log(`  excess refunded      ${g(back)}   -> net paid ${g(sent - back)}`);
        console.log(`  item balance         ${g(st.balance)}  (deployed and funded by MINT_VALUE)`);
        expect(sent - back).toBeGreaterThan(DEFAULT_PRICES.p2);
        // R20-5b: net paid is price + the ops budget, and the ops budget now
        // carries MINT_VALUE_FUNDED (0.5 since R22-1/R22-2) instead of MINT_VALUE (0.08) — the
        // item's whole ten-year record-rent allowance, prepaid so a stock wallet
        // can write the `wallet` record at its own hardcoded 0.015. It is not a
        // fee: it lands in the buyer's own item and stays there across sales.
        // Measured at MyLocalTon's 1000 nanoton/gas, which is 2.5x mainnet.
        expect(sent - back).toBeLessThan(DEFAULT_PRICES.p2 + toNano('0.6'));

        // full resolution, all three shapes, at localnet prices
        for (const shape of ['zoneTable', 'rootWalk', 'tonParent'] as const) {
            const q = QueryShape[shape](NAME);
            const hop1 = await askDns(r.bc.provider(r.plan.collection), q, CATEGORY_WALLET);
            expect(hop1.bits).toBe(expectedRouterBits(shape, NAME));
            const rest = q.subarray(hop1.bits / 8);
            const hop2 = await askDns(r.bc.provider(hop1.address!), rest, CATEGORY_WALLET);
            expect(hop2.bits).toBe(rest.length * 8);
            expect(hop2.tag).toBe(DNS_SMC_ADDRESS_TAG);
            expect(hop2.address!.toString()).toBe(r.buyer.address.toString());
            console.log(`  ${shape.padEnd(10)} RESOLVED -> ${eq(hop2.address!)}`);
        }
    }, 180000);

    it('the registration value floor is far below 25 GRAM even at localnet gas', async () => {
        // The buyer's front end sends price + headroom. What is the real floor?
        // Binary-search it so the runbook can state a number rather than a hope.
        const trial = async (value: bigint) => {
            const r = await rig({ fees: localnetFees });
            const { reveal, nameHash } = await register(r, NAME, 2, { value });
            try {
                const o = await r.bc.provider(r.plan.registrar)
                    .get('ownerOf', [{ type: 'int', value: nameHash }]);
                return o.stack.readAddress().toString() === r.buyer.address.toString();
            } catch { return false; }
        };
        let lo = DEFAULT_PRICES.p2, hi = toNano('25');
        expect(await trial(hi)).toBe(true);
        for (let i = 0; i < 7; i++) {
            const mid = (lo + hi) / 2n;
            if (await trial(mid)) hi = mid; else lo = mid;
        }
        console.log(`\n  minimum Reveal value at localnet gas: between ${g(lo)} and ${g(hi)}`);
        console.log(`  (tier price is ${g(DEFAULT_PRICES.p2)}; the excess is fee + ops budget)`);
        // Under 25 with room to spare — the script's price + 3 GRAM is safe here.
        expect(hi).toBeLessThan(toNano('21'));
    }, 300000);

    it('the item survives its own SetRecord at localnet gas with 0.1 GRAM attached', async () => {
        const r = await rig({ fees: localnetFees });
        const { item } = await register(r, NAME, 2);
        for (const v of ['0.05', '0.1']) {
            const rr = await r.bc.sendMessage(internal({
                from: r.buyer.address, to: item, value: toNano(v),
                body: itemSetRecordBody({ category: CATEGORY_WALLET,
                                          record: walletRecordCell(r.buyer.address) }) }));
            const exit = exitOrRefusal(rr, item);
            console.log(`  SetRecord with ${v} GRAM -> exit ${exit}`);
            expect(exit).toBe(0);
        }
    }, 120000);
});

// ============================================================================
describe('E · the Tonkeeper leg — every paid step with the bounce flag STRIPPED', () => {
    // OpenMask strips it (measured, R8-12). A `throw` only refunds when the sender
    // set bounce, which is why every paid handler was converted to refundAndStop.
    // These run the actual rehearsal steps that way.
    let r: Rig;
    beforeEach(async () => { r = await rig({ fees: localnetFees }); });

    it('a bounce-stripped commit + reveal registers normally', async () => {
        const { nameHash, item, reveal } = await register(r, NAME, 2, { bounce: false });
        expect(exitOrRefusal(reveal, r.plan.registrar)).toBe(0);
        const o = await r.bc.provider(r.plan.registrar).get('ownerOf', [{ type: 'int', value: nameHash }]);
        expect(o.stack.readAddress().toString()).toBe(r.buyer.address.toString());
        const rec = await r.bc.sendMessage(internal({
            from: r.buyer.address, to: item, value: toNano('0.1'), bounce: false,
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(r.buyer.address) }) }));
        expect(exitOrRefusal(rec, item)).toBe(0);
    });

    // MEASUREMENT NOTE: an injected `internal({from: buyer…})` does not debit the
    // buyer's account, so "did he lose money" is sent-minus-returned, never a
    // treasury balance delta. Getting this wrong makes the assertion vacuous.
    it('a bounce-stripped UNDERPAID reveal gets the money back (not kept)', async () => {
        const sent = toNano('5');
        const { reveal } = await register(r, NAME, 2, { bounce: false, value: sent });
        const reason = rejectionReason(reveal, r.buyer.address);
        const back = receivedBy(reveal, r.buyer.address);
        console.log(`\n  underpaid reveal (5 GRAM against a 20 GRAM tier), bounce STRIPPED`);
        console.log(`    RejectedRefund reason ${reason}  (406 = ERR_INSUFFICIENT_PAYMENT)`);
        console.log(`    sent ${g(sent)}, refunded ${g(back)}, LOST ${g(sent - back)}`);
        expect(reason).toBe(406);
        // Fees only, not the payment. The band is wider than mainnet's because
        // MyLocalTon charges 1000 nanoton/gas — 2.5x — and R20-6's URI walk is
        // on the refused path too (the name is validated before the funding
        // check, which is R10-2's ordering and is deliberate).
        expect(sent - back).toBeLessThan(toNano('0.1'));
    });

    it('a bounce-stripped TOO-EARLY reveal gets the money back', async () => {
        const sent = toNano('25');
        const { reveal } = await register(r, NAME, 2, { bounce: false, skipWait: true, value: sent });
        const reason = rejectionReason(reveal, r.buyer.address);
        const back = receivedBy(reveal, r.buyer.address);
        console.log(`  reveal before commitMinDelay, bounce STRIPPED -> reason ${reason} `
                  + `(414 = ERR_COMMIT_TOO_NEW), sent ${g(sent)}, refunded ${g(back)}, LOST ${g(sent - back)}`);
        expect(reason).toBe(414);
        expect(sent - back).toBeLessThan(toNano('0.06'));
    });

    it('a bounce-stripped reveal of an ALREADY-TAKEN name gets the money back', async () => {
        await register(r, NAME, 2);                       // buyer takes it
        const other = await r.bc.treasury('other', { balance: toNano('1000') });
        const nameHash = regNameHash(NAME);
        const content = uriSuffixCell(NAME);
        await r.bc.sendMessage(internal({ from: other.address, to: r.plan.registrar, bounce: false,
            value: toNano('0.1'), body: commitBody(commitmentHash(nameHash, 7n, other.address)) }));
        r.bc.now! += 120;
        const sent = toNano('25');
        const race = await r.bc.sendMessage(internal({
            from: other.address, to: r.plan.registrar, value: sent, bounce: false,
            body: revealBody({ nameHash, salt: 7n, emojiCount: 2, numYears: 1, newOwner: other.address,
                name: NAME, content,
                signature: signAttestationV2(nameHash, 2, content, r.signer.secretKey,
                                             sigUntil(r.bc), r.plan.registrar, other.address) }) }));
        const reason = rejectionReason(race, other.address);
        const back = receivedBy(race, other.address);
        console.log(`  launch-day race loser, bounce STRIPPED -> reason ${reason} (405 = ERR_NAME_TAKEN), `
                  + `sent ${g(sent)}, refunded ${g(back)}, LOST ${g(sent - back)}`);
        expect(reason).toBe(405);
        expect(sent - back).toBeLessThan(toNano('0.1'));   // see the note above
    });

    // R31-1 CLOSED THIS ONE. The title below used to read "CONTRACT-LEVEL GAP:
    // the ITEM still THROWS on a bad SetRecord, so a bounce-stripped wallet
    // loses the attached value", and the body asserted `back == 0` and
    // `itemAfter > itemBefore`.
    //
    // THE EVIDENCE THAT MADE IT A GAP, kept because it is what the fix is
    // measured against. On the pre-R31 item (61C10A364B38EF07) this exact
    // message measured:
    //
    //     exit 418 (a THROW), refunded to sender 0.000000000 of 0.3 GRAM,
    //     item balance 0.466448 -> 0.766448 (delta +0.300000000)
    //
    // i.e. the whole attachment was confiscated, because a `throw` only refunds
    // when the sender set the bounce flag and OpenMask strips it (R8-12, measured
    // live). This was the last parse-class refusal in the four contracts that
    // still kept the money.
    //
    // On the shipped item (AA2B986243C3679A) the guard is
    // `rejectAndRefund(sender, ERR_BAD_RECORD_BODY); return;`, and the same
    // message measures compute exit 0, refusal reason 418, 0.295395 of 0.3 GRAM
    // back (the ~4.6 mGRAM difference is gas and forward fees, not the payment),
    // and the item's balance UNCHANGED — `rejectAndRefund` sends value 0 with
    // CARRY_ALL_REMAINING_MESSAGE_VALUE, so it hands back the sender's own value
    // and never touches the item's rent reserve.
    it('a bad SetRecord is REFUNDED, not confiscated, on a bounce-stripped wallet', async () => {
        const { item } = await register(r, NAME, 2);
        // R12-3-GAP shape: a front end that changed the opcode but kept the old
        // 609-bit builder. 418. Sent WITHOUT bounce, exactly as OpenMask would.
        const wrongShape = beginCell()
            .storeUint(0x7e5a9c02, 32).storeUint(0, 64)
            .storeUint(regNameHash(NAME), 256)                 // the resolver's extra labelHash
            .storeUint(CATEGORY_WALLET, 256)
            .storeMaybeRef(walletRecordCell(r.buyer.address))
            .endCell();
        const itemBefore = (await r.bc.getContract(item)).balance;
        const rr = await r.bc.sendMessage(internal({
            from: r.buyer.address, to: item, value: toNano('0.3'), bounce: false, body: wrongShape }));
        const exit = exitOrRefusal(rr, item);
        const back = receivedBy(rr, r.buyer.address);
        const itemAfter = (await r.bc.getContract(item)).balance;
        console.log(`\n  item SetRecord, wrong shape, bounce STRIPPED`);
        console.log(`    refusal ${exit} (418 = ERR_BAD_RECORD_BODY)`);
        console.log(`    refunded to sender ${g(back)} of 0.3 GRAM `
                  + `(pre-R31 this was 0.000000000 — the whole 0.3 was kept)`);
        console.log(`    item balance ${g(itemBefore)} -> ${g(itemAfter)}  (delta ${g(itemAfter - itemBefore)})`);
        expect(exit).toBe(418);
        // The payment comes back. Fees are the only loss: MyLocalTon charges
        // 1000 nanoton/gas, so the band is wider than mainnet's.
        expect(back).toBeGreaterThan(toNano('0.28'));
        expect(toNano('0.3') - back, 'fees only, not the payment').toBeLessThan(toNano('0.02'));
        // and the item did NOT absorb the payment: `rejectAndRefund` sends
        // value 0 + CARRY_ALL_REMAINING_MESSAGE_VALUE, so the item's balance is
        // untouched in both directions (measured delta: 0).
        expect(itemAfter - itemBefore, 'the item must not absorb the payment')
            .toBeLessThan(toNano('0.001'));
        expect(itemBefore - itemAfter, 'nor pay for the refusal out of its reserve')
            .toBeLessThan(toNano('0.001'));
    });

    // NOT the same as the case above any more — this is the one that still
    // THROWS, and deliberately so. R31-1 converted the two PARSE-class guards
    // (353 / 352 bits, ref count); the OWNERSHIP guard in `applyRecordWrite` is
    // `assert (sender == storage.owner!) throw ERR_NOT_OWNER` and was not part
    // of it. A stranger writing to somebody else's name is not a wallet
    // shape-mismatch, and the value it loses is a stranger's, not a holder's.
    it('a not-the-owner SetRecord still THROWS 401, and a bounce-stripped stranger '
     + 'still loses the attachment', async () => {
        const { item } = await register(r, NAME, 2);
        const stranger = await r.bc.treasury('stranger', { balance: toNano('100') });
        const rr = await r.bc.sendMessage(internal({
            from: stranger.address, to: item, value: toNano('0.3'), bounce: false,
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(stranger.address) }) }));
        expect(exitOrRefusal(rr, item)).toBe(401);
        expect(receivedBy(rr, stranger.address)).toBe(0n);
    });
});

// ============================================================================
describe('F · R9-3 — `#` in a name, from the chain bytes to the fetch URL', () => {
    it('the on-chain URI suffix percent-encodes # and the collection composes it', async () => {
        const r = await rig();
        const HASHNAME = '🚀#️⃣';                    // rocket + keycap hash, 2 units
        const suffix = encodeUriSuffix(HASHNAME);
        expect(suffix.includes(0x23)).toBe(false);   // no raw '#' anywhere on chain
        expect(suffix.toString('utf8')).toContain('%23');
        expect(decodeUriSuffix(suffix.toString('utf8'))).toBe(HASHNAME);

        const { item } = await register(r, HASHNAME, 2, { salt: 0xa11cen });
        const nft = await r.bc.provider(item).get('get_nft_data', []);
        nft.stack.readBoolean(); nft.stack.readBigNumber();
        nft.stack.readAddress(); nft.stack.readAddressOpt();
        const individual = nft.stack.readCellOpt()!;
        const composed = await r.bc.provider(r.plan.collection).get('get_nft_content', [
            { type: 'int', value: nameHashOf(HASHNAME) }, { type: 'cell', cell: individual }]);
        const c = composed.stack.readCell();
        const s = c.beginParse(); s.loadUint(8);
        const url = s.loadBuffer(s.remainingBits / 8).toString('utf8')
                  + c.refs[0].beginParse().loadBuffer(c.refs[0].bits.length / 8).toString('utf8');
        console.log(`\n  name ${HASHNAME}`);
        console.log(`  metadata URL from the chain: ${url}`);
        console.log(`  raw-# version would have been: ${r.plan.config.commonUri + HASHNAME}`);
        console.log(`    -> an origin sees only "${(r.plan.config.commonUri + HASHNAME).split('#')[0]}"`);
        expect(url).toBe(r.plan.config.commonUri + suffix.toString('utf8'));
        expect(url.includes('#')).toBe(false);
        expect(new URL(url).pathname.endsWith(encodeURIComponent('🚀') + '%23%EF%B8%8F%E2%83%A3')
            || new URL(url).pathname.includes('%23')).toBe(true);
    }, 120000);
});

// ============================================================================
describe('G · wrappers/tonDnsClient.ts against this exact deployment', () => {
    it('resolves a live name entering at the collection (the zone-table config)', async () => {
        const r = await rig();
        const { item } = await register(r, NAME, 2);
        await r.bc.sendMessage(internal({ from: r.buyer.address, to: item, value: toNano('0.1'),
            body: itemSetRecordBody({ category: CATEGORY_WALLET, record: walletRecordCell(r.buyer.address) }) }));

        const call = async (address: string, _m: string, args: { subdomain: Buffer; category: bigint }) => {
            const g2 = await r.bc.provider(Address.parse(address)).get('dnsresolve', [
                { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() },
                { type: 'int', value: args.category }]);
            if ((g2 as any).exitCode !== 0 && (g2 as any).exitCode !== undefined) {
                throw new Error('exit_code ' + (g2 as any).exitCode);
            }
            return { bits: g2.stack.readNumber(), data: g2.stack.readCellOpt() };
        };
        const res = await clientResolve(call as any, r.plan.collection.toString(), `${NAME}.emoji`);
        console.log('  hops:', res.hops.map(h => `${h.resolvedBits}/${h.record}`).join(' -> '), res.reason ?? '');
        expect(res.ok, res.reason).toBe(true);
        expect(res.address!.toString()).toBe(r.buyer.address.toString());
        expect(res.hops.length).toBe(2);
    });

    it('an UNREGISTERED name fails cleanly rather than throwing out of the client', async () => {
        const r = await rig();
        const call = async (address: string, _m: string, args: { subdomain: Buffer; category: bigint }) => {
            const g2 = await r.bc.provider(Address.parse(address)).get('dnsresolve', [
                { type: 'slice', cell: beginCell().storeBuffer(args.subdomain).endCell() },
                { type: 'int', value: args.category }]);
            if ((g2 as any).exitCode !== 0 && (g2 as any).exitCode !== undefined) {
                throw new Error('exit_code ' + (g2 as any).exitCode);
            }
            return { bits: g2.stack.readNumber(), data: g2.stack.readCellOpt() };
        };
        const res = await clientResolve(call as any, r.plan.collection.toString(), `${PROBE_LABEL}.emoji`);
        console.log('  unregistered ->', res.reason);
        expect(res.ok).toBe(false);
        expect(res.reason).toBeTruthy();       // a reason, not an uncaught exception
    });
});
