// Adversarial audit fixture — deploys the full stack the way mainnet would.
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, beginCell, Cell, contractAddress, toNano } from '@ton/core';
import { keyPairFromSeed, KeyPair } from '@ton/crypto';
import { readFileSync } from 'fs';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    signAttestationV2, regNameHash, nameCell, uriSuffixCell, ATT_PURPOSE,
    setAttestationClock, defaultSigValidUntil, attestationNow, SIG_WINDOW_DEFAULT,
    setNftCollectionBody,
} from '../wrappers/EmojiRegistrarV4';
import { collectionStorageCell, itemAddress, offchainContentCell, uriPrefixCell,
         announceMinterBody } from '../wrappers/EmojiNft';
import { resolverStorageCell } from '../wrappers/EmojiResolverV2';

export const code = (n: string) =>
    Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));

export const REG_CODE = () => code('emoji_registrar_v4');
export const COL_CODE = () => code('emoji_nft_collection');
export const ITEM_CODE = () => code('emoji_nft_item');
export const RES_CODE = () => code('emoji_resolver_v2');

export const GRAM = (n: number | string) => toNano(n);
export const YEAR = 31536000;
export const GRACE = 7776000;
export const PERMANENT_EXPIRY = 0xffffffff;

export interface Stack {
    bc: Blockchain;
    admin: SandboxContract<TreasuryContract>;
    signer: KeyPair;
    registrar: Address;
    collection: Address;
    resolver: Address;
    itemAddr: (nameHash: bigint) => Address;
}

export async function deployStack(opts: {
    withCollection?: boolean;
    withResolver?: boolean;
    partners?: { addr: Address; bps: number }[];
    referralBps?: number;
    fund?: string;
} = {}): Promise<Stack & { admin: SandboxContract<TreasuryContract> }> {
    const bc = await Blockchain.create();
    bc.now = 1800000000; // fixed clock, mid-2027
    // R14B1-16: MAX_SIG_WINDOW is 3600 on chain, so an attestation's default
    // validity has to be measured against THIS chain's clock rather than a
    // constant. `bc.now` is live — a suite that advances it a year still signs a
    // fresh window — and the wrapper reads it on every default.
    setAttestationClock(bc);
    const admin = await bc.treasury('admin');
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));

    // --- collection (minter is patched to registrar after we know its address)
    const regStorage0 = registrarV2StorageCell({
        admin: admin.address,
        config: {
            feeDestination: admin.address,
            signerPublicKey: signer.publicKey,
            nftCollection: null,
            prices: DEFAULT_PRICES,
            commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
            commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
            referralBps: opts.referralBps ?? 500,
            partners: opts.partners ?? [],
        },
        resolvers: [],
    });
    const registrar = contractAddress(0, { code: REG_CODE(), data: regStorage0 });

    const colStorage = collectionStorageCell({
        admin: admin.address,
        minter: registrar,
        itemCode: ITEM_CODE(),
        // V7-31: collectionContent is returned VERBATIM by get_collection_data, so
        // it carries the TEP-64 offchain tag itself; commonContent must stay raw
        // because the collection prepends the tag inside get_nft_content.
        collectionContent: offchainContentCell('https://emojiverse.example/collection.json'),
        commonContent: uriPrefixCell('https://emojiverse.example/item/'),
        royalty: { numerator: 5, denominator: 100, destination: admin.address },
    });
    const collection = contractAddress(0, { code: COL_CODE(), data: colStorage });

    const resStorage = resolverStorageCell({ admin: admin.address, registrar });
    const resolver = contractAddress(0, { code: RES_CODE(), data: resStorage });

    // deploy registrar
    await bc.sendMessage(internal({
        from: admin.address, to: registrar, value: GRAM(opts.fund ?? '50'),
        body: beginCell().endCell(), stateInit: { code: REG_CODE(), data: regStorage0 },
    }));
    if (opts.withCollection !== false) {
        await bc.sendMessage(internal({
            from: admin.address, to: collection, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: COL_CODE(), data: colStorage },
        }));
    }
    if (opts.withResolver !== false) {
        await bc.sendMessage(internal({
            from: admin.address, to: resolver, value: GRAM('5'),
            body: beginCell().endCell(), stateInit: { code: RES_CODE(), data: resStorage },
        }));
    }

    return {
        bc, admin, signer, registrar, collection, resolver,
        itemAddr: (h: bigint) => itemAddress(ITEM_CODE(), h, collection),
    };
}

