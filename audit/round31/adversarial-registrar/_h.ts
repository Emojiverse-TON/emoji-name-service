// R31 adversarial-registrar shared harness.
//
// Deploys ONLY the registrar (get methods need nothing else) from either the
// SHIPPED build/emoji_registrar_v4.boc.b64 or the R30-1-reverted control built by
// _buildprepatch.ts, so every measurement below is a before/after against real
// compiled bytecode rather than a TypeScript re-implementation.
import { Blockchain, TreasuryContract, SandboxContract, internal } from '@ton/sandbox';
import { Address, beginCell, Cell, contractAddress, toNano } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import { readFileSync } from 'fs';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    setAttestationClock,
} from '../../../wrappers/EmojiRegistrarV4';

export const SHIPPED = () => Cell.fromBase64(readFileSync('build/emoji_registrar_v4.boc.b64', 'utf-8'));
export const PREPATCH = () => Cell.fromBase64(
    readFileSync('audit/round31/adversarial-registrar/_prepatch/registrar_prepatch.boc.b64', 'utf-8'));

export interface Reg {
    bc: Blockchain;
    admin: SandboxContract<TreasuryContract>;
    addr: Address;
    signer: ReturnType<typeof keyPairFromSeed>;
}

export async function deployRegistrar(code: Cell): Promise<Reg> {
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    setAttestationClock(bc);
    const admin = await bc.treasury('admin');
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));
    const data = registrarV2StorageCell({
        admin: admin.address,
        config: {
            feeDestination: admin.address,
            signerPublicKey: signer.publicKey,
            nftCollection: null,
            prices: DEFAULT_PRICES,
            commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
            commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
            referralBps: 500,
            partners: [],
        },
        resolvers: [],
    });
    const addr = contractAddress(0, { code, data });
    await bc.sendMessage(internal({
        from: admin.address, to: addr, value: toNano('50'),
        body: beginCell().endCell(), stateInit: { code, data },
    }));
    return { bc, admin, addr, signer };
}

export const nameCell = (s: string) => beginCell().storeBuffer(Buffer.from(s, 'utf-8')).endCell();
export const hex = (s: string) => [...s].map(c => c.codePointAt(0)!.toString(16)).join(' ');

export interface GetRes { exit: number; value: number | null; gas: bigint }

export async function callCheckName(r: Reg, s: string, count: number): Promise<GetRes> {
    try {
        const res = await r.bc.runGetMethod(r.addr, 'checkName', [
            { type: 'cell', cell: nameCell(s) } as any,
            { type: 'int', value: BigInt(count) } as any,
        ]);
        return {
            exit: res.exitCode,
            value: res.exitCode === 0 ? Number((res.stack as any)[0]?.value ?? -1) : null,
            gas: res.gasUsed,
        };
    } catch (e: any) {
        const m = /exit_code: (-?\d+)/.exec(e?.message ?? '');
        return { exit: e?.exitCode ?? (m ? +m[1] : -999), value: null, gas: 0n };
    }
}

export async function callUnits(r: Reg, s: string): Promise<GetRes> {
    try {
        const res = await r.bc.runGetMethod(r.addr, 'emojiUnitsOf', [
            { type: 'cell', cell: nameCell(s) } as any,
        ]);
        return {
            exit: res.exitCode,
            value: res.exitCode === 0 ? Number((res.stack as any)[0]?.value ?? -1) : null,
            gas: res.gasUsed,
        };
    } catch (e: any) {
        const m = /exit_code: (-?\d+)/.exec(e?.message ?? '');
        return { exit: e?.exitCode ?? (m ? +m[1] : -999), value: null, gas: 0n };
    }
}

// ---- the namespace floor, transcribed from isNamespaceCodepoint (line 1715) ----
export function isNamespaceCodepoint(cp: number): boolean {
    if (cp >= 0x1F000) {
        if (cp >= 0x1F300 && cp <= 0x1F550) return true;
        if (cp >= 0x1F56F && cp <= 0x1F64F) return true;
        if (cp >= 0x1F680 && cp <= 0x1F6FC) return true;
        if (cp >= 0x1F90C && cp <= 0x1F9FF) return true;
        if (cp >= 0x1FA70 && cp <= 0x1FAF8) return true;
        if (cp >= 0x1F1E6 && cp <= 0x1F251) return true;
        if (cp >= 0x1F7E0 && cp <= 0x1F7F0) return true;
        if (cp >= 0x1F170 && cp <= 0x1F19A) return true;
        if (cp === 0x1F004 || cp === 0x1F0CF) return true;
        if (cp >= 0xE0062 && cp <= 0xE0063) return true;
        if (cp === 0xE0065 || cp === 0xE0067) return true;
        if (cp === 0xE006C || cp === 0xE006E) return true;
        if (cp >= 0xE0073 && cp <= 0xE0074) return true;
        if (cp === 0xE0077 || cp === 0xE007F) return true;
        return false;
    }
    if (cp >= 0x2000) {
        if (cp >= 0x2600 && cp <= 0x2764) return true;
        if (cp >= 0x2795 && cp <= 0x27BF) return true;
        if (cp >= 0x2194 && cp <= 0x21AA) return true;
        if (cp >= 0x231A && cp <= 0x2328) return true;
        if (cp >= 0x23E9 && cp <= 0x23FA) return true;
        if (cp >= 0x25B6 && cp <= 0x25C0) return true;
        if (cp >= 0x2B05 && cp <= 0x2B1C) return true;
        if (cp >= 0x2B50 && cp <= 0x2B55) return true;
        if (cp >= 0x2122 && cp <= 0x2139) return true;
        if (cp >= 0x203C && cp <= 0x2049) return true;
        if (cp >= 0x3030 && cp <= 0x303D) return true;
        if (cp >= 0x3297 && cp <= 0x3299) return true;
        if (cp === 0x200D) return true;
        if (cp === 0x20E3) return true;
        if (cp === 0x23CF) return true;
        if (cp === 0x24C2) return true;
        if (cp === 0x2934 || cp === 0x2935) return true;
        if (cp === 0xFE0F) return true;
        return false;
    }
    if (cp >= 0x30 && cp <= 0x39) return true;
    if (cp === 0x23 || cp === 0x2A) return true;
    if (cp === 0xA9 || cp === 0xAE) return true;
    return false;
}

export function namespaceCodepoints(): number[] {
    const out: number[] = [];
    for (let cp = 0; cp <= 0x10FFFF; cp++) {
        if (cp >= 0xD800 && cp <= 0xDFFF) continue;
        if (isNamespaceCodepoint(cp)) out.push(cp);
    }
    return out;
}

// ---- the frozen namespace table ----
export function frozenUnitsCp(): number[][] {
    const t = JSON.parse(readFileSync('wrappers/emoji-table.json', 'utf8'));
    // "U+a9" for singletons, "1f170-fe0f" for sequences.
    const cps: number[][] = (t.codepoints as string[]).map(h => [parseInt(h.replace(/^U\+/i, ''), 16)]);
    const seqs: number[][] = (t.sequences as string[]).map(s =>
        s.split('-').map(h => parseInt(h.replace(/^U\+/i, ''), 16)));
    const all = [...cps, ...seqs];
    for (const u of all) for (const c of u) if (!Number.isFinite(c)) throw new Error('bad table entry');
    return all;
}

export function frozenUnits(): string[] {
    return frozenUnitsCp().map(u => u.map(c => String.fromCodePoint(c)).join(''));
}
