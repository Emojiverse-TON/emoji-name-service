// Shared helpers for the R16 DNS-surface audit. Additive only.
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Stack, GRAM, exitOrRefusal, sigUntil } from '../../../tests/_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody,
    signAttestationV2,
} from '../../../wrappers/EmojiRegistrarV4';

export const Z = Buffer.from([0]);
export const subOf = (b: Buffer) => beginCell().storeBuffer(b).endCell();
/** zone-table client shape: the parent stripped the suffix and asks "\0<label>\0" */
export const zoneQuery = (n: string) => Buffer.concat([Z, Buffer.from(n, 'utf8'), Z]);
/** `.ton` DOMAIN ITEM shape: the parent ate the separator and hands "<label>\0" bare */
export const bareQuery = (n: string) => Buffer.concat([Buffer.from(n, 'utf8'), Z]);
/** root-walking client shape: "\0emoji\0<label>\0" */
export const rootQuery = (n: string) =>
    Buffer.concat([Z, Buffer.from('emoji', 'utf8'), Z, Buffer.from(n, 'utf8'), Z]);

export const g = (n: bigint) => (Number(n) / 1e9).toFixed(9);

export interface DnsAnswer { bits: number; cell: Cell | null; exit: number }

export async function resolveAt(s: Stack, addr: Address, sub: Cell, category: bigint): Promise<DnsAnswer> {
    try {
        const r = await s.bc.runGetMethod(addr, 'dnsresolve', [
            { type: 'slice', cell: sub } as any, { type: 'int', value: category } as any]);
        if (r.exitCode !== 0) return { bits: -1, cell: null, exit: r.exitCode };
        return { bits: r.stackReader.readNumber(), cell: r.stackReader.readCellOpt(), exit: 0 };
    } catch (e: any) {
        const m = /exit_code:\s*(-?\d+)/.exec(String(e?.message ?? ''))
            ?? /exit code:?\s*(-?\d+)/i.exec(String(e?.message ?? ''));
        return { bits: -1, cell: null, exit: m ? Number(m[1]) : NaN, raw: String(e?.message) } as any;
    }
}

export function readRecord(c: Cell | null): { tag: number; address: Address | null } {
    if (!c) return { tag: 0, address: null };
    const p = c.beginParse();
    if (p.remainingBits < 16) return { tag: -1, address: null };
    const tag = p.loadUint(16);
    return { tag, address: p.remainingBits >= 267 ? p.loadAddress() : null };
}

export async function register(s: Stack, buyer: SandboxContract<TreasuryContract>,
                               name: string, count: number, years = 1) {
    const nameHash = regNameHash(name);
    const salt = BigInt('0x' + Buffer.from(name + Math.random()).toString('hex').slice(0, 40));
    const content = uriSuffixCell(name);
    await buyer.send({
        to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(nameHash, salt, buyer.address)),
    });
    s.bc.now! += 120;
    const price = (await s.bc.runGetMethod(s.registrar, 'priceRegister',
        [{ type: 'int', value: BigInt(count) } as any, { type: 'int', value: BigInt(years) } as any]))
        .stackReader.readBigNumber();
    const res = await buyer.send({
        to: s.registrar, value: price + GRAM('0.9'),
        body: revealBody({
            nameHash, salt, emojiCount: count, numYears: years, newOwner: buyer.address,
            name, content,
            signature: signAttestationV2(nameHash, count, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address),
        }),
    });
    return { nameHash, exit: exitOrRefusal(res, s.registrar), item: s.itemAddr(nameHash) };
}

export async function itemState(s: Stack, item: Address) {
    const r = await s.bc.runGetMethod(item, 'get_name_record', []);
    const expiresAt = r.stackReader.readNumber();
    const reserved = r.stackReader.readBoolean();
    const inGrace = r.stackReader.readBoolean();
    const d = await s.bc.runGetMethod(item, 'get_nft_data', []);
    d.stackReader.readBoolean(); d.stackReader.readBigNumber(); d.stackReader.readAddress();
    const owner = d.stackReader.readAddressOpt();
    const rec = await s.bc.runGetMethod(item, 'get_records', []);
    return {
        expiresAt, reserved, inGrace, owner,
        recordCount: rec.stackReader.readNumber(),
    };
}

export async function regRecord(s: Stack, nameHash: bigint) {
    const e = (await s.bc.runGetMethod(s.registrar, 'expiryOf',
        [{ type: 'int', value: nameHash } as any])).stackReader.readNumber();
    let owner: Address | null = null;
    try {
        owner = (await s.bc.runGetMethod(s.registrar, 'ownerOf',
            [{ type: 'int', value: nameHash } as any])).stackReader.readAddress();
    } catch { owner = null; }
    const n = (await s.bc.runGetMethod(s.registrar, 'syncNonceOf',
        [{ type: 'int', value: nameHash } as any])).stackReader.readNumber();
    return { expiresAt: e, owner, syncNonce: n };
}