// --- convenience senders ---
export async function send(bc: Blockchain, from: SandboxContract<TreasuryContract>,
                          to: Address, value: bigint, body: Cell) {
    return from.send({ to, value, body, sendMode: 1 });
}

/**
 * R24-4. WIRING THE COLLECTION IS TWO MESSAGES NOW, FROM TWO ADMINS.
 *
 * `SetNftCollection` no longer writes `cfg.nftCollection`; it STAGES the pointer
 * into `Aux.pendingNftCollection`, and only a `ConfirmNftCollection` arriving
 * FROM that exact address promotes it. The second message is produced by the
 * COLLECTION's own `AnnounceMinter`, which addresses it to `storage.minter` — so
 * neither contract is ever told an address it does not already hold, and a
 * fat-fingered or stale pointer simply cannot complete the handshake. (The old
 * failure it removes: a wrong-but-live address silently absorbs the first
 * `MintFwd`, the reveal still returns exit 0 with `totalNames = 1`, and V7-18b's
 * `totalNames == 0` gate then answers 405 to the repair FOREVER.)
 *
 * `nftCollection()` reads null until step 2 lands, so a fixture that sends only
 * step 1 gets a registrar that mints nothing — which is why this lives here
 * rather than being open-coded per suite.
 *
 * Returns the SECOND result, because that is the one that can fail in an
 * interesting way (402 ERR_NOT_COLLECTION from the wrong sender, 481
 * ERR_NO_PENDING_COLLECTION with nothing staged).
 */
export async function wireCollection(s: {
    registrar: Address; collection: Address;
    admin: SandboxContract<TreasuryContract>;
}, opts: { collectionAdmin?: SandboxContract<TreasuryContract>; value?: bigint } = {}) {
    const value = opts.value ?? GRAM('0.2');
    await s.admin.send({ to: s.registrar, value, body: setNftCollectionBody(s.collection) });
    // AnnounceMinter forwards with mode 64 (carry all remaining message value),
    // so this message pays for the registrar's promotion too.
    return (opts.collectionAdmin ?? s.admin).send({
        to: s.collection, value, body: announceMinterBody() });
}

/**
 * R13-1. THE REGISTRATION OPS BUDGET IS PER-BYTE NOW — QUOTE IT, DO NOT COMPUTE IT.
 *
 * `opsBudgetRegister(resolvers, hasCollection)` is unchanged, but the Reveal
 * handler adds `nameByteLen(rawName) * REGISTER_COMPUTE_PER_BYTE` on top, because
 * the flat 20,000,000 compute allowance bought 50,000 gas at mainnet's 400
 * nanoton/gas while `assertCanonicalName` walks the name at ~3,215 gas/byte. A
 * long name at a floor price left the registrar net-NEGATIVE on a COMPLETED
 * registration.
 *
 * Every test that hand-computed `cost + ops` from mirrored constants now
 * UNDERPAYS and gets refunded. `registerOpsBudget` is the contract's own quote,
 * so reading it here means the tests cannot drift from the constant again — and
 * it moves with the live resolver count, exactly as a front end must.
 *
 * `name` is the CANONICAL name; its UTF-8 byte length is the same byte count the
 * contract measures on `rawName`.
 *
 * NOTE: this is the REVEAL budget only. AdminMint / AdminImport / StartAuction
 * still assert the flat `opsBudgetRegister` (they are funded by the admin and
 * covered separately by ADMIN_COMPUTE_BUDGET), so do not use this for those.
 */
export async function registerOps(bc: Blockchain, registrar: Address, name: string): Promise<bigint> {
    const r = await bc.runGetMethod(registrar, 'registerOpsBudget',
        [{ type: 'int', value: BigInt(Buffer.byteLength(name, 'utf8')) } as any]);
    return r.stackReader.readBigNumber();
}

