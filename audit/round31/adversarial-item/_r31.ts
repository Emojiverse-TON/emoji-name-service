/**
 * R31 adversarial — shared rig.
 *
 * Every spec in this folder runs against whatever bytecode is currently in
 * `build/`, so the SAME spec file measures the pre-R31 and the post-R31 build.
 * `audit/round31/use.sh pre|post` swaps them; `BUILD_TAG` below reads the code
 * hash out of the artifact so every log line names which build produced it and
 * a pre/post confusion is impossible.
 */
import { Address, beginCell, Cell, Slice } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { readFileSync } from 'fs';
import { deployStack, GRAM, wireCollection, ITEM_CODE, attest, sigUntil, registerOps } from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, regNameHash, uriSuffixCell,
} from '../../../wrappers/EmojiRegistrarV4';
import { itemAddress, itemInitStateCell } from '../../../wrappers/EmojiNft';

export { GRAM };
export const OP_REJECTED_REFUND = 0x7e3a11c5;
export const OP_EXCESSES = 0xd53276db;
export const OP_OWNERSHIP_ASSIGNED = 0x05138d91;
export const OP_CHANGE_DNS_RECORD = 0x4eb1f0f9;
export const OP_SET_RECORD_ITEM = 0x7e5a9c02;

const hashOf = (n: string) =>
    Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8')).hash().toString('hex').slice(0, 16).toUpperCase();

export const BUILD = {
    item: hashOf('emoji_nft_item'),
    collection: hashOf('emoji_nft_collection'),
    resolver: hashOf('emoji_resolver_v2'),
    registrar: hashOf('emoji_registrar_v4'),
};
/** 'PRE' when build/ holds the pre-R31 item, 'POST' when it holds AA2B9862…  */
export const TAG = BUILD.item === '61C10A364B38EF07' ? 'PRE '
                 : BUILD.item === 'AA2B986243C3679A' ? 'POST' : '????';

export const log = (s = '') => console.log(`  [${TAG}] ${s}`);
export const banner = () => {
    console.log(`\n  ===== BUILD ${TAG} — item ${BUILD.item} coll ${BUILD.collection} `
              + `res ${BUILD.resolver} reg ${BUILD.registrar} =====`);
};

export const NAME_A = '\u{1F680}\u{1F319}';   // 🚀🌙
export const NAME_B = '\u{1F984}\u{1F438}';   // 🦄🐸

export interface W {
    bc: Blockchain;
    admin: SandboxContract<TreasuryContract>;
    signer: any;
    registrar: Address; collection: Address; resolver: Address;
    alice: SandboxContract<TreasuryContract>;
    bob: SandboxContract<TreasuryContract>;
    mallory: SandboxContract<TreasuryContract>;
    itemAddr: (h: bigint) => Address;
}

export async function world(fund?: string): Promise<W> {
    const s = await deployStack({ withResolver: true, fund });
    await wireCollection(s as any);
    const alice = await s.bc.treasury('r31alice');
    const bob = await s.bc.treasury('r31bob');
    const mallory = await s.bc.treasury('r31mallory');
    return { ...s, alice, bob, mallory } as W;
}

export async function register(w: W, opts: {
    name?: string; salt?: bigint; buyer?: SandboxContract<TreasuryContract>; owner?: Address;
    years?: number; tier?: number; extra?: bigint;
} = {}) {
    const name = opts.name ?? NAME_A;
    const buyer = opts.buyer ?? w.alice;
    const owner = opts.owner ?? buyer.address;
    const salt = opts.salt ?? 0x31n;
    const years = opts.years ?? 2;
    const tier = opts.tier ?? 2;
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await buyer.send({ to: w.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, salt, buyer.address)) });
    w.bc.now! += 120;
    const price = (await w.bc.runGetMethod(w.registrar, 'priceRegister',
        [{ type: 'int', value: BigInt(tier) } as any, { type: 'int', value: BigInt(years) } as any]))
        .stackReader.readBigNumber();
    const ops = await registerOps(w.bc, w.registrar, name);
    await buyer.send({
        to: w.registrar, value: price + ops + (opts.extra ?? GRAM('1')),
        body: revealBody({
            nameHash: h, salt, emojiCount: tier, numYears: years, newOwner: owner, name, content,
            signature: attest(h, tier, content, w.signer.secretKey, sigUntil(w.bc), w.registrar, buyer.address),
        }),
    });
    return { hash: h, item: w.itemAddr(h) };
}

export async function setBalance(bc: Blockchain, a: Address, target: bigint) {
    (await bc.getContract(a)).balance = target;
}
export async function balOf(bc: Blockchain, a: Address) { return (await bc.getContract(a)).balance; }

/** total fees burnt across every transaction of a result */
export const feesOf = (res: any): bigint =>
    res.transactions.reduce((s: bigint, t: any) => s + (t.totalFees?.coins ?? 0n), 0n);

export const exitOf = (res: any, who: Address): number | undefined => {
    for (const t of res.transactions) {
        if (t.address.toString(16).padStart(64, '0') !== who.hash.toString('hex')) continue;
        const d: any = t.description;
        if (d?.computePhase?.type === 'vm') return d.computePhase.exitCode;
    }
    return undefined;
};

export const gasOf = (res: any, who: Address): bigint => {
    let g = 0n;
    for (const t of res.transactions) {
        if (t.address.toString(16).padStart(64, '0') !== who.hash.toString('hex')) continue;
        const d: any = t.description;
        if (d?.computePhase?.type === 'vm') g += d.computePhase.gasUsed as bigint;
    }
    return g;
};

/** the wallet-family `change_dns_record#4eb1f0f9` body every real client builds */
export function changeDnsBody(key: bigint, value: Cell | null, queryId = 0n): Cell {
    const b = beginCell().storeUint(OP_CHANGE_DNS_RECORD, 32).storeUint(queryId, 64).storeUint(key, 256);
    if (value) b.storeRef(value);
    return b.endCell();
}

export const walletRec = (a: Address) =>
    beginCell().storeUint(0x9fd3, 16).storeAddress(a).storeUint(0, 8).endCell();

export const catOf = (s: string) =>
    BigInt('0x' + require('crypto').createHash('sha256').update(s).digest('hex'));

/** read the item's record dict size through dnsresolve(category) */
export async function hasRecord(bc: Blockchain, item: Address, cat: bigint): Promise<boolean> {
    try {
        const r = await bc.runGetMethod(item, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeUint(0, 8).endCell() } as any,
            { type: 'int', value: cat } as any,
        ]);
        const sr = r.stackReader;
        sr.readBigNumber();
        const c = sr.readCellOpt();
        return c !== null;
    } catch { return false; }
}

export async function recordCount(bc: Blockchain, item: Address): Promise<number> {
    const r = await bc.runGetMethod(item, 'get_records', []);
    return r.stackReader.readNumber();
}
