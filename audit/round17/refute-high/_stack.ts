// A deployStack clone that lets the ITEM CODE be swapped, so the Candidate-1
// proposed fix can be driven against its own over-fix controls without touching
// contracts/, tests/ or wrappers/. Layout copied from tests/_fixture.ts.
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, beginCell, Cell, contractAddress, toNano } from '@ton/core';
import { keyPairFromSeed, KeyPair } from '@ton/crypto';
import { readFileSync } from 'fs';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    setAttestationClock,
} from '../../../wrappers/EmojiRegistrarV4';
import { collectionStorageCell, itemAddress, offchainContentCell, uriPrefixCell } from '../../../wrappers/EmojiNft';
import { REG_CODE, COL_CODE, ITEM_CODE, GRAM } from '../../../tests/_fixture';

export const PATCHED_ITEM_CODE = () =>
    Cell.fromBase64(readFileSync('audit/round17/refute-high/_patched_item.boc.b64', 'utf-8'));

export interface MiniStack {
    bc: Blockchain;
    admin: SandboxContract<TreasuryContract>;
    signer: KeyPair;
    registrar: Address;
    collection: Address;
    itemCode: Cell;
    itemAddr: (h: bigint) => Address;
}

export async function deployStackWithItem(itemCode: Cell): Promise<MiniStack> {
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    setAttestationClock(bc);
    const admin = await bc.treasury('admin');
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));

    const regStorage0 = registrarV2StorageCell({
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
    const registrar = contractAddress(0, { code: REG_CODE(), data: regStorage0 });

    const colStorage = collectionStorageCell({
        admin: admin.address,
        minter: registrar,
        itemCode,
        collectionContent: offchainContentCell('https://emojiverse.example/collection.json'),
        commonContent: uriPrefixCell('https://emojiverse.example/item/'),
        royalty: { numerator: 5, denominator: 100, destination: admin.address },
    });
    const collection = contractAddress(0, { code: COL_CODE(), data: colStorage });

    await bc.sendMessage(internal({
        from: admin.address, to: registrar, value: GRAM('50'),
        body: beginCell().endCell(), stateInit: { code: REG_CODE(), data: regStorage0 },
    }));
    await bc.sendMessage(internal({
        from: admin.address, to: collection, value: GRAM('5'),
        body: beginCell().endCell(), stateInit: { code: COL_CODE(), data: colStorage },
    }));

    return { bc, admin, signer, registrar, collection, itemCode,
             itemAddr: (h: bigint) => itemAddress(itemCode, h, collection) };
}

export { ITEM_CODE };
