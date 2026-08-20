/**
 * R30/matrix — the STATE axis, built from the storage structs rather than the docs.
 *
 * One helper per state a contract can be in. Each returns a live stack, so a
 * matrix row is `(state, op, sender) -> probe()` with no per-row setup.
 */
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import {
    deployStack, GRAM, registerOps, attest, sigUntil, wireCollection, YEAR, GRACE,
    ITEM_CODE, ADMIN_PATH_VALUE, ATT_PURPOSE,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, regNameHash, uriSuffixCell, renewV2Body,
    adminImportBody, adminMintBody, makePermanentBody, startAuctionBody, placeBidBody,
    setNftCollectionBody, DEFAULT_PERMANENT_PRICE,
} from '../../../wrappers/EmojiRegistrarV4';
import {
    itemAddress, itemInitStateCell, itemSetRecordBody, mintBody, announceMinterBody,
} from '../../../wrappers/EmojiNft';
import { walletRecordCell, catId } from '../../../wrappers/EmojiResolverV2';

export { GRAM, YEAR, GRACE };

export interface World {
    bc: Blockchain;
    admin: SandboxContract<TreasuryContract>;
    signer: any;
    registrar: Address;
    collection: Address;
    resolver: Address;
    itemAddr: (h: bigint) => Address;
    alice: SandboxContract<TreasuryContract>;
    bob: SandboxContract<TreasuryContract>;
    mallory: SandboxContract<TreasuryContract>;
}

export const NAME = '\u{1F680}\u{1F319}';           // 🚀🌙 — tier 2
export const NAME2 = '\u{1F984}\u{1F438}';          // 🦄🐸 — tier 2
export const SINGLE = '\u{1F680}';                  // 🚀 — tier 1
export const HASH = regNameHash(NAME);
export const HASH2 = regNameHash(NAME2);
export const HASH_SINGLE = regNameHash(SINGLE);

export async function baseWorld(opts: { wire?: boolean; fund?: string } = {}): Promise<World> {
    const s = await deployStack({ withResolver: true, fund: opts.fund });
    if (opts.wire !== false) await wireCollection(s);
    const alice = await s.bc.treasury('r30alice');
    const bob = await s.bc.treasury('r30bob');
    const mallory = await s.bc.treasury('r30mallory');
    return { ...s, alice, bob, mallory } as World;
}

/** Buy `name` for `owner` through the real commit/reveal path. */
export async function register(w: World, opts: {
    name?: string; salt?: bigint; years?: number; tier?: number;
    buyer?: SandboxContract<TreasuryContract>; owner?: Address; extra?: bigint;
} = {}) {
    const name = opts.name ?? NAME;
    const buyer = opts.buyer ?? w.alice;
    const owner = opts.owner ?? buyer.address;
    const salt = opts.salt ?? 0x30n;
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
    const r = await buyer.send({
        to: w.registrar, value: price + ops + (opts.extra ?? GRAM('1')),
        body: revealBody({
            nameHash: h, salt, emojiCount: tier, numYears: years,
            newOwner: owner, name, content,
            signature: attest(h, tier, content, w.signer.secretKey, sigUntil(w.bc),
                              w.registrar, buyer.address),
        }),
    });
    return { hash: h, item: w.itemAddr(h), res: r };
}

/** Deploy a bare, never-issued item shell at `h` (owner == null). */
export async function deployBareItem(w: World, h: bigint): Promise<Address> {
    const a = itemAddress(ITEM_CODE(), h, w.collection);
    await w.bc.sendMessage(internal({
        from: w.admin.address, to: a, value: GRAM('0.3'),
        body: beginCell().endCell(),
        stateInit: { code: ITEM_CODE(), data: itemInitStateCell(h, w.collection) },
    }));
    return a;
}

/** Write `n` distinct records onto `item`, from `owner`. */
export async function writeRecords(w: World, item: Address,
                                   owner: SandboxContract<TreasuryContract>, n: number) {
    for (let i = 0; i < n; i++) {
        await owner.send({ to: item, value: GRAM('0.05'),
            body: itemSetRecordBody({ category: catId('r30-cat-' + i), record: walletRecordCell(owner.address) }) });
    }
}

/** A collection-admin `Mint`: the syncNonce-0 orphan the registry never sanctioned. */
export async function adminMintItem(w: World, h: bigint, owner: Address, expiresAt: number,
                                    isReserved = false): Promise<Address> {
    await w.admin.send({ to: w.collection, value: GRAM('0.8'), body: mintBody({
        nameHash: h, owner, expiresAt, isReserved,
        individualContent: beginCell().storeStringTail('x').endCell(),
    }) });
    return itemAddress(ITEM_CODE(), h, w.collection);
}

/** An admin import that lands a RESERVED, permanent single. */
export async function importReserved(w: World, name: string, owner: Address) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    const r = await w.admin.send({ to: w.registrar, value: ADMIN_PATH_VALUE, body: adminImportBody({
        nameHash: h, emojiCount: 1, expiresAt: 0, isPermanent: true, isReserved: true,
        syncNonce: 1, owner, name, content,
        signature: attest(h, 1, content, w.signer.secretKey, sigUntil(w.bc), w.registrar,
                          w.admin.address, 0n, ATT_PURPOSE.adminImport),
    }) });
    return { hash: h, item: itemAddress(ITEM_CODE(), h, w.collection), res: r };
}

/** Advance the chain clock. */
export function warp(w: World, secs: number) { w.bc.now! += secs; }

/** Drain an account down to `target` nanotons (used for the below-floor state). */
export async function setBalance(bc: Blockchain, a: Address, target: bigint) {
    const c = await bc.getContract(a);
    c.balance = target;
}
