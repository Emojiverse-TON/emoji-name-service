// Independent harness for the R16 "policy-abort refund is dropped" verification.
// Nothing here is imported from another auditor's spec: the only shared code is
// the repo's own tests/_fixture.ts (which the green 1,403-test baseline uses) and
// the fee schedule, which since R23 comes from tests/_chainfees.ts rather than
// from a twelfth verbatim copy of the patch in tests/R11Operability.spec.ts §E.
import { Address, Cell, Dictionary, beginCell, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';

// R23 — the pessimistic (pre-2026-04-29) basechain row, asked for by name.
//
// P1-P7 refute a HIGH claim about outbid solvency, and a refutation is only
// worth anything at the schedule that makes the claim easiest to prove — the
// expensive one. Param 24 (masterchain) was NOT part of the 2026-04-29 cut, so
// `mainnetMasterchainFwd` is a no-op on the sandbox default; it stays because
// P1.0 exists to say that was checked rather than assumed.
import { legacyFees, applyMasterchainFwd, readFwdPrices } from '../../../tests/_chainfees';
export { legacyFees };
/** Read a msg_forward_prices param (24 = masterchain, 25 = basechain). */
export const fwdPrices = (bc: Blockchain, id: 24 | 25) => readFwdPrices(bc, id);
/** Real TON mainnet param 24 (masterchain msg prices), for honesty about the mc claim. */
export const mainnetMasterchainFwd = applyMasterchainFwd;

// ---------------------------------------------------------------------------
// phase readers — an IGNORE_ERRORS drop is invisible to exit codes by design
// ---------------------------------------------------------------------------
export interface Phases {
    exit: number | undefined;
    actionSuccess: boolean | undefined;
    actionCode: number | undefined;
    totalActions: number | undefined;
    skipped: number | undefined;
    gasUsed: bigint | undefined;
    aborted: boolean | undefined;
}

/** Phases of the LAST transaction delivered to `to`. */
export function phases(res: any, to: Address): Phases {
    let out: Phases = { exit: undefined, actionSuccess: undefined, actionCode: undefined,
                        totalActions: undefined, skipped: undefined, gasUsed: undefined,
                        aborted: undefined };
    for (const t of res.transactions) {
        if (t.inMessage?.info?.dest?.toString() !== to.toString()) continue;
        const d: any = t.description;
        out = {
            exit: d?.computePhase?.exitCode,
            actionSuccess: d?.actionPhase?.success,
            actionCode: d?.actionPhase?.resultCode,
            totalActions: d?.actionPhase?.totalActions,
            skipped: d?.actionPhase?.skippedActions,
            gasUsed: d?.computePhase?.gasUsed,
            aborted: d?.aborted,
        };
    }
    return out;
}

export function received(res: any, who: Address): bigint {
    let sum = 0n;
    for (const t of res.transactions) {
        for (const m of t.outMessages.values()) {
            if (m.info.dest?.toString() === who.toString()) sum += (m.info as any).value?.coins ?? 0n;
        }
    }
    return sum;
}

export async function bal(bc: Blockchain, a: Address): Promise<bigint> {
    return (await bc.getContract(a)).balance;
}

export async function getInt(bc: Blockchain, a: Address, m: string, args: bigint[] = []): Promise<bigint> {
    const r = await bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: v })) as any);
    return r.stackReader.readBigNumber();
}

export const g = (n: bigint) => (Number(n) / 1e9).toFixed(9);
export const GR = (n: string | number) => toNano(n);
export type TC = SandboxContract<TreasuryContract>;
