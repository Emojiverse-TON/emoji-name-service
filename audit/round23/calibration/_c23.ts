// R23 calibration harness — every funding constant, measured on BOTH rows.
//
// =============================================================================
// WHY THIS FOLDER EXISTS
// =============================================================================
//
// R23 found that the harness had hard-coded a fee schedule which stopped being
// true on 2026-04-29 (see tests/_chainfees.ts for the finding). Correcting the
// label was the easy half. The hard half is the question it raised about every
// funding constant in the system:
//
//     each of these was sized against a MEASURED cost at some past moment, on a
//     fee schedule nobody wrote down, by a round that is now closed.
//
// Three of them had silently stopped being floors by the time R23 looked:
// REGISTER_COMPUTE_PER_BYTE (1.25x -> 0.84x, under water), NOTIFY_MAX (sized
// against a chain constant that moved 6x), and a dead mirror in round17/econ.
// None of the three failed a test, because no test compared a constant to its
// own cost — they compared behaviour to expectations, and the expectations had
// been written at the same time as the constants.
//
// This folder is that missing comparison. For each funding constant it measures
// what the thing actually costs, on both shipped schedules, and asserts the
// constant is a FLOOR WITH HEADROOM over the worse one. It is deliberately not
// a pass/fail of "is the number right" — it PRINTS the headroom multiple every
// run, so a constant drifting toward its cost is visible in CI output long
// before it crosses.
//
// =============================================================================
// WHICH ROW IS "THE WORSE ONE", AND WHY IT IS NOT ALWAYS THE EXPENSIVE ONE
// =============================================================================
//
// For anything the system PAYS FOR — compute, forwarding, a mint hop — the
// pessimistic (pre-2026-04-29, 6x) row is worse, and every headroom assert here
// is against it. A constant that only works at today's prices is a latent bug in
// an immutable contract: fees on TON are a config vote, and this exact row was
// live four months ago.
//
// TEP-62 §1.3 is the exception, and it is why this harness measures both rather
// than just the expensive one. §1.3 obliges the item to send at least
// `in_msg_value - forward_amount - max_tx_gas_price` onward, so it SUBTRACTS a
// chain constant: when gas gets cheaper the floor RISES. The LIVE row is the
// hostile one there. A harness that had only kept the pessimistic row would have
// missed it exactly as thoroughly as the one that only kept the live row did.
import { readFileSync } from 'fs';
import { Address, beginCell, Cell, contractAddress, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import {
    deployStack, registerOps, attest, sigUntil, regNameHash, uriSuffixCell, RES_CODE, Stack,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, addResolverBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { resolverStorageCell } from '../../../wrappers/EmojiResolverV2';
import { announceMinterBody } from '../../../wrappers/EmojiNft';
import {
    FeeSchedule, MAINNET_LIVE, MAINNET_LEGACY_6X, applyFeeSchedule, gasCost, gasBudget,
    maxTxGasPrice, nanotonPerGas, gm,
} from '../../../tests/_chainfees';

export {
    MAINNET_LIVE, MAINNET_LEGACY_6X, applyFeeSchedule, gasCost, gasBudget, maxTxGasPrice,
    nanotonPerGas, gm,
};
export type { FeeSchedule };

/** The two rows every value flow in this folder is exercised at. */
export const ROWS: readonly FeeSchedule[] = [MAINNET_LIVE, MAINNET_LEGACY_6X];
/** The row every "is this funded?" assert is made against. See the header. */
export const WORST = MAINNET_LEGACY_6X;

export const g = gm;
export const pad = (v: unknown, n: number) => String(v).padEnd(n);

// ---------------------------------------------------------------------------
// CONTRACT CONSTANTS, read from the .tolk source rather than mirrored.
// ---------------------------------------------------------------------------
/**
 * R23b: parse the constant out of the contract. R10-9 exists because literal
 * mirrors of these numbers drift; this folder is ABOUT those numbers, so it
 * would be the worst possible place to add eleven more copies.
 */
export function tolkConst(file: string, name: string): bigint {
    const src = readFileSync(`contracts/${file}.tolk`, 'utf-8');
    const m = new RegExp(`\\bconst\\s+${name}\\s*(?::\\s*int\\s*)?=\\s*([0-9_]+)\\s*;`).exec(src);
    if (!m) throw new Error(`contracts/${file}.tolk has no const ${name} — R23 calibration `
        + `cannot measure a constant it cannot find. If it was renamed, rename it here too.`);
    return BigInt(m[1].replace(/_/g, ''));
}

export const REGISTRAR = 'emoji_registrar_v4';
export const ITEM = 'emoji_nft_item';

// ---------------------------------------------------------------------------
// world building
// ---------------------------------------------------------------------------
export interface C23 {
    s: Stack & { admin: SandboxContract<TreasuryContract> };
    bc: Blockchain;
    resolvers: Address[];
}

let saltSeq = 0xC23000n;

export async function world(sched: FeeSchedule, nRes: number, opts: {
    partners?: { addr: Address; bps: number }[]; referralBps?: number;
} = {}): Promise<C23> {
    const s = await deployStack({ fund: '400', withResolver: false, ...opts });
    applyFeeSchedule(s.bc, sched);
    await s.admin.send({ to: s.registrar, value: toNano('0.3'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: toNano('0.3'), body: announceMinterBody() });
    const resolvers: Address[] = [];
    for (let i = 0; i < nRes; i++) {
        const ra = await s.bc.treasury('c23res' + i);
        const data = resolverStorageCell({ admin: ra.address, registrar: s.registrar });
        const addr = contractAddress(0, { code: RES_CODE(), data });
        await s.bc.sendMessage(internal({
            from: s.admin.address, to: addr, value: toNano('5'),
            body: beginCell().endCell(), stateInit: { code: RES_CODE(), data },
        }));
        await s.admin.send({ to: s.registrar, value: toNano('0.3'), body: addResolverBody(addr) });
        resolvers.push(addr);
    }
    return { s, bc: s.bc, resolvers };
}

export interface Bought {
    hash: bigint; item: Address; price: bigint; ops: bigint;
    registrarDelta: bigint; result: any;
}

export async function buy(c: C23, name: string, buyer: SandboxContract<TreasuryContract>,
                          emojiCount = 2, years = 5): Promise<Bought> {
    const { s } = c;
    const hash = regNameHash(name), content = uriSuffixCell(name), salt = saltSeq++;
    await buyer.send({ to: s.registrar, value: toNano('0.2'), body: commitBody(commitmentHash(hash, salt, buyer.address)) });
    s.bc.now! += 120;
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: BigInt(emojiCount) }, { type: 'int', value: BigInt(years) }]))
        .stackReader.readBigNumber();
    const ops = await registerOps(s.bc, s.registrar, name);
    const before = (await s.bc.getContract(s.registrar)).balance;
    const result = await buyer.send({
        to: s.registrar, value: price + ops,
        body: revealBody({
            nameHash: hash, salt, emojiCount, numYears: years, newOwner: buyer.address, name, content,
            signature: attest(hash, emojiCount, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address),
        }),
    });
    const after = (await s.bc.getContract(s.registrar)).balance;
    return { hash, item: s.itemAddr(hash), price, ops, registrarDelta: after - before, result };
}