/**
 * R20-5b. THE ADMIN-PATH FLOOR MOVED, AND IT MOVED BY A LOT.
 *
 * `AdminMint` / `AdminImport` / `StartAuction` assert
 * `value >= opsBudgetRegister(resolvers, hasCollection) + ADMIN_COMPUTE_BUDGET`,
 * and R20-5b took `opsBudgetRegister`'s mint term from `MINT_VALUE` (0.08) to
 * `MINT_VALUE_FUNDED` (0.5 since R22-1/R22-2) so that an ISSUED item arrives holding its whole
 * ten-year record-rent budget — which is what lets a stock wallet write the
 * `wallet` record at its own hardcoded 0.015 (R20-5, R19/T7).
 *
 *   before   0.08  + 0.03 + 4*0.002 + 0.3 = 0.418
 *   R20-5b   0.366 + 0.03 + 4*0.002 + 0.3 = 0.704   (+ 0.012 per resolver)
 *   R22-1    0.5   + 0.03 + 4*0.002 + 0.3 = 0.838   (+ 0.012 per resolver)
 *
 * Every test that funded an admin path with a hardcoded 0.5 or 1 GRAM therefore
 * answers 406 ERR_INSUFFICIENT_PAYMENT, refunded. This constant is deliberately
 * generous rather than exact — it is the "this call is not the thing under
 * test" value. A test that IS about the floor must quote
 * `registerOpsBudget` and add `ADMIN_COMPUTE_BUDGET`, never mirror either.
 */
export const ADMIN_COMPUTE_BUDGET = 300000000n;      // contracts/emoji_registrar_v4.tolk
export const ADMIN_PATH_VALUE = GRAM('1.2');         // ~1.7x the 3-resolver floor

/**
 * R13-1: the per-byte term alone, for tests that must show the delta explicitly.
 *
 * R14B1-15: raised 1,600,000 -> 2,000,000. The old value was justified against
 * `assertCanonicalName` in isolation ("4,000 gas/byte, ~1.24x the measured
 * 3,215"); the MARGINAL cost of one more name byte to the whole Reveal
 * transaction — the walk plus the wider cells it drags through hashing, minting
 * and the resolver fan-out — measures 0.001594 GRAM/byte, a 0.4% margin. Mirror
 * of REGISTER_COMPUTE_PER_BYTE in contracts/emoji_registrar_v4.tolk.
 */
// R21-I5. THIS WAS A SECOND COPY OF A CONTRACT CONSTANT AND IT WAS FREE TO DRIFT.
//
// `registerOps()` twenty lines above already shows the right pattern — ask the
// chain for its own budget — and the whole docstring above says "mirror of
// REGISTER_COMPUTE_PER_BYTE in contracts/emoji_registrar_v4.tolk", i.e. it
// announces itself as a copy. R13-1 is the finding that punished exactly this
// (a mirrored ops constant that no longer matched), and R14B1-15 had to hand-edit
// this line when the contract moved 1,600,000 -> 2,000,000. Nothing would have
// failed if that edit had been forgotten.
//
// The per-byte term is now DERIVED from the contract: `registerOpsBudget(n)` is
// `flat + n * perByte`, so differencing two calls cancels the flat part exactly.
export async function registerComputePerByte(bc: Blockchain, registrar: Address): Promise<bigint> {
    const at = async (n: number) => (await bc.runGetMethod(registrar, 'registerOpsBudget',
        [{ type: 'int', value: BigInt(n) } as any])).stackReader.readBigNumber();
    const [flat, hundred] = [await at(0), await at(100)];
    return (hundred - flat) / 100n;
}
/** The per-byte ops term for one name, asked of the chain rather than mirrored. */
export async function perByteOps(bc: Blockchain, registrar: Address, name: string): Promise<bigint> {
    return BigInt(Buffer.byteLength(name, 'utf8')) * await registerComputePerByte(bc, registrar);
}

/**
 * R24-5. THE ACCOUNT'S OWN CELL BUDGET, ASKED OF THE CHAIN.
 *
 * `stateBudget()` returns `(used, ceiling, hardWall, names, commitments, lots)`
 * and it is the same read a monitor makes — `used` approaching `ceiling` is the
 * weeks-of-warning signal, and the three population counts say WHICH of the
 * three is growing. Same discipline as `registerOps` above: the numbers are
 * DERIVED from the contract rather than mirrored here, because R24-5's whole
 * point is that a static mirror of a capacity bound cannot track three
 * populations that move independently.
 *
 * All six values are small by construction — `hardWall` is TON config 43's
 * 65,536 and the counts are uint32 — so `number` is the honest type; nothing
 * here can approach 2^53.
 */
