// R30/C — BOUNCES, HALF-COMMITTED STATE, AND THE WINDOW WHERE THE REGISTRY
//         AND THE NFT DISAGREE.
//
// Three questions:
//   1. Does a BOUNCED message actually reach `onBouncedMessage`, or can its
//      0xFFFFFFFF-prefixed body fall through to `onInternalMessage` and be
//      mis-parsed?  (All four contracts define a no-op bounce handler; if the
//      routing is wrong, every bounce is an unknown-op refund instead.)
//   2. Can a leg be made to fail such that the system is left half-committed —
//      money taken and no name, or a name and no item, or an item two parties
//      think they own?
//   3. What can be done in the 2-transaction window where the registry still
//      names the SELLER and the item already names the BUYER?
import { describe, it, expect } from 'vitest';
import { beginCell, Cell, Address, toNano } from '@ton/core';
import { internal } from '@ton/sandbox';
import {
    rig, register, ownership, OP, log, g, verdictOf, txsTo, lastTo, GRAM, GRACE, YEAR,
    transferBody, resyncOwnerBody, renewV2Body, pushTermBody, adoptItemBody,
    getInt, getStack, getAddrOpt, outs, balOf, rejectionReason, totalReceived, Rig,
} from './_race';
import {
    makePermanentBody, adminMintBody, setNftCollectionBody, uriSuffixCell, regNameHash,
} from '../../../wrappers/EmojiRegistrarV4';
import { setMinterBody, applyMinterBody, announceMinterBody } from '../../../wrappers/EmojiNft';
import { attest, sigUntil, ATT_PURPOSE } from '../../../tests/_fixture';

const NAME = '🚀🌙';

/** Seed a single (auction/admin-only tier) straight onto `owner`. */
async function seedSingle(r: Rig, name: string, owner: Address) {
    const nameHash = regNameHash(name);
    const content = uriSuffixCell(name);
    await r.admin.send({ to: r.registrar, value: GRAM('3'),
        body: adminMintBody({
            nameHash, emojiCount: 1, numYears: 5, owner, name, content,
            sigValidUntil: sigUntil(r.bc),
            signature: attest(nameHash, 1, content, r.signer.secretKey, sigUntil(r.bc),
                              r.registrar, r.admin.address, r.policy, ATT_PURPOSE.adminMint),
        }) });
    return { nameHash, item: r.itemAddr(nameHash) };
}

