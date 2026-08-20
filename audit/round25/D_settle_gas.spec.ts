// R25-D. `AUCTION_SETTLE_VALUE` (0.05 GRAM) is a PUBLISHED, IMMUTABLE floor on a
// PERMISSIONLESS op that is the ONLY way to release auction escrow. Measure what
// settle actually costs on both mainnet fee rows, in the worst config the
// contract permits (collection wired, 3 resolvers, 4 partners, longest legal
// name, 3-cell content suffix).
import { describe, it, expect } from 'vitest';
import { Blockchain, SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { Address, Cell, toNano, beginCell, contractAddress } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import { readFileSync } from 'fs';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    signAttestationV2, regNameHash, nameCell, uriSuffixCell, uriSuffixCellFromBytes,
    ATT_PURPOSE, setAttestationClock, setNftCollectionBody, startAuctionBody,
    placeBidBody, settleAuctionBody, addResolverBody, setPartnerBody,
} from '../../wrappers/EmojiRegistrarV4';
import { collectionStorageCell, itemAddress, offchainContentCell, uriPrefixCell,
         announceMinterBody } from '../../wrappers/EmojiNft';
import { resolverStorageCell } from '../../wrappers/EmojiResolverV2';
import { legacyFees, liveFees } from '../../tests/_chainfees';

const code = (n: string) => Cell.fromBase64(readFileSync(`build/${n}.boc.b64`, 'utf-8'));
const NOW = 1_800_000_000;
const D = 86400;

// The heaviest legal 7-unit label: three GB tag-sequence flags (28 bytes each,
// the widest single unit in the frozen table) plus four 4-byte emoji = 100 raw
// bytes / 7 units, which percent-encodes to 300 bytes = the 3-cell URI ceiling.
const FLAG = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';   // 🏴󠁧󠁢󠁥󠁮󠁧󠁿
const FLAG2 = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'; // 🏴󠁧󠁢󠁳󠁣󠁴󠁿
const FLAG3 = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}'; // 🏴󠁧󠁢󠁷󠁬󠁳󠁿
function longestName(): string {
    return FLAG + FLAG2 + FLAG3 + '🦄🐉🦊🐢';
}

async function stack(opts: { resolvers: number; partners: number }) {
    const bc = await Blockchain.create();
    bc.now = NOW;
    setAttestationClock(bc);
    const admin = await bc.treasury('admin', { balance: toNano('10000000') });
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));
    const regStorage = registrarV2StorageCell({
        admin: admin.address,
        config: {
            feeDestination: admin.address, signerPublicKey: signer.publicKey, nftCollection: null,
            prices: DEFAULT_PRICES, commitMinDelay: DEFAULT_COMMIT_MIN_DELAY,
            commitMaxAge: DEFAULT_COMMIT_MAX_AGE, referralBps: 500, partners: [],
        },
        resolvers: [],
    });
    const registrar = contractAddress(0, { code: code('emoji_registrar_v4'), data: regStorage });
    const colStorage = collectionStorageCell({
        admin: admin.address, minter: registrar, itemCode: code('emoji_nft_item'),
        collectionContent: offchainContentCell('https://emojiverse.example/collection.json'),
        commonContent: uriPrefixCell('https://emojiverse.example/item/'),
        royalty: { numerator: 5, denominator: 100, destination: admin.address },
    });
    const collection = contractAddress(0, { code: code('emoji_nft_collection'), data: colStorage });
    await bc.sendMessage(internal({ from: admin.address, to: registrar, value: toNano('500'),
        body: beginCell().endCell(), stateInit: { code: code('emoji_registrar_v4'), data: regStorage } }));
    await bc.sendMessage(internal({ from: admin.address, to: collection, value: toNano('5'),
        body: beginCell().endCell(), stateInit: { code: code('emoji_nft_collection'), data: colStorage } }));
    await admin.send({ to: registrar, value: toNano('0.2'), body: setNftCollectionBody(collection) });
    await admin.send({ to: collection, value: toNano('0.2'), body: announceMinterBody() });

    for (let i = 0; i < opts.resolvers; i++) {
        const owner = await bc.treasury('resowner' + i);
        const rs = resolverStorageCell({ admin: owner.address, registrar });
        const rAddr = contractAddress(0, { code: code('emoji_resolver_v2'), data: rs });
        await bc.sendMessage(internal({ from: admin.address, to: rAddr, value: toNano('5'),
            body: beginCell().endCell(), stateInit: { code: code('emoji_resolver_v2'), data: rs } }));
        const rr = await admin.send({ to: registrar, value: toNano('0.2'), body: addResolverBody(rAddr) });
        if (computeOf(rr, registrar).exit !== 0) throw new Error('addResolver failed ' + computeOf(rr, registrar).exit);
    }
    for (let i = 0; i < opts.partners; i++) {
        const p = await bc.treasury('partner' + i);
        await admin.send({ to: registrar, value: toNano('0.2'), body: setPartnerBody(p.address, 700) });
    }
    return { bc, admin, signer, registrar, collection };
}