export interface StateBudget {
    /** estimated account-state cells in use */
    used: number;
    /** STATE_CELL_CEILING — issuance is refused (482) at or past this */
    ceiling: number;
    /** MAX_ACC_STATE_CELLS — TON config 43, where the action phase fails with 50 */
    hardWall: number;
    names: number;
    commitments: number;
    lots: number;
}
export async function stateBudget(bc: Blockchain, registrar: Address): Promise<StateBudget> {
    const r = await bc.runGetMethod(registrar, 'stateBudget', []);
    return {
        used: r.stackReader.readNumber(),
        ceiling: r.stackReader.readNumber(),
        hardWall: r.stackReader.readNumber(),
        names: r.stackReader.readNumber(),
        commitments: r.stackReader.readNumber(),
        lots: r.stackReader.readNumber(),
    };
}

// V7-29: `registrar` is REQUIRED — an attestation is only valid for the one
// registrar it names. Passing the wrong address produces a signature that is
// rejected with 402, which is exactly the property under test.
// R14-1: `purpose` names the ISSUANCE PATH and defaults to `reveal`, which is
// what the overwhelming majority of call sites here want. A signature minted for
// one path is now REFUSED with 402 on the other three — deliberately — so a
// StartAuction / AdminMint / AdminImport test MUST pass ATT_PURPOSE explicitly.
// See the ATT_PURPOSE note in wrappers/EmojiRegistrarV4.ts for the finding.
// R14B1-16: `validUntil` no longer defaults to 4102444800 (the year 2100). The
// chain caps the window at MAX_SIG_WINDOW = 3600 seconds on all four
// signature-verifying paths, because an unbounded window made every reveal's
// signature — which sits in a public message body — a reusable coupon for the
// same name's next registration. Measured: harvested from a successful reveal,
// replayed a year later after the name lapsed, name taken, signer never
// contacted. See `sigUntil` below.
// R24-1: `boundSender` is REQUIRED and follows `registrar` for the same reason
// `registrar` is required — an attestation that names neither a deployment nor a
// spender is a bearer credential, and a failed Reveal publishes the signature in
// the clear on ~15 refund paths without consuming it. Pass the address that will
// SEND the message the signature is spent on: the buyer for `Reveal`, the admin
// for `StartAuction` / `AdminMint` / `AdminImport`. `parties.newOwner` is still
// UNSIGNED, so a test that gifts a name (pay from A, deliver to B) binds A.
// Anything else fails the contract's existing `isSignatureValid` and comes back
// as the existing 402 — refunded on Reveal, thrown on the three admin doors.
export function attest(nameHash: bigint, emojiCount: number, content: Cell,
                       secretKey: Buffer, validUntil = defaultSigValidUntil(),
                       registrar: Address, boundSender: Address, policyHash: bigint = 0n,
                       purpose: number = ATT_PURPOSE.reveal) {
    return signAttestationV2(nameHash, emojiCount, content, secretKey, validUntil, registrar,
                             boundSender, policyHash, purpose);
}
export { ATT_PURPOSE };

/**
 * R14B1-16. A VALID ATTESTATION WINDOW FOR THE CHAIN A TEST IS DRIVING.
 *
 * `deployStack` points the wrapper's default clock at the chain it just created,
 * so `signAttestationV2(...)` and `attest(...)` with no explicit window already do
 * the right thing. This helper exists for the two cases where that is not enough:
 *
 *   1. a call site that passes the window EXPLICITLY (there were 220 of them, all
 *      carrying the literal 4102444800), and
 *   2. a suite that holds SEVERAL chains alive at once. `setAttestationClock`
 *      keeps only the most recent, so a suite that builds a second stack and then
 *      signs for the first will produce a window measured against the wrong clock
 *      and get 425. Pass the chain you mean: `sigUntil(bc)`.
 *
 * The window is half the on-chain ceiling, so a test may advance the clock by up
 * to 30 minutes between signing and revealing and still be inside it.
 */
export function sigUntil(bc?: { now?: number | null }): number {
    const now = typeof bc?.now === 'number' ? bc.now : attestationNow();
    return now + SIG_WINDOW_DEFAULT;
}
/** The on-chain ceiling itself — MAX_SIG_WINDOW in emoji_registrar_v4.tolk. */
export const MAX_SIG_WINDOW = 3600;

