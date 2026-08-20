// Emoji Name Service — TEP-62 NFT layer sandbox tests
// vitest, asserting on exit codes / transaction trees directly (no test-utils
// matchers), matching the existing registrar/resolver suites' convention.

import { describe, it, expect, beforeEach } from 'vitest';
import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { runTolkCompiler } from '@ton/tolk-js';
import * as fs from 'fs';
import * as path from 'path';
import {
    Op, Err, GRACE_PERIOD, nameHash, snakeCell, offchainContentCell, uriPrefixCell,
    collectionStateInit, collectionAddress, itemAddress,
    mintBody, updateExpiryBody, transferBody, getStaticDataBody, getRoyaltyParamsBody,
    setMinterBody, CollectionConfig,
    applyMinterBody, lockHandoverBody, COLLECTION_HANDOVER_TIMELOCK
} from '../wrappers/EmojiNft';
import { uriSuffixCell, encodeUriSuffix, decodeUriSuffix } from '../wrappers/EmojiRegistrarV4';

const ROOT = path.resolve(__dirname, '..');

async function compile(entry: string): Promise<Cell> {
    const result = await runTolkCompiler({
        entrypointFileName: entry,
        fsReadCallback: (p: string) => fs.readFileSync(path.join(ROOT, 'contracts', path.basename(p)), 'utf-8'),
    });
    if (result.status === 'error') throw new Error(result.message);
    return Cell.fromBoc(Buffer.from(result.codeBoc64, 'base64'))[0];
}

// tx helpers ------------------------------------------------------------

function txsTo(res: any, to: Address) {
    return res.transactions.filter((t: any) => {
        const inMsg = t.inMessage;
        return inMsg?.info?.dest instanceof Address && inMsg.info.dest.equals(to);
    });
}

function exitCodeOfTxTo(res: any, to: Address): number | undefined {
    const txs = txsTo(res, to);
    if (txs.length === 0) return undefined;
    const t = txs[txs.length - 1];
    return t.description?.computePhase?.type === 'vm' ? t.description.computePhase.exitCode : undefined;
}

function opOfInMsg(t: any): number | undefined {
    const body: Cell | undefined = t.inMessage?.body;
    if (!body) return undefined;
    const s = body.beginParse();
    if (s.remainingBits < 32) return undefined;
    return s.loadUint(32);
}

// suite -----------------------------------------------------------------

