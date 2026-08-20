// Build realistic persistent-storage (c4) cells for TSA's `boc --data` option.
//
// WHY: run without `--data`, TSA treats c4 as fully symbolic, so every
// `Storage.load()` deserialisation becomes a reachable "cell underflow" (exit 9).
// That single artefact dominates the raw finding count. Feeding the real deploy
// c4 -- built by the repo's own wrappers, so it is byte-identical to what the
// deploy script writes -- removes it and leaves the findings that are about the
// message body rather than about an impossible storage state.
//
// Emits base64 (.b64) + raw BoC (.boc) under c4/.
//
// Run: node audit/round21/tsa/gen-c4.mjs      (cwd must be repo root)

import { Address, beginCell, Cell, Dictionary, toNano } from '@ton/core';
import fs from 'fs';
import path from 'path';

const OUT = path.join('audit', 'round21', 'tsa', 'c4');
fs.mkdirSync(OUT, { recursive: true });

const W = await import(path.resolve('wrappers/EmojiRegistrarV4.ts').replace(/\.ts$/, '.ts'));
const N = await import(path.resolve('wrappers/EmojiNft.ts'));
const R = await import(path.resolve('wrappers/EmojiResolverV2.ts'));

const A = (h) => new Address(0, Buffer.from(h, 'hex'));
const ADMIN    = A('1111111111111111111111111111111111111111111111111111111111111111');
const MINTER   = A('2222222222222222222222222222222222222222222222222222222222222222');
const OWNER    = A('3333333333333333333333333333333333333333333333333333333333333333');
const COLL     = A('4444444444444444444444444444444444444444444444444444444444444444');
const RESOLVER = A('5555555555555555555555555555555555555555555555555555555555555555');
const SIGNER   = Buffer.alloc(32, 0xab);

function write(name, cell) {
    const b = cell.toBoc();
    fs.writeFileSync(path.join(OUT, name + '.boc'), b);
    fs.writeFileSync(path.join(OUT, name + '.b64'), b.toString('base64'));
    console.log(`${name.padEnd(28)} bits=${cell.bits.length} refs=${cell.refs.length} b64len=${b.toString('base64').length}`);
}

// ---- registrar: genesis c4, exactly what deploy writes ----
write('emoji_registrar_v4', W.registrarV2StorageCell({
    admin: ADMIN,
    config: {
        feeDestination: ADMIN, signerPublicKey: SIGNER, nftCollection: COLL,
        prices: W.DEFAULT_PRICES,
        commitMinDelay: W.DEFAULT_COMMIT_MIN_DELAY,
        commitMaxAge: W.DEFAULT_COMMIT_MAX_AGE,
    },
    resolvers: [RESOLVER],
    adminTimelock: W.DEFAULT_ADMIN_TIMELOCK,
}));

// ---- resolver: genesis c4 ----
write('emoji_resolver_v2', R.resolverStorageCell({ admin: ADMIN, registrar: MINTER }));

// ---- collection: genesis c4 ----
const itemCode = Cell.fromBase64(fs.readFileSync('build/emoji_nft_item.boc.b64', 'utf-8').trim());
write('emoji_nft_collection', N.collectionStorageCell({
    admin: ADMIN, minter: MINTER, itemCode,
    collectionContent: beginCell().storeUint(0x01, 8).storeStringTail('https://emoji.name/collection.json').endCell(),
    commonContent: beginCell().storeStringTail('https://emoji.name/nft/').endCell(),
    royalty: { numerator: 500, denominator: 10000, destination: ADMIN },
    resolver: RESOLVER,
}));

// ---- item: two states ----
// (a) the un-issued deploy state (owner = addr_none) -- what the collection mints into
write('emoji_nft_item', N.itemInitStateCell(0x1234n, COLL));

// (b) a LIVE issued item. Same ItemStorage layout, populated. The un-issued state
//     short-circuits most handlers on `owner == null`, so without this TSA never
//     reaches the transfer/record/renew logic at all.
write('emoji_nft_item_live', beginCell()
    .storeUint(0x1234n, 256)
    .storeAddress(COLL)
    .storeAddress(OWNER)          // owner set
    .storeUint(2_000_000_000, 32) // expiresAt, comfortably in the future
    .storeBit(false)              // isReserved
    .storeUint(3, 8)              // emojiCount (tier 3)
    .storeUint(1, 32)             // syncNonce
    .storeMaybeRef(beginCell().storeStringTail('1f600.json').endCell())  // content
    .storeMaybeRef(beginCell().storeStringTail('\u{1f600}').endCell())   // label
    .storeUint(0, 8)              // recordCount
    .storeBit(false)              // records = null
    .endCell());

console.log('\nwrote', OUT);