describe('R30/C bounce routing and half-commit', () => {
    // -----------------------------------------------------------------------
    it('C1 a bounced body does NOT re-enter onInternalMessage on any of the four', async () => {
        const r = await rig();
        const { item } = await register(r, { name: NAME, units: 2 });

        // A bounced message body is 0xFFFFFFFF followed by (up to) the first 256
        // bits of the original. Hand-craft one at each contract and prove:
        //   - exit 0 (the no-op bounce handler ran),
        //   - ZERO out-messages (so no RejectedRefund ping-pong),
        //   - the value is simply absorbed as a top-up.
        for (const [label, dest] of [['item', item], ['collection', r.collection],
                                     ['registrar', r.registrar]] as [string, Address][]) {
            const body = beginCell().storeUint(0xffffffff, 32)
                .storeUint(OP.transfer, 32).storeUint(1n, 64)
                .storeUint(0, 160).endCell();
            const res = await r.bc.sendMessage(internal({
                from: r.mallory.address, to: dest, value: GRAM('0.05'),
                body, bounced: true,
            }));
            const t = lastTo(res.transactions, dest);
            const v = verdictOf(t);
            const nOut = t.outMessages.size;
            log(`${label}: bounced-in exit=${v.exit} aborted=${v.aborted} outMsgs=${nOut}`);
            expect(v.exit).toBe(0);
            expect(nOut).toBe(0);
        }
    });

    // -----------------------------------------------------------------------
    it('C2 the REAL bounce bodies our own contracts emit are clean no-ops', async () => {
        // A bounce carries `0xFFFFFFFF ‖ first 256 bits of the original body`
        // (BounceMode.Only256BitsOfBody). The two relay legs use exactly that
        // mode, so the bodies below are byte-identical to what mainnet would
        // deliver. Generate each one by making the real receiver throw, capture
        // the bounce message off the transaction, then re-deliver it to the
        // contract that would actually receive it.
        const r = await rig();
        const { item } = await register(r, { name: NAME, units: 2 });

        // (a) OwnerSynced refused by the registrar (wrong sender) -> the bounce
        //     body the COLLECTION would receive.
        const osBody = beginCell().storeUint(OP.ownerSynced, 32).storeUint(1n, 64)
            .storeUint(123n, 256).storeAddress(r.bob.address).storeUint(1, 32).endCell();
        const a = await r.bc.sendMessage(internal({
            from: r.mallory.address, to: r.registrar, value: GRAM('0.1'),
            body: osBody, bounce: true }));
        const bA = a.transactions.find(t => (t.inMessage?.info as any)?.bounced);
        expect(bA).toBeTruthy();
        const bodyA = bA!.inMessage!.body;
        log(`registrar refused OwnerSynced exit=${verdictOf(lastTo(a.transactions, r.registrar)).exit}` +
            `, bounce body bits=${bodyA.beginParse().remainingBits}`);

        // (b) SyncOwner refused by the collection (wrong sender) -> the bounce
        //     body the ITEM would receive.
        const soBody = beginCell().storeUint(OP.syncOwner, 32).storeUint(1n, 64)
            .storeUint(123n, 256).storeAddress(r.bob.address).storeUint(1, 32).endCell();
        const b = await r.bc.sendMessage(internal({
            from: r.mallory.address, to: r.collection, value: GRAM('0.1'),
            body: soBody, bounce: true }));
        const bB = b.transactions.find(t => (t.inMessage?.info as any)?.bounced);
        expect(bB).toBeTruthy();
        const bodyB = bB!.inMessage!.body;
        log(`collection refused SyncOwner exit=${verdictOf(lastTo(b.transactions, r.collection)).exit}` +
            `, bounce body bits=${bodyB.beginParse().remainingBits}`);

        // Re-deliver each to its true recipient.
        for (const [label, dest, body] of [['collection', r.collection, bodyA],
                                           ['item', item, bodyB]] as [string, Address, Cell][]) {
            const res = await r.bc.sendMessage(internal({
                from: label === 'collection' ? r.registrar : r.collection,
                to: dest, value: GRAM('0.02'), body, bounced: true }));
            const t = lastTo(res.transactions, dest);
            log(`${label} <- real bounce: exit=${verdictOf(t).exit} out=${t.outMessages.size}`);
            expect(verdictOf(t).exit).toBe(0);
            expect(t.outMessages.size).toBe(0);
        }
    });

    // -----------------------------------------------------------------------
    it('C2b neither relay leg can be made to bounce at the MAXIMUM resolver set and the '
       + 'MINIMUM transfer funding', async () => {
        // "Can an attacker induce a bounce on a leg they don't control?"
        // The seller picks the transfer value; the item clamps the relay to
        // [NOTIFY_VALUE 0.02, NOTIFY_MAX 0.05]; the collection floor is
        // MIN_RELAY_VALUE 0.015; the registrar fan-out is bounded by
        // MAX_RESOLVERS = 3. Drive the worst combination.
        const r = await rig({ withResolver: true });
        for (const seed of ['res1', 'res2', 'res3']) {
            const res = await r.bc.treasury(seed);
            await r.admin.send({ to: r.registrar, value: GRAM('0.1'),
                body: beginCell().storeUint(0x0000000b, 32).storeUint(0n, 64)
                    .storeAddress(res.address).endCell() });
        }
        const n = await getInt(r.bc, r.registrar, 'resolverCount');
        log(`resolverCount = ${n}`);
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });

        // MIN_TRANSFER_GAS 0.02 + NOTIFY_VALUE 0.02 + fwd 1 nanoton = the floor
        // the item's own assert enforces.
        const minValue = GRAM('0.04') + 1n;
        const res = await r.alice.send({ to: item, value: minValue,
            body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        const legs = res.transactions.map(t => {
            const d: any = t.description;
            const dst = (t.inMessage?.info as any)?.dest?.toString().slice(-6);
            return `${dst}:exit=${d?.computePhase?.exitCode}/act=${d?.actionPhase?.resultCode ?? '-'}` +
                   `${(t.inMessage?.info as any)?.bounced ? ':BOUNCED' : ''}`;
        });
        log(`min-funded transfer legs: ${legs.join(' ')}`);
        const bounced = res.transactions.filter(t => (t.inMessage?.info as any)?.bounced);
        const o = await ownership(r, nameHash, item);
        log(`bounces=${bounced.length} item=${o.itemOwner?.toString().slice(-6)} ` +
            `reg=${o.regOwner?.toString().slice(-6)} agree=${o.agree}`);
        expect(bounced.length).toBe(0);
        expect(o.agree).toBe(true);
    });

    // -----------------------------------------------------------------------
    it('C3 MINT LEG FAILS: name recorded, no item — money taken, no NFT; AdoptItem repairs',
       async () => {
        const r = await rig();
        // Break the collection's minter so the MintFwd is refused (402), while
        // the registrar still believes it is wired. This is the documented
        // R17-1 / R23-5 shape and it is reachable by a runbook mis-ordering.
        await r.admin.send({ to: r.collection, value: GRAM('0.2'),
            body: setMinterBody(r.mallory.address) });
        r.bc.now! += 172800 + 10;
        await r.admin.send({ to: r.collection, value: GRAM('0.2'), body: applyMinterBody() });

        const { nameHash, item, res } = await register(r, { name: NAME, units: 2 });
        const atCol = lastTo(res.transactions, r.collection);
        log(`collection Mint exit=${verdictOf(atCol).exit} (402 = ERR_NOT_MINTER)`);
        const o1 = await ownership(r, nameHash, item);
        log(`after paid registration: reg=${o1.regOwner?.toString().slice(-6)} itemInit=${o1.itemInit}`);
        expect(o1.regOwner!.equals(r.alice.address)).toBe(true);
        expect(o1.itemInit).toBe(false);                 // paid, no NFT

        // Put the minter back, then repair with the permissionless AdoptItem.
        await r.admin.send({ to: r.collection, value: GRAM('0.2'),
            body: setMinterBody(r.registrar) });
        r.bc.now! += 172800 + 10;
        await r.admin.send({ to: r.collection, value: GRAM('0.2'), body: applyMinterBody() });
        const rep = await r.carol.send({ to: r.registrar, value: GRAM('0.7'),
            body: adoptItemBody(nameHash, 5n) });
        const o2 = await ownership(r, nameHash, item);
        // R17-1's accepted residual, measured here rather than assumed: a repair
        // carries no `content` and (R20-7) no `label`, so the rescued item has an
        // empty TEP-64 individual content and an empty `get_domain`.
        let domain = '<throw>';
        try {
            const d = await r.bc.runGetMethod(item, 'get_domain', []);
            const sl = d.stackReader.readCell().beginParse();
            domain = `'${sl.loadBuffer(sl.remainingBits / 8).toString('utf8')}'`;
        } catch { /* keep <throw> */ }
        const nd = await getStack(r.bc, item, 'get_nft_data');
        nd.readBoolean(); nd.readBigNumber(); nd.readAddress(); nd.readAddressOpt();
        const ic = nd.readCell();
        log(`after AdoptItem: itemInit=${o2.itemInit} item=${o2.itemOwner?.toString().slice(-6)} ` +
            `nonce ${o2.itemNonce}/${o2.regNonce} agree=${o2.agree} ` +
            `get_domain=${domain} individualContent=${ic.bits.length}b/${ic.refs.length}refs ` +
            `<- R17-1 residual: repaired items have no name and no URI`);
        expect(o2.itemInit).toBe(true);
        expect(o2.agree).toBe(true);

        // ...and the repaired item can be SOLD (the R17-1 residual).
        const sale = await r.alice.send({ to: item, value: GRAM('0.3'),
            body: transferBody({ queryId: 2n, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        const o3 = await ownership(r, nameHash, item);
        log(`repaired item sale: exit=${verdictOf(lastTo(sale.transactions, item)).exit} ` +
            `item=${o3.itemOwner?.toString().slice(-6)} agree=${o3.agree}`);
        expect(o3.itemOwner!.equals(r.bob.address)).toBe(true);
        expect(o3.agree).toBe(true);
    });

    // -----------------------------------------------------------------------
    it('C4 AdoptItem fired INSIDE a live transfer cannot seize the item back', async () => {
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });

        await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.25'),
            body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        await r.st.step();                              // item now says Bob; registry says Alice
        // Mallory adopts while the registry still holds Alice.
        await r.st.pushInternal({ from: r.mallory.address, to: r.registrar, value: GRAM('0.7'),
            body: adoptItemBody(nameHash, 42n) });
        const txs = await r.st.drain();

        const atItem = txsTo(txs, item);
        log(`item txs during adopt race: ${atItem.map(t => verdictOf(t).exit).join(', ')}`);
        const o = await ownership(r, nameHash, item);
        log(`item=${o.itemOwner?.toString().slice(-6)} reg=${o.regOwner?.toString().slice(-6)} agree=${o.agree}`);
        expect(o.itemOwner!.equals(r.bob.address)).toBe(true);
        expect(o.regOwner!.equals(r.bob.address)).toBe(true);
    });

    // -----------------------------------------------------------------------
    it('C5 AdoptItem fired inside a live transfer whose relay is DROPPED', async () => {
        // The nastier version of C4: the relay never arrives, so the registry is
        // pinned on the seller and the adopt has an unbounded window.
        const r = await rig();
        const { nameHash, item } = await register(r, { name: NAME, units: 2 });

        await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.25'),
            body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        await r.st.step();
        r.st.drop(r.st.findOp(OP.syncOwner));
        await r.st.drain();

        const adopt = await r.mallory.send({ to: r.registrar, value: GRAM('0.7'),
            body: adoptItemBody(nameHash, 43n) });
        const atItem = lastTo(adopt.transactions, item);
        log(`adopt-on-desynced-item exit=${verdictOf(atItem).exit} (421 = ALREADY_IN_SYNC)`);
        const o = await ownership(r, nameHash, item);
        log(`item=${o.itemOwner?.toString().slice(-6)} reg=${o.regOwner?.toString().slice(-6)}`);
        expect(o.itemOwner!.equals(r.bob.address)).toBe(true);   // Bob keeps the NFT
        expect(verdictOf(atItem).exit).toBe(421);
    });

    // -----------------------------------------------------------------------
    it('C6 MakePermanent in the registry-lag window: the SELLER pays, the BUYER gets it',
       async () => {
        // MakePermanent is the only op gated on the REGISTRY's owner rather than
        // the item's. For the 2 transactions between an item sale and the relay
        // landing, that owner is the seller.
        const r = await rig();
        const { nameHash, item } = await seedSingle(r, '🚀', r.alice.address);
        const permPrice = await getInt(r.bc, r.registrar, 'permanentPrice');
        log(`permanentPrice = ${g(permPrice)} GRAM`);

        // Alice sells to Bob, then MakePermanent lands INSIDE the window.
        await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.3'),
            body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        await r.st.step();                                    // item -> Bob
        await r.st.pushInternal({ from: r.alice.address, to: r.registrar,
            value: permPrice + GRAM('1'), body: makePermanentBody(nameHash, 77n) });
        const txs = await r.st.drain();

        const mp = txsTo(txs, r.registrar).find(t => {
            const s = t.inMessage!.body.beginParse();
            return s.remainingBits >= 32 && s.preloadUint(32) === 0x0000004b;
        });
        const exit = verdictOf(mp).exit;
        const isPerm = await getInt(r.bc, r.registrar, 'isPermanent', [nameHash]);
        const o = await ownership(r, nameHash, item);
        log(`MakePermanent-in-window: exit=${exit} isPermanent=${isPerm} ` +
            `owner item=${o.itemOwner?.toString().slice(-6)} reg=${o.regOwner?.toString().slice(-6)}`);
        // Record the outcome; the assertion is only that no state is corrupted.
        expect(o.agree).toBe(true);
        if (exit === 0) {
            log('  -> ACCEPTED: the SELLER paid ~1000 GRAM to upgrade a name the BUYER now owns');
            expect(isPerm).toBe(-1n);
        }
    });

    // -----------------------------------------------------------------------
    it('C7 the reverse: the BUYER cannot MakePermanent until the relay lands', async () => {
        const r = await rig();
        const { nameHash, item } = await seedSingle(r, '🚀', r.alice.address);
        const permPrice = await getInt(r.bc, r.registrar, 'permanentPrice');

        await r.st.pushInternal({ from: r.alice.address, to: item, value: GRAM('0.3'),
            body: transferBody({ queryId: 1n, newOwner: r.bob.address,
                                 responseDestination: r.alice.address, forwardTonAmount: 1n }) });
        await r.st.step();
        const before = await balOf(r.bc, r.bob.address);
        await r.st.pushInternal({ from: r.bob.address, to: r.registrar,
            value: permPrice + GRAM('1'), body: makePermanentBody(nameHash, 78n) });
        const txs = await r.st.drain();
        const reason = rejectionReason({ transactions: txs } as any, r.bob.address);
        const back = totalReceived({ transactions: txs } as any, r.bob.address);
        log(`buyer MakePermanent-in-window: refund reason=${reason} returned=${g(back)} of ${g(permPrice + GRAM('1'))}`);
        expect(reason).toBe(409);                       // ERR_NOT_NAME_OWNER
        expect(back).toBeGreaterThan(permPrice);        // refunded, not confiscated
    });
});