describe('EmojiName NFT layer (TEP-62)', () => {
    let itemCode: Cell;
    let collCode: Cell;
    let blockchain: Blockchain;
    let admin: SandboxContract<TreasuryContract>;
    let minter: SandboxContract<TreasuryContract>; // stands in for the registrar
    let alice: SandboxContract<TreasuryContract>;
    let bob: SandboxContract<TreasuryContract>;
    let foundation: SandboxContract<TreasuryContract>;
    let collAddr: Address;
    let cfg: CollectionConfig;

    const NOW = 1_800_000_000;
    const YEAR = 365 * 24 * 3600;

    beforeEach(async () => {
        itemCode = itemCode ?? await compile('emoji_nft_item.tolk');
        collCode = collCode ?? await compile('emoji_nft_collection.tolk');

        blockchain = await Blockchain.create();
        blockchain.now = NOW;
        admin = await blockchain.treasury('admin');
        minter = await blockchain.treasury('minter-registrar');
        alice = await blockchain.treasury('alice');
        bob = await blockchain.treasury('bob');
        foundation = await blockchain.treasury('foundation');

        cfg = {
            admin: admin.address,
            minter: minter.address,
            itemCode,
            // V7-31, missed here when the rest of the repo was fixed: this suite
            // built BOTH content cells with the raw untagged builder. `_fixture.ts`
            // moved to offchainContentCell/uriPrefixCell; this file did not, so
            // its collection content carried no TEP-64 tag at all and the metadata
            // test below passed only because it never looked for one.
            //
            // The asymmetry is the part worth remembering: collectionContent is
            // returned VERBATIM so it must carry its own 0x01 tag, while
            // commonContent is RAW because get_nft_content prepends the tag itself.
            collectionContent: offchainContentCell('https://meta.example/collection.json'),
            commonContent: uriPrefixCell('https://meta.example/items/'),
            royalty: { numerator: 5, denominator: 100, destination: foundation.address },
        };
        collAddr = collectionAddress(collCode, cfg);
        // deploy collection with empty body
        await admin.send({
            to: collAddr,
            value: toNano('0.5'),
            init: collectionStateInit(collCode, cfg),
            bounce: false,
        });
    });

    async function mint(name: string, owner: Address, expiresAt: number, isReserved = false, content?: Cell, from = minter) {
        const idx = nameHash(name);
        const res = await from.send({
            to: collAddr,
            value: toNano('0.2'),
            body: mintBody({
                nameHash: idx, owner, expiresAt, isReserved,
                // R20-6: `snakeCell` is raw UTF-8, and the collection's ADMIN
                // door now refuses a suffix with a byte >= 0x80 (TEP-64 says the
                // URI is ASCII, and the suffix is immutable per item). The
                // MINTER door skips the check — the registrar has already bound
                // the content to the name — but a test that mints through both
                // must build the suffix the way every issuance path does.
                individualContent: content ?? uriSuffixCell(name),
            }),
        });
        return { idx, res, item: itemAddress(itemCode, idx, collAddr) };
    }

    async function getNftData(item: Address) {
        const r = await blockchain.runGetMethod(item, 'get_nft_data');
        const st = r.stackReader;
        return {
            init: st.readBoolean(),
            index: st.readBigNumber(),
            collection: st.readAddress(),
            owner: st.readAddressOpt(),
            content: st.readCellOpt(),
        };
    }

    async function getNameRecord(item: Address) {
        const r = await blockchain.runGetMethod(item, 'get_name_record');
        const st = r.stackReader;
        return {
            expiresAt: Number(st.readBigNumber()),
            isReserved: st.readBoolean(),
            withinGrace: st.readBoolean(),
        };
    }

    it('1. collection data: non-sequential indexes + admin + content', async () => {
        const r = await blockchain.runGetMethod(collAddr, 'get_collection_data');
        const st = r.stackReader;
        expect(Number(st.readBigNumber())).toBe(-1);
        // Read it the way a TEP-64 client does: tag first, THEN the URI. The old
        // assertion did a bare loadStringTail, which is what let an untagged
        // content cell pass unnoticed (V7-31) — a decoder that never checks the
        // tag cannot tell offchain content from an onchain dictionary.
        const content = st.readCell().beginParse();
        expect(content.loadUint(8), 'TEP-64 offchain tag').toBe(0x01);
        expect(content.loadStringTail()).toBe('https://meta.example/collection.json');
        expect(st.readAddress().equals(admin.address)).toBe(true);
    });

    it('2. royalty_params get + TEP-66 report message', async () => {
        const r = await blockchain.runGetMethod(collAddr, 'royalty_params');
        const st = r.stackReader;
        expect(Number(st.readBigNumber())).toBe(5);
        expect(Number(st.readBigNumber())).toBe(100);
        expect(st.readAddress().equals(foundation.address)).toBe(true);

        const res = await alice.send({ to: collAddr, value: toNano('0.05'), body: getRoyaltyParamsBody() });
        const back = txsTo(res, alice.address).find((t: any) => opOfInMsg(t) === Op.reportRoyaltyParams);
        expect(back).toBeDefined();
    });

    it('3. mint from registrar deploys item at the predicted address with full rights record', async () => {
        const expiry = NOW + 2 * YEAR;
        const { idx, res, item } = await mint('🚀🌙', alice.address, expiry);
        expect(exitCodeOfTxTo(res, collAddr)).toBe(0);
        expect(exitCodeOfTxTo(res, item)).toBe(0);

        const data = await getNftData(item);
        expect(data.init).toBe(true);
        expect(data.index).toBe(idx);
        expect(data.collection.equals(collAddr)).toBe(true);
        expect(data.owner!.equals(alice.address)).toBe(true);
        expect(decodeUriSuffix(data.content!.beginParse().loadStringTail())).toBe('🚀🌙');   // R20-6: percent-encoded on chain

        const rec = await getNameRecord(item);
        expect(rec.expiresAt).toBe(expiry);
        expect(rec.isReserved).toBe(false);
        expect(rec.withinGrace).toBe(true);
    });

    it('4. get_nft_address_by_index matches deployed item', async () => {
        const { item, idx } = await mint('🔥🐍💎', alice.address, NOW + YEAR);
        const r = await blockchain.runGetMethod(collAddr, 'get_nft_address_by_index', [
            { type: 'int', value: idx },
        ]);
        expect(r.stackReader.readAddress().equals(item)).toBe(true);
    });

    it('5. get_nft_content = offchain concat (0x01 + common + individual ref)', async () => {
        const individual = uriSuffixCell('🚀🌙');   // R20-6
        const r = await blockchain.runGetMethod(collAddr, 'get_nft_content', [
            { type: 'int', value: nameHash('🚀🌙') },
            { type: 'cell', cell: individual },
        ]);
        const content = r.stackReader.readCell();
        const s = content.beginParse();
        expect(s.loadUint(8)).toBe(0x01);
        // loadStringTail follows the ref chain — a compliant parser sees the
        // full concatenated per-item URI
        expect(s.loadStringTail()).toBe('https://meta.example/items/' + encodeUriSuffix('🚀🌙').toString('ascii'));
    });

    it('6. mint from a random wallet is rejected (not minter/admin)', async () => {
        const { res, item } = await mint('👺👺', alice.address, NOW + YEAR, false, undefined, alice);
        expect(exitCodeOfTxTo(res, collAddr)).toBe(Err.notMinter);
        const state = await blockchain.getContract(item);
        expect(state.accountState?.type ?? 'uninit').not.toBe('active');
    });

    it('7. TEP-62 transfer: owner change + ownership_assigned + excesses + OwnerSynced relayed to registrar', async () => {
        const { idx, item } = await mint('🚀🌙', alice.address, NOW + YEAR);
        const res = await alice.send({
            to: item,
            value: toNano('0.5'),
            body: transferBody({
                newOwner: bob.address,
                responseDestination: alice.address,
                forwardTonAmount: toNano('0.01'),
            }),
        });
        expect(exitCodeOfTxTo(res, item)).toBe(0);

        const data = await getNftData(item);
        expect(data.owner!.equals(bob.address)).toBe(true);

        // ownership_assigned to bob, prev_owner = alice
        const notify = txsTo(res, bob.address).find((t: any) => opOfInMsg(t) === Op.ownershipAssigned);
        expect(notify).toBeDefined();
        const ns = notify.inMessage.body.beginParse();
        ns.loadUint(32); ns.loadUint(64);
        expect(ns.loadAddress().equals(alice.address)).toBe(true);

        // excesses back to alice
        const excess = txsTo(res, alice.address).find((t: any) => opOfInMsg(t) === Op.excesses);
        expect(excess).toBeDefined();

        // OwnerSynced relayed item -> collection -> minter (registrar stand-in)
        const synced = txsTo(res, minter.address).find((t: any) => opOfInMsg(t) === Op.ownerSynced);
        expect(synced).toBeDefined();
        const ss = synced.inMessage.body.beginParse();
        ss.loadUint(32); ss.loadUint(64);
        expect(ss.loadUintBig(256)).toBe(idx);
        expect(ss.loadAddress().equals(bob.address)).toBe(true);
    });

    it('8. transfer by non-owner rejected', async () => {
        const { item } = await mint('🚀🌙', alice.address, NOW + YEAR);
        const res = await bob.send({
            to: item, value: toNano('0.5'),
            body: transferBody({ newOwner: bob.address }),
        });
        expect(exitCodeOfTxTo(res, item)).toBe(Err.notOwner);
    });

    it('9. reserved single: minted to foundation with the reservation note, non-transferable', async () => {
        const note = snakeCell('reserved for a great game and app, coming soon!');
        const { item } = await mint('🚀', foundation.address, 0, true, note);
        const rec = await getNameRecord(item);
        expect(rec.isReserved).toBe(true);
        expect(rec.expiresAt).toBe(0);
        expect(rec.withinGrace).toBe(true); // never expires
        const data = await getNftData(item);
        expect(data.content!.beginParse().loadStringTail()).toContain('coming soon');

        const res = await foundation.send({
            to: item, value: toNano('0.5'),
            body: transferBody({ newOwner: bob.address }),
        });
        expect(exitCodeOfTxTo(res, item)).toBe(Err.reserved);
    });

    it('10. transfer during grace allowed (renewal right conveys), after grace rejected', async () => {
        const expiry = NOW + YEAR;
        const { item } = await mint('🚀🌙', alice.address, expiry);

        blockchain.now = expiry + GRACE_PERIOD - 10; // inside grace
        let res = await alice.send({
            to: item, value: toNano('0.5'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address }),
        });
        expect(exitCodeOfTxTo(res, item)).toBe(0);

        blockchain.now = expiry + GRACE_PERIOD + 10; // past grace
        res = await bob.send({
            to: item, value: toNano('0.5'),
            body: transferBody({ newOwner: alice.address }),
        });
        expect(exitCodeOfTxTo(res, item)).toBe(Err.expired);
    });

    it('11. renewal: UpdateExpiry from registrar extends the term on the item', async () => {
        const expiry = NOW + YEAR;
        // `mintBody` defaults syncNonce to 1, so this item holds ISSUANCE 1.
        const { idx, item } = await mint('🚀🌙', alice.address, expiry);

        // R23-5. A TERM IS A FACT ABOUT AN ISSUANCE, so `storage.expiresAt` is now
        // written only when `msg.syncNonce == storage.syncNonce`. An extension
        // naming a DIFFERENT issuance used to re-arm the clock on an item that
        // still held the PREVIOUS issuance's owner — isWithinGrace() flipped back
        // to true and the stale holder could sell and resolve the name somebody
        // else had paid for. The message is still ACCEPTED (exit 0; a nonce skew
        // is not the sender's error) — it simply has nothing true to say about
        // this item's clock. Pinned here because it is the whole R23-5 property.
        //
        // `updateExpiryBody` still defaults syncNonce to 0 on purpose (an ad-hoc
        // adversarial call must not land on the in-step path), so a renewal test
        // has to name the nonce the item actually holds. Production is unaffected:
        // the registrar always relays the registry's own nonce
        // (`syncNonce: rec.syncNonce`, emoji_registrar_v4.tolk RenewName).
        const stale = await minter.send({
            to: collAddr, value: toNano('0.05'),
            body: updateExpiryBody({ nameHash: idx, newExpiresAt: expiry + 5 * YEAR, syncNonce: 2 }),
        });
        expect(exitCodeOfTxTo(stale, item)).toBe(0);
        expect((await getNameRecord(item)).expiresAt, 'a stale-issuance push must not extend').toBe(expiry);

        const res = await minter.send({
            to: collAddr, value: toNano('0.05'),
            body: updateExpiryBody({ nameHash: idx, newExpiresAt: expiry + 2 * YEAR, syncNonce: 1 }),
        });
        expect(exitCodeOfTxTo(res, item)).toBe(0);
        const rec = await getNameRecord(item);
        expect(rec.expiresAt).toBe(expiry + 2 * YEAR);

        // and the extended term is live: transfer works past the old expiry
        blockchain.now = expiry + GRACE_PERIOD + 1000;
        const res2 = await alice.send({
            to: item, value: toNano('0.5'),
            body: transferBody({ newOwner: bob.address }),
        });
        expect(exitCodeOfTxTo(res2, item)).toBe(0);
    });

    it('12. UpdateExpiry from a random wallet rejected at collection', async () => {
        const { idx } = await mint('🚀🌙', alice.address, NOW + YEAR);
        const res = await alice.send({
            to: collAddr, value: toNano('0.05'),
            body: updateExpiryBody({ nameHash: idx, newExpiresAt: NOW + 10 * YEAR }),
        });
        expect(exitCodeOfTxTo(res, collAddr)).toBe(Err.notMinter);
    });

    it('13. post-grace re-registration reassigns the SAME item to the new owner', async () => {
        const expiry = NOW + YEAR;
        const { item } = await mint('🚀🌙', alice.address, expiry);
        blockchain.now = expiry + GRACE_PERIOD + 100;
        const { res } = await mint('🚀🌙', bob.address, blockchain.now + YEAR);
        expect(exitCodeOfTxTo(res, item)).toBe(0);
        const data = await getNftData(item);
        expect(data.owner!.equals(bob.address)).toBe(true);
        const rec = await getNameRecord(item);
        expect(rec.withinGrace).toBe(true);
    });

    // R7-10 CHANGED THIS TEST'S MEANING, DELIBERATELY. Read before re-flipping it.
    //
    // This used to assert that the item's own clock refuses a reassignment of a
    // live name even from the MINTER. That made the item's replica of the term
    // authoritative over the registrar's record — and the replica is writable by
    // the collection admin, a different key. The consequence was a divergence
    // class that could not be repaired: pin an item's expiry forward, and every
    // later re-registration takes the buyer's money at the registrar while the
    // NFT stays put, for as long as the pin lasts.
    //
    // The registrar only mints after its own assertAvailableForIssue() has
    // passed, so on "may this name be issued to someone new" it is the authority
    // and the item is not. A minter-originated mint now carries that ruling.
    //
    // WHAT THIS GIVES UP, PLAINLY: the item no longer second-guesses a
    // COMPROMISED registrar. That is a real loss, and a small one — a registrar
    // able to mint arbitrarily can already re-issue any name in the registry, so
    // the item guard only ever preserved the NFT half of a name already lost.
    // Against that, the guard was handing a separate key a permanent, unrepairable
    // divorce. The admin path is unchanged and still refused: see
    // tests/R7AdminBounds.spec.ts and tests/R7NftIntegrity.spec.ts.
    it('14. a MINTER reassign is authoritative; the ADMIN path is still refused', async () => {
        const expiry = NOW + YEAR;
        const { item } = await mint('🚀🌙', alice.address, expiry);

        // minter-originated: the registrar has already ruled, so the NFT follows
        const { res } = await mint('🚀🌙', bob.address, NOW + 2 * YEAR);
        expect(exitCodeOfTxTo(res, item)).toBe(0);
        expect((await getNftData(item)).owner!.equals(bob.address)).toBe(true);

        // admin-originated on the same live name: still blocked by the clock
        const viaAdmin = await mint('🚀🌙', alice.address, NOW + YEAR, false, undefined, admin);
        expect(exitCodeOfTxTo(viaAdmin.res, item)).toBe(Err.stillValid);
        expect((await getNftData(item)).owner!.equals(bob.address)).toBe(true);
    });

    it('15. get_static_data -> report_static_data with index + collection', async () => {
        const { idx, item } = await mint('🚀🌙', alice.address, NOW + YEAR);
        const res = await bob.send({ to: item, value: toNano('0.05'), body: getStaticDataBody() });
        const report = txsTo(res, bob.address).find((t: any) => opOfInMsg(t) === Op.reportStaticData);
        expect(report).toBeDefined();
        const s = report.inMessage.body.beginParse();
        s.loadUint(32); s.loadUint(64);
        expect(s.loadUintBig(256)).toBe(idx);
        expect(s.loadAddress().equals(collAddr)).toBe(true);
    });

    it('16. SyncOwner spoof: a wallet cannot forge an owner-sync through the collection', async () => {
        const idx = nameHash('🚀🌙');
        await mint('🚀🌙', alice.address, NOW + YEAR);
        const forged = beginCell()
            .storeUint(Op.syncOwner, 32).storeUint(0, 64)
            .storeUint(idx, 256).storeAddress(bob.address)
            .storeUint(1, 32)          // syncNonce — a well-formed forgery, so the
            .endCell();                // AUTH check is what rejects it, not a parse error
        const res = await bob.send({ to: collAddr, value: toNano('0.05'), body: forged });
        expect(exitCodeOfTxTo(res, collAddr)).toBe(Err.notItem);
        const synced = txsTo(res, minter.address).find((t: any) => opOfInMsg(t) === Op.ownerSynced);
        expect(synced).toBeUndefined();
    });

    // R7-11 CHANGED THIS: the rotation is STAGED now, not instant. `minter` is
    // the Mint allow-list AND the destination of the item -> registrar ownership
    // relay, so an instant repoint severed transfer sync in one block with no
    // warning. The migration path still exists — it just runs on a clock, and is
    // publicly visible through handover() for the whole 48 hours.
    it('17. minter rotation: instant during bootstrap, staged once locked', async () => {
        // BOOTSTRAP. Before LockHandover the rotation applies immediately, which
        // is what deploy-time wiring needs — the collection is stood up with the
        // deployer in both slots and rotated to the real registrar once its
        // address exists. Making that wait 48 hours is friction with no safety.
        const boot = await admin.send({ to: collAddr, value: toNano('0.05'), body: setMinterBody(alice.address) });
        expect(exitCodeOfTxTo(boot, collAddr)).toBe(0);
        expect((await blockchain.runGetMethod(collAddr, 'minter')).stackReader.readAddress()
            .equals(alice.address)).toBe(true);

        // LOCK. One-way; nothing clears it.
        const lock = await admin.send({ to: collAddr, value: toNano('0.05'), body: lockHandoverBody() });
        expect(exitCodeOfTxTo(lock, collAddr)).toBe(0);

        const res = await admin.send({ to: collAddr, value: toNano('0.05'), body: setMinterBody(bob.address) });
        expect(exitCodeOfTxTo(res, collAddr)).toBe(0);

        // staged, not applied
        expect((await blockchain.runGetMethod(collAddr, 'minter')).stackReader.readAddress()
            .equals(alice.address)).toBe(true);
        const h = await blockchain.runGetMethod(collAddr, 'handover');
        h.stackReader.readAddress(); h.stackReader.readAddressOpt(); h.stackReader.readBigNumber();
        h.stackReader.readAddress();
        expect(h.stackReader.readAddressOpt()!.equals(bob.address)).toBe(true);   // pendingMinter
        expect(Number(h.stackReader.readBigNumber())).toBeGreaterThan(0);          // pendingMinterAt

        // too early
        const early = await alice.send({ to: collAddr, value: toNano('0.05'), body: applyMinterBody() });
        expect(exitCodeOfTxTo(early, collAddr)).toBe(411);

        // after the delay, anyone may finish it
        blockchain.now = (blockchain.now ?? NOW) + COLLECTION_HANDOVER_TIMELOCK + 1;
        const done = await alice.send({ to: collAddr, value: toNano('0.05'), body: applyMinterBody() });
        expect(exitCodeOfTxTo(done, collAddr)).toBe(0);
        expect((await blockchain.runGetMethod(collAddr, 'minter')).stackReader.readAddress()
            .equals(bob.address)).toBe(true);

        // and staging is still admin-only
        const res2 = await alice.send({ to: collAddr, value: toNano('0.05'), body: setMinterBody(alice.address) });
        expect(exitCodeOfTxTo(res2, collAddr)).toBe(Err.notAdmin);
    });

    it('18. skin-tone / ZWJ / flag names key to distinct items', async () => {
        const a = await mint('👍🏽👍🏽', alice.address, NOW + YEAR);
        const b = await mint('👨‍👩‍👧🚀', alice.address, NOW + YEAR);
        const c = await mint('🇮🇹🇮🇹', alice.address, NOW + YEAR);
        const addrs = new Set([a.item.toString(), b.item.toString(), c.item.toString()]);
        expect(addrs.size).toBe(3);
        for (const it of [a, b, c]) {
            const data = await getNftData(it.item);
            expect(data.init).toBe(true);
            expect(data.index).toBe(it.idx);
        }
    });
});
