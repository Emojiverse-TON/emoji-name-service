// R17 send-mode / reserve-mode harness.
//
// Nothing here is imported from another auditor's spec except tests/_fixture.ts
// (the repo's own green-baseline fixture) and a verbatim copy of the mainnet fee
// patch that tests/R11Operability.spec.ts §E and audit/round16/refute-high/_rig.ts
// both use (config params 21 and 25).
import { Address, Cell, Dictionary, beginCell, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { readFileSync } from 'fs';

// R23 — the pessimistic row, by name. Send modes decide WHO pays the forward
// fee, which is exactly the term the 2026-04-29 cut moved, so this folder keeps
// the 6x row: a mode that funds its own send at lump 400,000 funds it at 66,667.
// See tests/_chainfees.ts.
import { legacyFees } from '../../../tests/_chainfees';
export { legacyFees };

// ---------------------------------------------------------------------------
// phase readers — an IGNORE_ERRORS drop is invisible to exit codes by design
// ---------------------------------------------------------------------------
export interface Phases {
    exit: number | undefined;
    aborted: boolean | undefined;
    actionSuccess: boolean | undefined;
    actionCode: number | undefined;
    totalActions: number | undefined;
    skipped: number | undefined;
    bounced: boolean;
}

function readTx(t: any, bouncedTo: Address | undefined): Phases {
    const d: any = t.description;
    return {
        exit: d?.computePhase?.exitCode,
        aborted: d?.aborted,
        actionSuccess: d?.actionPhase?.success,
        actionCode: d?.actionPhase?.resultCode,
        totalActions: d?.actionPhase?.totalActions,
        skipped: d?.actionPhase?.skippedActions,
        bounced: false,
    };
}

/** Phases of the LAST transaction delivered to `to`, plus whether it bounced. */
export function phases(res: any, to: Address): Phases {
    let out: Phases = { exit: undefined, aborted: undefined, actionSuccess: undefined,
                        actionCode: undefined, totalActions: undefined, skipped: undefined,
                        bounced: false };
    for (const t of res.transactions) {
        if (t.inMessage?.info?.dest?.toString() !== to.toString()) continue;
        out = readTx(t, undefined);
        let b = false;
        for (const m of t.outMessages.values()) {
            if ((m.info as any)?.bounced === true) b = true;
        }
        out.bounced = b;
    }
    return out;
}

/** Did `to` emit (or receive) any bounced message in this result? */
export function bounceBack(res: any, to: Address): bigint {
    let sum = 0n;
    for (const t of res.transactions) {
        for (const m of t.outMessages.values()) {
            const info: any = m.info;
            if (info?.bounced === true && info?.dest?.toString() === to.toString()) {
                sum += info.value?.coins ?? 0n;
            }
        }
    }
    return sum;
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

/** FAILURE INJECTION. Rewrites only the balance of an existing account. */
export async function setBal(bc: Blockchain, a: Address, v: bigint) {
    const c = await bc.getContract(a);
    c.balance = v;
}

export async function getInt(bc: Blockchain, a: Address, m: string, args: bigint[] = []): Promise<bigint> {
    const r = await bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: v })) as any);
    return r.stackReader.readBigNumber();
}

export const g = (n: bigint | undefined) => n === undefined ? 'n/a' : (Number(n) / 1e9).toFixed(9);
export const GR = (n: string | number) => toNano(n);
export type TC = SandboxContract<TreasuryContract>;

// ---------------------------------------------------------------------------
// static send/reserve census — parsed straight out of contracts/*.tolk
// ---------------------------------------------------------------------------
export const SEND_FLAGS: Record<string, number> = {
    SEND_MODE_REGULAR: 0,
    SEND_MODE_PAY_FEES_SEPARATELY: 1,
    SEND_MODE_IGNORE_ERRORS: 2,
    SEND_MODE_DESTROY: 32,
    SEND_MODE_BOUNCE_ON_ACTION_FAIL: 16,
    SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE: 64,
    SEND_MODE_CARRY_ALL_BALANCE: 128,
};
export const RESERVE_FLAGS: Record<string, number> = {
    RESERVE_MODE_EXACT_AMOUNT: 0,
    RESERVE_MODE_ALL_BUT_AMOUNT: 1,
    RESERVE_MODE_AT_MOST: 2,
    RESERVE_MODE_BOUNCE_ON_ACTION_FAIL: 16,
};