export { regNameHash, nameCell, uriSuffixCell };

// ---- assertion helpers (no @ton/test-utils matchers; vitest-safe) ----

/** Exit code of the compute phase of the tx delivered to `to` (last match). */
export function exitOf(res: any, to: Address): number | undefined {
    let out: number | undefined;
    for (const t of res.transactions) {
        if (t.inMessage?.info?.dest?.toString() === to.toString()) {
            out = (t.description as any)?.computePhase?.exitCode;
        }
    }
    return out;
}

/** Every value sent from `from` to `to` across the whole result. */
export function valuesSent(res: any, from: Address, to: Address): bigint[] {
    const out: bigint[] = [];
    for (const t of res.transactions) {
        for (const m of t.outMessages.values()) {
            if (t.address.toString(16).padStart(64, '0') === from.hash.toString('hex')
                && m.info.dest?.toString() === to.toString()) {
                out.push((m.info as any).value?.coins ?? 0n);
            }
        }
    }
    return out;
}

export function totalReceived(res: any, who: Address): bigint {
    let sum = 0n;
    for (const t of res.transactions) {
        for (const m of t.outMessages.values()) {
            if (m.info.dest?.toString() === who.toString()) sum += (m.info as any).value?.coins ?? 0n;
        }
    }
    return sum;
}

/**
 * R8-12. The paid handlers no longer THROW on the four realistic user failures —
 * they refund the payment and return exit 0, because a thrown error keeps the
 * money when the sender stripped the bounce flag (verified live: OpenMask does).
 *
 * So "was this rejected, and why" is now read off the refund message rather than
 * off an exit code. Returns the reason code, or null if no rejection refund was
 * emitted to `to`.
 */
export const OP_REJECTED_REFUND = 0x7e3a11c5;

export function rejectionReason(r: { transactions: any[] }, to: Address): number | null {
    for (const t of r.transactions) {
        for (const m of (t.outMessages?.values?.() ?? [])) {
            const info: any = (m as any).info;
            if (info?.dest?.toString() !== to.toString()) continue;
            const sl = ((m as any).body as Cell).beginParse();
            if (sl.remainingBits < 96) continue;
            if (sl.loadUint(32) !== OP_REJECTED_REFUND) continue;
            sl.loadUint(64);
            return sl.loadUint(32);
        }
    }
    return null;
}

/**
 * R10-1. "Was this rejected, and with what code" — INDEPENDENT OF MECHANISM.
 *
 * R10-1 converted the remaining paid-handler guards (Reveal availability, the whole
 * of RenewName, MakePermanent and SettleAuction) from `throw` to refund-and-return,
 * because a throw only refunds when the sender set the bounce flag and real wallets
 * strip it. That moves the reason from the compute exit code into the RejectedRefund
 * body, which is invisible to `exitOf`.
 *
 * A test should assert WHAT was refused, not HOW the contract signalled it, so this
 * returns the refund reason when there is one and the compute exit code otherwise.
 * Use it for any "this must be rejected with code N" assertion on a paid op; keep
 * `exitOf` for asserting a SUCCESS (exit 0) or an admin-only throw.
 */
export function rejectionCode(r: { transactions: any[] }, contract: Address,
                              sender: Address): number | undefined {
    const refunded = rejectionReason(r, sender);
    if (refunded !== null) return refunded;
    return exitOf(r, contract);
}

/**
 * R10-1. Same idea as `rejectionCode` but keyed only on the CONTRACT, so it is a
 * drop-in for `exitOf` in suites that assert refusal codes without threading the
 * sender through. Returns the reason of any RejectedRefund the contract emitted,
 * else the compute exit code (so successes still report 0).
 */
export function exitOrRefusal(r: { transactions: any[] }, contract: Address): number | undefined {
    for (const t of r.transactions) {
        if ((t as any).address?.toString(16).padStart(64, '0') !== contract.hash.toString('hex')) continue;
        for (const m of ((t as any).outMessages?.values?.() ?? [])) {
            const sl = ((m as any).body as Cell)?.beginParse?.();
            if (!sl || sl.remainingBits < 96) continue;
            if (sl.loadUint(32) !== OP_REJECTED_REFUND) continue;
            sl.loadUint(64);
            return sl.loadUint(32);
        }
    }
    return exitOf(r, contract);
}