// ---------------------------------------------------------------------------
// measurement primitives
// ---------------------------------------------------------------------------
export const OP_SYNC_OWNER = 0x4d92bb13, OP_EXCESSES = 0xd53276db;

export const balanceOf = async (bc: Blockchain, a: Address) => (await bc.getContract(a)).balance;

export function exitOf(r: any, to: Address): number | undefined {
    let e: number | undefined;
    for (const t of r.transactions) {
        if (t.inMessage?.info?.dest?.equals?.(to)) e = t.description?.computePhase?.exitCode;
    }
    return e;
}

export function gasAt(r: any, to: Address): bigint {
    let sum = 0n;
    for (const t of r.transactions) {
        if (t.inMessage?.info?.dest?.equals?.(to)) sum += BigInt(t.description?.computePhase?.gasUsed ?? 0);
    }
    return sum;
}

/** Total value of messages `from` emitted carrying opcode `op`. */
export function sentWithOp(r: any, from: Address, op: number): bigint {
    let sum = 0n;
    for (const t of r.transactions) {
        for (const m of t.outMessages.values()) {
            if (!(m.info as any).src?.equals?.(from)) continue;
            const b = m.body.beginParse();
            if (b.remainingBits < 32) continue;
            if (b.preloadUint(32) === op) sum += (m.info as any).value.coins;
        }
    }
    return sum;
}

