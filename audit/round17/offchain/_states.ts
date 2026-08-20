// Build every NFT-item state this system can produce, on one chain.
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import {
    deployStack, GRAM, YEAR, GRACE, ITEM_CODE, exitOrRefusal, registerOps, attest,
    ATT_PURPOSE, sigUntil, regNameHash, uriSuffixCell, nameCell, Stack,
} from '../../../tests/_fixture';
import {
    commitBody, commitmentHash, revealBody, setNftCollectionBody, adoptItemBody,
    adminMintBody, adminImportBody, startAuctionBody, placeBidBody,
    ADOPT_ITEM_MIN_VALUE, renewV2Body,
} from '../../../wrappers/EmojiRegistrarV4';
import {
    itemAddress, transferBody, itemSetRecordBody, itemInitStateCell, announceMinterBody,
} from '../../../wrappers/EmojiNft';

export { deployStack, GRAM, YEAR, GRACE, ITEM_CODE, regNameHash, uriSuffixCell, internal };
export type { Stack };

export async function num(bc: Blockchain, a: Address, m: string, args: bigint[] = []): Promise<bigint> {
    const r = await bc.runGetMethod(a, m, args.map(v => ({ type: 'int', value: v } as any)));
    return r.stackReader.readBigNumber();
}

/**
 * R24-4. WIRING THE COLLECTION IS TWO MESSAGES NOW.
 *
 * `SetNftCollection` only STAGES the pointer (`Aux.pendingNftCollection`); the
 * live `cfg.nftCollection` is written only by a `ConfirmNftCollection` arriving
 * FROM the staged address, which is what the collection's own admin-only
 * `AnnounceMinter` emits (addressed to `storage.minter`). Until step 2 lands,
 * `nftCollection()` reads null and the registrar mints nothing — so every rig
 * that used to send one message has to send both.
 */
export async function wire(s: Stack) {
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    return s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
}

/** Full public registration through commit/reveal. */
export async function register(s: Stack, name: string, count: number,
                               buyer: SandboxContract<TreasuryContract>, years = 1) {
    const h = regNameHash(name), content = uriSuffixCell(name), salt = BigInt(Math.floor(Math.random() * 1e12));
    await buyer.send({ to: s.registrar, value: GRAM('0.1'),
        body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now! += 120;
    const price = await num(s.bc, s.registrar, 'priceRegister', [BigInt(count), BigInt(years)]);
    const ops = await registerOps(s.bc, s.registrar, name);
    const r = await buyer.send({ to: s.registrar, value: price + ops + GRAM('1'),
        body: revealBody({ nameHash: h, salt, emojiCount: count, numYears: years,
            newOwner: buyer.address, name, content,
            signature: attest(h, count, content, s.signer.secretKey, sigUntil(s.bc), s.registrar, buyer.address) }) });
    return { h, r, content };
}

export async function adminMint(s: Stack, name: string, count: number, owner: Address, years: number) {
    const h = regNameHash(name), content = uriSuffixCell(name);
    const r = await s.admin.send({ to: s.registrar, value: GRAM('2'),
        body: adminMintBody({ nameHash: h, emojiCount: count, numYears: years, owner, name, content,
            signature: attest(h, count, content, s.signer.secretKey, sigUntil(s.bc), s.registrar,
                              s.admin.address, 0n, ATT_PURPOSE.adminMint) }) });
    return { h, r, content };
}

export async function adminImport(s: Stack, name: string, count: number, owner: Address,
                                  opts: { expiresAt: number; isReserved?: boolean; syncNonce?: number;
                                          isPermanent?: boolean }) {
    const h = regNameHash(name), content = uriSuffixCell(name);
    const r = await s.admin.send({ to: s.registrar, value: GRAM('2'),
        body: adminImportBody({ nameHash: h, emojiCount: count, owner, name, content,
            expiresAt: opts.expiresAt, isReserved: opts.isReserved, syncNonce: opts.syncNonce,
            isPermanent: opts.isPermanent,
            signature: attest(h, count, content, s.signer.secretKey, sigUntil(s.bc), s.registrar,
                              s.admin.address, 0n, ATT_PURPOSE.adminImport) }) });
    return { h, r, content };
}

export const catId = (name: string) =>
    BigInt('0x' + require('crypto').createHash('sha256').update(name).digest('hex'));