function computeOf(res: any, to: Address) {
    const txs = res.transactions.filter((t: any) =>
        t.inMessage?.info?.dest instanceof Address && t.inMessage.info.dest.equals(to));
    const t = txs[txs.length - 1];
    const cp = t.description?.computePhase;
    return { gas: Number(cp?.gasUsed ?? 0n), fees: cp?.gasFees ?? 0n, exit: cp?.exitCode,
             success: cp?.success, aborted: t.description?.aborted,
             actionCode: t.description?.actionPhase?.resultCode };
}

describe('R25-D — the 0.05 GRAM permissionless settle floor vs real settle cost', () => {
    for (const [label, install] of [['live (post-2026-04-29)', liveFees], ['legacy 6x', legacyFees]] as const) {
        it(`D1 ${label}: worst-config settle of the LONGEST legal name`, async () => {
            const s = await stack({ resolvers: 3, partners: 4 });
            install(s.bc);
            const name = longestName();
            const nh = regNameHash(name);
            const content = uriSuffixCell(name);
            console.log(`D1 ${label}: name bytes=${Buffer.from(name, 'utf8').length} contentCells=${(function c(x: Cell): number { return 1 + x.refs.reduce((a, r) => a + c(r), 0); })(content)}`);
            const sig = signAttestationV2(nh, 7, content, s.signer.secretKey,
                (s.bc.now as number) + 900, s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction);
            const st = await s.admin.send({ to: s.registrar, value: toNano('2'), body: startAuctionBody({
                nameHash: nh, emojiCount: 7, numYears: 5, startBid: toNano('150'), duration: D,
                sigValidUntil: (s.bc.now as number) + 900, name, content, signature: sig }) });
            const stc = computeOf(st, s.registrar);
            console.log(`D1 ${label}: StartAuction exit=${stc.exit} gas=${stc.gas}`);
            expect(stc.exit).toBe(0);

            const alice = await s.bc.treasury('alice', { balance: toNano('100000') });
            const b = await alice.send({ to: s.registrar, value: toNano('150'), body: placeBidBody(nh) });
            console.log(`D1 ${label}: PlaceBid  exit=${computeOf(b, s.registrar).exit} gas=${computeOf(b, s.registrar).gas}`);

            s.bc.now = NOW + D + 1;
            const bot = await s.bc.treasury('bot', { balance: toNano('100') });
            // EXACTLY the published floor, from a NON-BOUNCEABLE wallet.
            const res = await bot.send({ to: s.registrar, value: toNano('0.05'),
                body: settleAuctionBody(nh), bounce: false });
            const c = computeOf(res, s.registrar);
            const ceiling = label.startsWith('legacy') ? 125_000 : 750_000;
            console.log(`D1 ${label}: SETTLE gas=${c.gas} exit=${c.exit} success=${c.success} ` +
                        `aborted=${c.aborted} actionCode=${c.actionCode} gasCeilingAt0.05=${ceiling}`);
            expect(c.exit).toBe(0);
            expect(c.gas).toBeLessThan(ceiling);
            // the name must actually be issued
            const reg = await s.bc.runGetMethod(s.registrar, 'isRegistered', [{ type: 'int', value: nh }]);
            expect(reg.stackReader.readBoolean()).toBe(true);
        });
    }
});
