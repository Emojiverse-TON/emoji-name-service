// F — reachability probes for the two structural gaps E.4 exposes.
//
//  F.1  SetNftCollection is the last member of the basechain-payout family with
//       NO workchain guard (F-11 referrer, R7-17 partner, R16-3 resolver and
//       R16V-1 bidder all have one). sendMint is mode 1 with no +2 and no +16.
//       What does a buyer see if the collection address is unroutable?
//  F.2  the message-emitting loops. MAX_RESOLVERS/MAX_PARTNERS are enforced by
//       AddResolver/SetPartner, but DEPLOY-TIME storage is not passed through
//       either. How many actions can a Reveal be made to queue?
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell, contractAddress, toNano } from '@ton/core';
import { Blockchain, internal } from '@ton/sandbox';
import { keyPairFromSeed } from '@ton/crypto';
import { readFileSync } from 'fs';
import {
    registrarV2StorageCell, DEFAULT_PRICES, DEFAULT_COMMIT_MIN_DELAY, DEFAULT_COMMIT_MAX_AGE,
    setAttestationClock, commitBody, commitmentHash, revealBody, setNftCollectionBody,
} from '../../../wrappers/EmojiRegistrarV4';
import { collectionStorageCell, offchainContentCell, uriPrefixCell , announceMinterBody } from '../../../wrappers/EmojiNft';
import { regNameHash, uriSuffixCell, sigUntil, attest, registerOps, exitOrRefusal } from '../../../tests/_fixture';
import { legacyFees, phases, received, bal, getInt, g } from './_sm';

const REG = () => Cell.fromBase64(readFileSync('build/emoji_registrar_v4.boc.b64', 'utf-8'));
const COL = () => Cell.fromBase64(readFileSync('build/emoji_nft_collection.boc.b64', 'utf-8'));
const ITEM = () => Cell.fromBase64(readFileSync('build/emoji_nft_item.boc.b64', 'utf-8'));

async function stack(partners: { addr: Address; bps: number }[] = []) {
    const bc = await Blockchain.create();
    bc.now = 1800000000;
    setAttestationClock(bc);
    const admin = await bc.treasury('admin');
    const signer = keyPairFromSeed(Buffer.alloc(32, 7));
    const data = registrarV2StorageCell({
        admin: admin.address,
        config: { feeDestination: admin.address, signerPublicKey: signer.publicKey,
                  nftCollection: null, prices: DEFAULT_PRICES,
                  commitMinDelay: DEFAULT_COMMIT_MIN_DELAY, commitMaxAge: DEFAULT_COMMIT_MAX_AGE,
                  referralBps: 0, partners },
        resolvers: [],
    });
    const registrar = contractAddress(0, { code: REG(), data });
    const colStorage = collectionStorageCell({
        admin: admin.address, minter: registrar, itemCode: ITEM(),
        collectionContent: offchainContentCell('https://x/c.json'),
        commonContent: uriPrefixCell('https://x/i/'),
        royalty: { numerator: 5, denominator: 100, destination: admin.address },
    });
    const collection = contractAddress(0, { code: COL(), data: colStorage });
    await bc.sendMessage(internal({ from: admin.address, to: registrar, value: toNano('50'),
        body: beginCell().endCell(), stateInit: { code: REG(), data } }));
    await bc.sendMessage(internal({ from: admin.address, to: collection, value: toNano('5'),
        body: beginCell().endCell(), stateInit: { code: COL(), data: colStorage } }));
    legacyFees(bc);
    return { bc, admin, signer, registrar, collection };
}

async function reveal(S: any, buyer: any, name: string, salt: bigint, extra = 0n) {
    const h = regNameHash(name); const ct = uriSuffixCell(name);
    await buyer.send({ to: S.registrar, value: toNano('0.05'),
        body: commitBody(commitmentHash(h, salt, buyer.address)) });
    S.bc.now! += 120;
    const ops = await registerOps(S.bc, S.registrar, name);
    return buyer.send({ to: S.registrar, value: DEFAULT_PRICES.p2 + ops + extra,
        body: revealBody({ nameHash: h, salt, emojiCount: 2, numYears: 1,
            newOwner: buyer.address, name, content: ct,
            signature: attest(h, 2, ct, S.signer.secretKey, sigUntil(S.bc), S.registrar, buyer.address) }) });
}

