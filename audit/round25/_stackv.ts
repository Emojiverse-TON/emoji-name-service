// R25-A — a deployStack whose ITEM and REGISTRAR code can both be swapped, and
// whose collection wiring can be withheld.
//
// `audit/round18/item/_r18.ts:stackWithItemCode` does half of this (item code
// only, always wired). The adopt cohort is defined by the UNWIRED window — a
// name sold before `SetNftCollection` — and option (c) below needs a registrar
// variant too, so the builder is generalised here rather than in the R18 rig,
// which the shipping suite depends on.
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, beginCell, Cell, contractAddress } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    setAttestationClock, setNftCollectionBody,
} from '../../wrappers/EmojiRegistrarV4';
import {
    collectionStorageCell, offchainContentCell, uriPrefixCell, announceMinterBody, itemAddress,
} from '../../wrappers/EmojiNft';
import { GRAM, REG_CODE, COL_CODE, ITEM_CODE } from '../../tests/_fixture';

export interface VStack {
    bc: Blockchain;
    admin: SandboxContract<TreasuryContract>;
    signer: any;
    registrar: Address;
    collection: Address;
    resolver: Address;
    itemAddr: (h: bigint) => Address;
}

export async function stackV(opts: {
    itemCode?: Cell; regCode?: Cell; wire?: boolean;
} = {}): Promise<VStack & { admin: SandboxContract<TreasuryContract> }> {
    const itemCode = opts.itemCode ?? ITEM_CODE();
    const regCode = opts.regCode ?? REG_CODE();
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    setAttestationClock(bc);
    const admin = await bc.treasury('admin');
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));

    const regStorage0 = registrarV2StorageCell({
        admin: admin.address,
        config: {
            feeDestination: admin.address, signerPublicKey: signer.publicKey, nftCollection: null,
            prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
            commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [],
        },
        resolvers: [],
    });
    const registrar = contractAddress(0, { code: regCode, data: regStorage0 });
    const colStorage = collectionStorageCell({
        admin: admin.address, minter: registrar, itemCode,
        collectionContent: offchainContentCell('https://emojiverse.example/collection.json'),
        commonContent: uriPrefixCell('https://emojiverse.example/item/'),
        royalty: { numerator: 5, denominator: 100, destination: admin.address },
    });
    const collection = contractAddress(0, { code: COL_CODE(), data: colStorage });

    await bc.sendMessage(internal({ from: admin.address, to: registrar, value: GRAM('50'),
        body: beginCell().endCell(), stateInit: { code: regCode, data: regStorage0 } }));
    await bc.sendMessage(internal({ from: admin.address, to: collection, value: GRAM('5'),
        body: beginCell().endCell(), stateInit: { code: COL_CODE(), data: colStorage } }));

    const s: any = { bc, admin, signer, registrar, collection, resolver: registrar,
                     itemAddr: (h: bigint) => itemAddress(itemCode, h, collection) };
    if (opts.wire !== false) await wireV(s);
    return s as VStack & { admin: SandboxContract<TreasuryContract> };
}

export async function wireV(s: VStack & { admin: SandboxContract<TreasuryContract> }) {
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
}