/** A TEP-62 transfer body, wallet-shaped (no custom payload, empty fwd payload). */
export const transferBody = (newOwner: Address, response: Address, fwd: bigint) =>
    beginCell().storeUint(0x5fcc3d14, 32).storeUint(0n, 64)
        .storeAddress(newOwner).storeAddress(response)
        .storeBit(false).storeCoins(fwd).storeBit(false).endCell();

// ---------------------------------------------------------------------------
// the headroom census
// ---------------------------------------------------------------------------
export interface Headroom {
    what: string; constant: bigint; measured: bigint; row: string; note: string;
}

/**
 * Print one census row and return its multiple. `measured` is the true cost on
 * `row`; the multiple is what the constant buys over it.
 *
 * A multiple below 1.0 means the constant is UNDER WATER on that row — the
 * system completes the operation and pays the difference out of its own float,
 * which is R13-1's finding and the shape R23 found twice more.
 */
export function headroom(h: Headroom): number {
    const x = Number(h.constant) / Number(h.measured);
    const flag = x < 1 ? '  <-- UNDER WATER' : x < 1.25 ? '  <-- thin' : '';
    console.log(`  ${pad(h.what, 30)} const ${g(h.constant)}  cost ${g(h.measured)}`
        + `  ${x.toFixed(2)}x  [${h.row}]${flag}`);
    if (h.note) console.log(`  ${' '.repeat(30)} ${h.note}`);
    return x;
}

/** Wallet transfer constants, as the wallets hard-code them (R19/T7, R20/W3). */
export const WALLETS = {
    tonkeeper: toNano('0.05'),      // nftTransferBase
    myTonWallet: toNano('0.1'),     // NFT_TRANSFER_AMOUNT
    // R29 CORRECTION — was toNano('1.0'), transcribed from the DEPRECATED
    // nft-fixprice-sale-v3.fc. v3r3 and v4r1 both use min_gas_amount = 0.1 TON,
    // and R29/GG-1 measured the buy leg delivering 0.098933 to our item against
    // getgems' hash-verified production bytecode. A funding census calibrated
    // against 1.0 was checking a headroom no real leg has.
    getGemsSaleLeg: 98933n * 1000n,
    /** the pre-R29 figure, kept so the correction stays visible in a census row. */
    getGemsSaleLegLegacyV3: toNano('1.0'),
};

/** A pool of distinct 2-emoji names, so no two measurements collide on a hash. */
const POOL = ['\u{1F680}', '\u{1F319}', '\u{1F31F}', '\u{1F984}', '\u{1F438}', '\u{1F436}',
    '\u{1F431}', '\u{1F98A}', '\u{1F451}', '\u{1F3A8}', '\u{1F3AD}', '\u{1F525}',
    '\u{1F308}', '\u{1F30D}', '\u{1F349}', '\u{1F34A}'];
let nameSeq = 0;
export const nextName = () => POOL[nameSeq % 16] + POOL[Math.floor(nameSeq++ / 16) % 16];

/**
 * A distinct name of EXACTLY `n` emoji.
 *
 * V7-28 bounds the attested tier against the real bytes of the name, so a
 * tier-7 attestation on a 2-emoji name is refused (exit 0 + full refund, which
 * reads as a pass if you only check the exit code). Tier measurements must
 * therefore build a name of the matching length rather than reuse `nextName`.
 */
export function nameWithEmoji(n: number): string {
    let s = '';
    for (let i = 0; i < n; i++) s += POOL[(nameSeq + i * 3) % 16];
    nameSeq += 1;
    return s;
}
