// R30 · ECONOMIC + GRIEFING AUDIT — shared rig.
//
// Everything here is measured, never estimated. The rig deploys the same four
// contracts CI builds, wires them the way deploy-localnet does, and exposes:
//
//   * `rig(sched)`      — a stack at a chosen fee schedule
//   * `ledger()`        — a per-address value ledger over a result tree, so a
//                         conservation claim is arithmetic rather than prose
//   * `SYNTH_*`         — synthetic fee schedules for the drift question (#4)
//
// The synthetic rows exist because the repo ships two (LIVE, LEGACY_6X) and the
// question asked is "what if TON moves this by 2x / 6x / 0.1x after we deploy".
// A config vote is a vote; nothing pins it to the two rows that have happened.
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, Cell, beginCell, toNano } from '@ton/core';
import {
    deployStack, wireCollection, registerOps, attest, sigUntil, regNameHash,
    uriSuffixCell, GRAM, YEAR, GRACE, Stack, exitOf, ITEM_CODE,
} from '../../../tests/_fixture';
import {
    applyFeeSchedule, MAINNET_LIVE, MAINNET_LEGACY_6X, FeeSchedule, gm,
    PRICE_SCALE, gasCost, maxTxGasPrice,
} from '../../../tests/_chainfees';
import {
    commitBody, commitmentHash, revealBody, renewV2Body, setNormalizationPolicyBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { setResolverBody, itemAddress } from '../../../wrappers/EmojiNft';
import { policyHash } from '../../../wrappers/normalization';

export { GRAM, YEAR, GRACE, gm, MAINNET_LIVE, MAINNET_LEGACY_6X, gasCost, maxTxGasPrice };
export const log = (s: string) => console.log('  ' + s);

// ---------------------------------------------------------------------------
// SYNTHETIC FEE SCHEDULES — the config votes that have NOT happened.
//
// Scaling is applied to the three PRICE fields only (flat_gas_price, gas_price,
// and the three forward prices), exactly the way `applyFeeSchedule` does and
// exactly the way the 2026-04-29 cut did. Limits are untouched, so nothing here
// changes what is ALLOWED, only what it costs.
// ---------------------------------------------------------------------------
export function scale(base: FeeSchedule, num: bigint, den: bigint, name: string): FeeSchedule {
    const s = (v: bigint) => v * num / den;
    return {
        name,
        gas: {
            flatGasLimit: base.gas.flatGasLimit,
            flatGasPrice: s(base.gas.flatGasPrice),
            gasPrice: s(base.gas.gasPrice),
            gasLimit: base.gas.gasLimit,
        },
        fwd: { lump: s(base.fwd.lump), bit: s(base.fwd.bit), cell: s(base.fwd.cell) },
    };
}

/** 2x the live row. */
export const SYNTH_2X = scale(MAINNET_LIVE, 2n, 1n, 'synthetic 2x live');
/** 12x the live row = 2x the pre-2026-04-29 row. */
export const SYNTH_12X = scale(MAINNET_LIVE, 12n, 1n, 'synthetic 12x live (2x legacy)');
/** 0.1x the live row — the "gas got even cheaper" vote. */
export const SYNTH_0_1X = scale(MAINNET_LIVE, 1n, 10n, 'synthetic 0.1x live');
/** 30x the live row = 5x legacy. Where does it actually snap? */
export const SYNTH_30X = scale(MAINNET_LIVE, 30n, 1n, 'synthetic 30x live (5x legacy)');

export const DRIFT_ROWS: readonly FeeSchedule[] = [
    SYNTH_0_1X, MAINNET_LIVE, SYNTH_2X, MAINNET_LEGACY_6X, SYNTH_12X, SYNTH_30X,
];

// ---------------------------------------------------------------------------
export interface Rig extends Stack {
    alice: SandboxContract<TreasuryContract>;
    bob: SandboxContract<TreasuryContract>;
    mallory: SandboxContract<TreasuryContract>;
    sched: FeeSchedule;
    policy: bigint;
}

export async function rig(o: {
    sched?: FeeSchedule; fund?: string; withResolver?: boolean;
    partners?: { addr: Address; bps: number }[]; referralBps?: number;
} = {}): Promise<Rig> {
    const sched = o.sched ?? MAINNET_LIVE;
    const s = await deployStack({
        withResolver: o.withResolver ?? false, fund: o.fund ?? '50',
        partners: o.partners, referralBps: o.referralBps,
    });
    applyFeeSchedule(s.bc, sched);
    await wireCollection(s);
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: setResolverBody(s.collection) });
    await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
        body: setNormalizationPolicyBody(policyHash()) });
    const policy = (await s.bc.runGetMethod(s.registrar, 'normalizationPolicy', []))
        .stackReader.readBigNumber();
    return {
        ...s, sched, policy,
        alice: await s.bc.treasury('alice'),
        bob: await s.bc.treasury('bob'),
        mallory: await s.bc.treasury('mallory'),
    };
}

export async function getStack(bc: Blockchain, at: Address, m: string, a: bigint[] = []) {
    return (await bc.runGetMethod(at, m, a.map(v => ({ type: 'int', value: v } as any)))).stackReader;
}
export const getInt = async (bc: Blockchain, at: Address, m: string, a: bigint[] = []) =>
    (await getStack(bc, at, m, a)).readBigNumber();