export interface SendSite { file: string; line: number; expr: string; mode: number; flags: string[]; }
export interface ReserveSite { file: string; line: number; expr: string; mode: number; flags: string[]; }

const CONTRACTS = ['emoji_registrar_v4', 'emoji_nft_collection', 'emoji_nft_item',
                   'emoji_resolver_v2', 'mock_registrar', 'dns_parent', 'dns_probe'];

function stripComments(line: string): string {
    const i = line.indexOf('//');
    return i >= 0 ? line.slice(0, i) : line;
}

export function censusSends(): SendSite[] {
    const out: SendSite[] = [];
    for (const f of CONTRACTS) {
        const src = readFileSync(`contracts/${f}.tolk`, 'utf-8').split('\n');
        src.forEach((raw, i) => {
            const line = stripComments(raw);
            const m = line.match(/\.send\(([^)]*)\)/);
            if (!m) return;
            const expr = m[1].trim();
            const flags = expr.split('|').map(s => s.trim());
            let mode = 0;
            for (const fl of flags) {
                if (/^\d+$/.test(fl)) { mode |= parseInt(fl, 10); continue; }
                if (!(fl in SEND_FLAGS)) throw new Error(`unknown send flag ${fl} at ${f}:${i + 1}`);
                mode |= SEND_FLAGS[fl];
            }
            out.push({ file: `contracts/${f}.tolk`, line: i + 1, expr, mode, flags });
        });
    }
    return out;
}

export function censusReserves(): ReserveSite[] {
    const out: ReserveSite[] = [];
    for (const f of CONTRACTS) {
        const src = readFileSync(`contracts/${f}.tolk`, 'utf-8').split('\n');
        src.forEach((raw, i) => {
            const line = stripComments(raw);
            const m = line.match(/reserveGramsOnBalance\(([^;]*)\)\s*;/);
            if (!m) return;
            const args = m[1];
            const modeExpr = args.split(',').pop()!.trim();
            const flags = modeExpr.split('|').map(s => s.trim());
            let mode = 0;
            for (const fl of flags) {
                if (/^\d+$/.test(fl)) { mode |= parseInt(fl, 10); continue; }
                if (!(fl in RESERVE_FLAGS)) throw new Error(`unknown reserve flag ${fl} at ${f}:${i + 1}`);
                mode |= RESERVE_FLAGS[fl];
            }
            out.push({ file: `contracts/${f}.tolk`, line: i + 1, expr: args.trim(), mode, flags });
        });
    }
    return out;
}

/** Every raw-action primitive Tolk exposes, so the census cannot miss a site. */
export function censusRawPrimitives(): { file: string; line: number; text: string }[] {
    const pats = [/\bsendRawMessage\b/, /\bsend_raw_message\b/, /\bsendMessage\b/,
                  /\bsetGasLimit\b/, /\bcommitContractDataAndActions\b/, /\bSETCODE\b/,
                  /\bsetContractCodePostponed\b/, /\bcreateOutAction\b/, /\bRAWRESERVE\b/,
                  /\breserveExtraCurrenciesOnBalance\b/];
    const out: { file: string; line: number; text: string }[] = [];
    for (const f of CONTRACTS) {
        const src = readFileSync(`contracts/${f}.tolk`, 'utf-8').split('\n');
        src.forEach((raw, i) => {
            const line = stripComments(raw);
            for (const p of pats) if (p.test(line)) out.push({ file: `contracts/${f}.tolk`, line: i + 1, text: line.trim() });
        });
    }
    return out;
}

export function decompose(mode: number): string {
    const names: string[] = [];
    if (mode & 1) names.push('PAY_FEES_SEPARATELY(+1)');
    if (mode & 2) names.push('IGNORE_ERRORS(+2)');
    if (mode & 16) names.push('BOUNCE_ON_ACTION_FAIL(+16)');
    if (mode & 32) names.push('DESTROY(+32)');
    if (mode & 64) names.push('CARRY_ALL_REMAINING_MESSAGE_VALUE(64)');
    if (mode & 128) names.push('CARRY_ALL_BALANCE(128)');
    if (names.length === 0) names.push('REGULAR(0)');
    return names.join(' ');
}