describe('F · reachability', () => {
    it('F.1 SetNftCollection accepts any workchain; sendMint is mode 1 with no +2 and no +16', async () => {
        console.log(`\n[F.1] buyer pays 20 GRAM + ops + 3 GRAM overpay for a Reveal`);
        const NAME = '\u{1F680}\u{1F319}'; const NH = regNameHash(NAME);
        for (const [label, mk] of [
            ['basechain collection (control)', (s: any) => s.collection],
            ['masterchain collection (wc -1)', (s: any) => new Address(-1, s.collection.hash)],
            ['workchain 5 collection (unroutable)', (s: any) => new Address(5, s.collection.hash)],
            ['workchain 127 collection', (s: any) => new Address(127, s.collection.hash)],
        ] as [string, (s: any) => Address][]) {
            const S = await stack();
            const dest = mk(S);
            const sr = await S.admin.send({ to: S.registrar, value: toNano('0.2'),
                body: setNftCollectionBody(dest) });
            if (phases(sr, S.registrar).exit !== 0) {
                console.log(`  ${label.padEnd(36)} SetNftCollection REFUSED exit=${phases(sr, S.registrar).exit}`);
                continue;
            }
            const buyer = await S.bc.treasury('buyer', { balance: toNano('1000') });
            const b0 = (await S.bc.getContract(buyer.address)).balance;
            const rb0 = await bal(S.bc, S.registrar);
            const r = await reveal(S, buyer, NAME, 1n, toNano('3'));
            const ph = phases(r, S.registrar);
            const b1 = (await S.bc.getContract(buyer.address)).balance;
            const reg = (await getInt(S.bc, S.registrar, 'isRegistered', [NH])) === -1n;
            console.log(`  ${label.padEnd(36)} exit=${String(ph.exit).padStart(3)} aborted=${String(ph.aborted).padEnd(5)}`
                + ` actOk=${String(ph.actionSuccess).padEnd(5)} actCode=${String(ph.actionCode).padStart(3)}`
                + ` total=${ph.totalActions} skipped=${ph.skipped}`);
            console.log(`  ${''.padEnd(36)} registered=${reg} | buyer net ${g(b1 - b0)}`
                + ` | refund received ${g(received(r, buyer.address))}`
                + ` | registrar ${g(rb0)} -> ${g(await bal(S.bc, S.registrar))}`);
        }
    });

    it('F.2 message-emitting loops: how many actions can a Reveal queue?', async () => {
        console.log(`\n[F.2] partners are capped at MAX_PARTNERS=4 by SetPartner, but the DEPLOY`);
        console.log(`      storage cell is written straight into config.prices with no cap.`);
        const NAME = '\u{1F680}\u{1F319}';
        for (const n of [4, 40, 120, 200, 254, 300]) {
            const ps: { addr: Address; bps: number }[] = [];
            for (let i = 0; i < n; i++) {
                const h = Buffer.alloc(32, 0xaa);
                h.writeUInt32BE(i + 1, 0);
                ps.push({ addr: new Address(0, h), bps: 1 });
            }
            let S: any;
            try { S = await stack(ps); } catch (e: any) {
                console.log(`  ${String(n).padStart(4)} partners | deploy threw: ${e.message.slice(0, 60)}`);
                continue;
            }
            await S.admin.send({ to: S.registrar, value: toNano('0.2'), body: setNftCollectionBody(S.collection) });
            // R24-4: staging is only half the wiring — the collection must acknowledge.
            await S.admin.send({ to: S.collection, value: toNano('0.2'), body: announceMinterBody() });
            const buyer = await S.bc.treasury('buyer', { balance: toNano('100000') });
            const r = await reveal(S, buyer, NAME, 1n, toNano('5'));
            const ph = phases(r, S.registrar);
            const reg = (await getInt(S.bc, S.registrar, 'isRegistered', [regNameHash(NAME)])) === -1n;
            console.log(`  ${String(n).padStart(4)} partners | exit=${String(ph.exit).padStart(4)}`
                + ` aborted=${String(ph.aborted).padEnd(5)} actOk=${String(ph.actionSuccess).padEnd(9)}`
                + ` actCode=${String(ph.actionCode).padStart(4)} total=${String(ph.totalActions).padStart(4)}`
                + ` skipped=${String(ph.skipped).padStart(4)} | registered=${reg}`);
        }
        console.log(`      (the TVM per-transaction output-action limit is 255; code 33 = too many actions)`);
    });
});