export const getAddrOpt = async (bc: Blockchain, at: Address, m: string, a: bigint[] = []) =>
    (await getStack(bc, at, m, a)).readAddressOpt();

export const balOf = async (bc: Blockchain, at: Address) => (await bc.getContract(at)).balance;
export const stateOf = async (bc: Blockchain, at: Address) =>
    (await bc.getContract(at)).accountState?.type ?? 'none';

/** Commit -> reveal, funded from the chain's own quotes. Returns the whole trace. */
export async function register(r: Rig, o: {
    name: string; units: number; years?: number;
    buyer?: SandboxContract<TreasuryContract>; salt?: bigint;
    owner?: Address; referrer?: Address; extra?: bigint;
}) {
    const buyer = o.buyer ?? r.alice;
    const years = o.years ?? 1;
    const nameHash = regNameHash(o.name);
    const salt = o.salt ?? 0xd0f1n;
    const content = uriSuffixCell(o.name);
    const price = await getInt(r.bc, r.registrar, 'priceRegister', [BigInt(o.units), BigInt(years)]);
    const ops = await registerOps(r.bc, r.registrar, o.name);
    const commit = await buyer.send({ to: r.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)) });
    r.bc.now! += 120;
    const value = price + ops + (o.extra ?? 0n);
    const reveal = await buyer.send({ to: r.registrar, value,
        body: revealBody({
            nameHash, salt, emojiCount: o.units, numYears: years,
            newOwner: o.owner ?? buyer.address, name: o.name, content,
            referrer: o.referrer,
            sigValidUntil: sigUntil(r.bc),
            signature: attest(nameHash, o.units, content, r.signer.secretKey,
                              sigUntil(r.bc), r.registrar, buyer.address, r.policy),
        }) });
    return {
        nameHash, item: r.itemAddr(nameHash), price, ops, commit, reveal, content, value,
        exit: exitOf(reveal, r.registrar),
    };
}

// ---------------------------------------------------------------------------
// THE LEDGER. A conservation claim, as arithmetic.
// ---------------------------------------------------------------------------
export interface Flow { op: number; src: string; dest: string; value: bigint; bounced: boolean }

/** every internal message in a result tree, with op/src/dest/value/bounced. */
export function flows(res: any): Flow[] {
    const out: Flow[] = [];
    for (const t of res.transactions)
        for (const m of t.outMessages.values()) {
            const info: any = m.info;
            if (info?.type !== 'internal') continue;
            const sl = (m.body as Cell).beginParse();
            out.push({
                op: sl.remainingBits >= 32 ? sl.preloadUint(32) : -1,
                src: info.src?.toString() ?? '?',
                dest: info.dest?.toString() ?? '?',
                value: info.value?.coins ?? 0n,
                bounced: !!info.bounced,
            });
        }
    return out;
}

/** in / out / fees for one address across a whole result tree. */
export function ledger(res: any, at: Address) {
    const a = at.toString();
    let received = 0n, sent = 0n, fees = 0n, gas = 0n;
    for (const t of res.transactions) {
        const inInfo: any = t.inMessage?.info;
        if (inInfo?.dest?.toString() === a) {
            if (inInfo.type === 'internal') received += inInfo.value?.coins ?? 0n;
            fees += t.totalFees?.coins ?? 0n;
            const d: any = t.description;
            gas += BigInt(d?.computePhase?.gasUsed ?? 0);
        }
        for (const m of t.outMessages.values()) {
            const info: any = m.info;
            if (info?.type === 'internal' && info.src?.toString() === a)
                sent += info.value?.coins ?? 0n;
        }
    }
    return { received, sent, fees, gas, net: received - sent - fees };
}

export function txsTo(res: any, to: Address) {
    return res.transactions.filter((t: any) => t.inMessage?.info?.dest?.equals?.(to));
}
export function verdict(res: any, to: Address) {
    const all = txsTo(res, to);
    const t = all[all.length - 1];
    if (!t) return { exit: undefined as number | undefined, action: undefined as number | undefined,
                     aborted: undefined as boolean | undefined, bounced: false, n: 0 };
    const d: any = t.description;
    return {
        exit: d?.computePhase?.exitCode as number | undefined,
        action: d?.actionPhase?.resultCode as number | undefined,
        aborted: !!d?.aborted,
        bounced: !!t.inMessage?.info?.bounced,
        n: all.length,
    };
}
/** the gas ONE address burned across a tree, summed. */
export function gasAt(res: any, at: Address): bigint {
    let g = 0n;
    for (const t of res.transactions) {
        if (t.inMessage?.info?.dest?.toString() !== at.toString()) continue;
        const d: any = t.description;
        g += BigInt(d?.computePhase?.gasUsed ?? 0);
    }
    return g;
}

export { itemAddress, ITEM_CODE, beginCell, toNano, Address, Cell, exitOf, regNameHash,
         uriSuffixCell, commitBody, commitmentHash, revealBody, renewV2Body, policyHash,
         attest, sigUntil, registerOps, applyFeeSchedule, PRICE_SCALE };
