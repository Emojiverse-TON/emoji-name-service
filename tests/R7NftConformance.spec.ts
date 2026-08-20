// R7NftConformance.spec.ts — R7-14. What a marketplace actually sends, and what
// it actually reads back.
//
// The existing NFT tests prove the LIFECYCLE works. This one proves the
// STANDARD does, which is a different claim and had three holes:
//
//   1. Every transfer in the repo was built by a wrapper that omitted TEP-62's
//      `(Either Cell ^Cell)` prefix bit on `forward_payload` and could not set
//      `custom_payload` at all. The contract parses the tail as
//      RemainingBitsAndRefs so it accepted the malformed body and nothing broke
//      — but the shape a real Getgems or Tonkeeper transfer carries had never
//      been run through this contract even once.
//   2. Only the POSITIVE branches were checked. `ownership_assigned` is emitted
//      only when `forwardTonAmount > 0` and `excesses` only when
//      `responseDestination` is set — and both of those are the arguments the
//      rest of the suite happens to pass. Nothing pinned the absence.
//   3. Two item handlers had no builder that could reach them with the right
//      body shape (`UpdateExpiry`, `InitOrReassign`), so the item's own
//      `ERR_NOT_COLLECTION` guard — the only thing between a stranger and an
//      arbitrary expiry write — was never attacked directly.
//
// Everything here is written from the integrator's side: the assertions are
// about the bytes on the wire and the values in the messages, not about
// internal state.
import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, exitOf, totalReceived, Stack, ITEM_CODE, COL_CODE, sigUntil } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody,
} from '../wrappers/EmojiRegistrarV4';
import {
    Op, transferBody, getStaticDataBody, getRoyaltyParamsBody, setRoyaltyBody,
    itemUpdateExpiryBody, initOrReassignBody, resyncOwnerBody, uriPrefixCell,
    offchainContentCell, collectionStorageCell, snakeCell, announceMinterBody } from '../wrappers/EmojiNft';

const ERR_NOT_COLLECTION = 402;
const ERR_INSUFFICIENT_VALUE = 412;
// R20-1: 0.16 + 0.05 put the transfer floor at 0.21, five times what Tonkeeper
// attaches to an NFT transfer (nftTransferBase 0.05) and twice MyTonWallet's
// (NFT_TRANSFER_AMOUNT 0.1). Neither is overridable, so a name could not be
// moved from either wallet. Both constants are 0.02 now; the floor is 0.04.
const NOTIFY_VALUE = GRAM('0.02');
// R20-2: 0.4 was EXACTLY basechain max_tx_gas_price, so a capped relay ate the
// whole TEP-62 §1.3 excesses allowance and the item's own fees spilled past it.
// R23: 0.39 -> 0.05. `max_tx_gas_price` is not a constant, it is
// `gas_limit x gas_price` out of ConfigParam 21, and basechain gas fell 6x on
// 2026-04-29 — taking it to 0.0667. §1.3 SUBTRACTS that quantity, so the cheaper
// chain made the clause six times stricter and 0.39 stopped satisfying it: every
// transfer above ~0.09 GRAM routed up to 0.373 of the sender's money down the
// relay instead of home in the excesses. 0.05 is derived from the LIVE row the
// same way 0.39 was derived from the old one.
const NOTIFY_MAX = GRAM('0.05');
const MIN_TRANSFER_GAS = GRAM('0.02');
const ITEM_MIN_STORAGE = GRAM('0.05');
// R20-5: the item's whole 8-record rent budget, prepaid at the mint and carried
// across a sale by AskTransfer's reserve rather than swept back to the seller.
// R22-1 raised it 0.36 -> 0.48 (worst-case freeze horizon 11.80 y vs a 10 y term).
const ITEM_FULL_RENT = GRAM('0.48');

let s: Stack;

async function stack() {
    s = await deployStack({ fund: '400' });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
}

async function buy(who: SandboxContract<TreasuryContract>, name: string, salt: bigint, count = 2) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await who.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, who.address)) });
    s.bc.now! += 120;
    const r = await who.send({
        to: s.registrar, value: GRAM('60'),
        body: revealBody({
            nameHash: h, salt, emojiCount: count, numYears: 1, newOwner: who.address, name, content,
            signature: signAttestationV2(h, count, content, s.signer.secretKey, sigUntil(), s.registrar, who.address),
        }),
    });
    return { h, exit: exitOf(r, s.registrar) };
}

/** Every outbound message in the tree carrying `op`, with its body already
 *  positioned past the opcode. This is how an integrator finds a notification. */
function outByOp(res: any, op: number): { body: any; value: bigint; dest: string; src: string }[] {
    const out: any[] = [];
    for (const t of res.transactions) {
        for (const m of t.outMessages.values()) {
            const b = m.body.beginParse();
            if (b.remainingBits < 32) continue;
            const o = b.preloadUint(32);
            if (o !== op) continue;
            b.skip(32);
            out.push({
                body: b,
                value: (m.info as any).value?.coins ?? 0n,
                dest: m.info.dest?.toString() ?? '',
                src: (m.info as any).src?.toString() ?? '',
            });
        }
    }
    return out;
}

const itemBalance = async (a: Address) => (await s.bc.getContract(a)).balance;

describe('R7-14 · TEP-62 transfer, as a marketplace sends it', () => {
    it('accepts the CONFORMANT body: Either-bit forward payload plus a custom payload', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const a = await buy(alice, '\u{1F680}\u{1F319}', 1n);
        expect(a.exit).toBe(0);

        // the shape a real client sends: custom_payload in a ref, forward_payload
        // behind the Either bit, also in a ref
        const forward = beginCell().storeUint(0, 32).storeStringTail('gm').endCell();
        const custom = beginCell().storeStringTail('marketplace-order-7').endCell();

        const r = await alice.send({
            to: s.itemAddr(a.h), value: GRAM('1'),
            body: transferBody({
                queryId: 0xfeedn, newOwner: bob.address, responseDestination: alice.address,
                customPayload: custom, forwardTonAmount: GRAM('0.05'), forwardPayload: forward,
                conformant: true,
            }),
        });
        expect(exitOf(r, s.itemAddr(a.h))).toBe(0);

        const nft = await s.bc.runGetMethod(s.itemAddr(a.h), 'get_nft_data');
        nft.stackReader.readBigNumber(); nft.stackReader.readBigNumber(); nft.stackReader.readAddress();
        expect(nft.stackReader.readAddressOpt()!.toString()).toBe(bob.address.toString());
    });

    it('the legacy non-conformant body still parses — no integrator is broken by the fix', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const a = await buy(alice, '\u{1F525}\u{1F40D}', 2n);

        const r = await alice.send({
            to: s.itemAddr(a.h), value: GRAM('1'),
            body: transferBody({
                newOwner: bob.address, responseDestination: alice.address,
                forwardTonAmount: GRAM('0.05'),
                forwardPayload: beginCell().storeStringTail('legacy').endCell(),
                conformant: false,
            }),
        });
        expect(exitOf(r, s.itemAddr(a.h))).toBe(0);
    });

    it('ownership_assigned: emitted with the EXACT forward amount, the prev owner and the query id', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const a = await buy(alice, '\u{1F48E}\u{1F31F}', 3n);
        const fwd = GRAM('0.07');
        const payload = beginCell().storeUint(0, 32).storeStringTail('hello').endCell();

        const r = await alice.send({
            to: s.itemAddr(a.h), value: GRAM('1'),
            body: transferBody({
                queryId: 0xabcdn, newOwner: bob.address, responseDestination: alice.address,
                forwardTonAmount: fwd, forwardPayload: payload,
            }),
        });

        const notes = outByOp(r, Op.ownershipAssigned);
        expect(notes.length).toBe(1);
        expect(notes[0].dest).toBe(bob.address.toString());
        // PAY_FEES_SEPARATELY exists precisely so the recipient gets the whole
        // amount and the forward fee comes off the item instead
        expect(notes[0].value).toBe(fwd);
        expect(notes[0].body.loadUintBig(64)).toBe(0xabcdn);          // queryId echoed
        expect(notes[0].body.loadAddress().toString()).toBe(alice.address.toString());  // prev owner
        // and the payload is passed through untouched, which is the only reason
        // a marketplace attaches one
        const tail = notes[0].body;
        expect(tail.remainingBits > 0 || tail.remainingRefs > 0).toBe(true);
    });

    it('ownership_assigned is ABSENT when forwardTonAmount is 0 — the branch the rest of the suite never takes', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const a = await buy(alice, '\u{1F31F}\u{1F680}', 4n);

        const r = await alice.send({
            to: s.itemAddr(a.h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                                 forwardTonAmount: 0n }),
        });
        expect(exitOf(r, s.itemAddr(a.h))).toBe(0);
        expect(outByOp(r, Op.ownershipAssigned).length).toBe(0);
        // the transfer still completed — absence of the notification is not failure
        expect(totalReceived(r, bob.address)).toBe(0n);
    });

    it('excesses: returned to responseDestination, and ABSENT when there is none', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const carol = await s.bc.treasury('carol');

        const a = await buy(alice, '\u{1F947}\u{1F31F}', 5n);
        const withDest = await alice.send({
            to: s.itemAddr(a.h), value: GRAM('1'),
            body: transferBody({ queryId: 7n, newOwner: bob.address,
                                 responseDestination: carol.address, forwardTonAmount: 0n }),
        });
        const ex = outByOp(withDest, Op.excesses);
        expect(ex.length).toBe(1);
        expect(ex[0].dest).toBe(carol.address.toString());          // not the sender — as asked
        expect(ex[0].body.loadUintBig(64)).toBe(7n);

        const b = await buy(carol, '\u{1F6F8}\u{1F30C}', 6n);
        const noDest = await carol.send({
            to: s.itemAddr(b.h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address, responseDestination: null,
                                 forwardTonAmount: 0n }),
        });
        expect(exitOf(noDest, s.itemAddr(b.h))).toBe(0);
        expect(outByOp(noDest, Op.excesses).length).toBe(0);
    });

    it('the excesses sweep hands the item\'s ACCUMULATED balance to the response destination', async () => {
        // Worth stating plainly because it surprises people: excesses uses
        // CARRY_ALL_BALANCE over a reserve of ITEM_MIN_STORAGE, not "return what
        // was left of this message". So anything that ever topped the item up —
        // a well-wisher, a marketplace's rent prepayment — leaves with the next
        // transfer that names a response destination.
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const donor = await s.bc.treasury('donor');
        const a = await buy(alice, '\u{1F3AF}\u{1F3B2}', 7n);

        await donor.send({ to: s.itemAddr(a.h), value: GRAM('3') });   // plain top-up
        const fat = await itemBalance(s.itemAddr(a.h));
        expect(fat).toBeGreaterThan(GRAM('2.5'));

        const r = await alice.send({
            to: s.itemAddr(a.h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                                 forwardTonAmount: 0n }),
        });
        expect(exitOf(r, s.itemAddr(a.h))).toBe(0);

        const after = await itemBalance(s.itemAddr(a.h));
        // R20-5: the sweep stops at ITEM_FULL_RENT, not at the bare floor. That
        // is what makes the BUYER able to write their wallet record at a stock
        // wallet's 0.015 — R19/T7 measured the alternative, which was 412 from
        // both dominant wallets on the first thing anyone does with a name.
        expect(after).toBe(ITEM_FULL_RENT);
        // ...and the seller still receives the rest
        expect(totalReceived(r, alice.address)).toBeGreaterThan(GRAM('2'));
    });

    it('the value guard counts forwardTonAmount — the term no previous test exercised', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const a = await buy(alice, '\u{1F30A}\u{1F40B}', 8n);

        // 0.4 GRAM is comfortably enough for a plain transfer, and nowhere near
        // enough once 0.4 is promised to the recipient
        const short = await alice.send({
            to: s.itemAddr(a.h), value: GRAM('0.41'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                                 forwardTonAmount: GRAM('0.4') }),
        });
        expect(exitOf(short, s.itemAddr(a.h))).toBe(ERR_INSUFFICIENT_VALUE);

        // and the refusal is CLEAN: the assert precedes the state write
        const nft = await s.bc.runGetMethod(s.itemAddr(a.h), 'get_nft_data');
        nft.stackReader.readBigNumber(); nft.stackReader.readBigNumber(); nft.stackReader.readAddress();
        expect(nft.stackReader.readAddressOpt()!.toString()).toBe(alice.address.toString());

        // exactly at the boundary it succeeds
        const exact = GRAM('0.4') + NOTIFY_VALUE + MIN_TRANSFER_GAS;
        const ok = await alice.send({
            to: s.itemAddr(a.h), value: exact,
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address,
                                 forwardTonAmount: GRAM('0.4') }),
        });
        expect(exitOf(ok, s.itemAddr(a.h))).toBe(0);
    });

    it('the relay value saturates at NOTIFY_MAX — paying 10 GRAM relays the same as paying 1', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const carol = await s.bc.treasury('carol');
        const a = await buy(alice, '\u{1F680}\u{1F4A5}', 9n);
        const b = await buy(carol, '\u{1F4A5}\u{1F680}', 10n);

        const relayOf = (res: any, item: Address) =>
            outByOp(res, Op.syncOwner).filter((m) => m.src === item.toString())[0]?.value;

        const cheap = await alice.send({
            to: s.itemAddr(a.h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address, forwardTonAmount: 0n }),
        });
        const lavish = await carol.send({
            to: s.itemAddr(b.h), value: GRAM('10'),
            body: transferBody({ newOwner: bob.address, forwardTonAmount: 0n }),
        });

        expect(relayOf(cheap, s.itemAddr(a.h))).toBe(NOTIFY_MAX);
        expect(relayOf(lavish, s.itemAddr(b.h))).toBe(NOTIFY_MAX);   // capped, not proportional
    });
});

describe('R7-14 · the item guards that had no reachable builder', () => {
    it('a stranger cannot write an expiry directly to an item', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const mallory = await s.bc.treasury('mallory');
        const a = await buy(alice, '\u{1F984}\u{1F409}', 11n);

        const term = async () => {
            const r = await s.bc.runGetMethod(s.itemAddr(a.h), 'get_name_record');
            return r.stackReader.readNumber();
        };
        const before = await term();

        // the RIGHT body shape aimed at the item — no nameHash, because an item
        // already knows which name it is. Before R7-14 no builder produced this,
        // so this guard could not be attacked at all.
        const spoof = await mallory.send({
            to: s.itemAddr(a.h), value: GRAM('0.5'),
            body: itemUpdateExpiryBody({ newExpiresAt: 0xffffffff }),
        });
        expect(exitOf(spoof, s.itemAddr(a.h))).toBe(ERR_NOT_COLLECTION);
        expect(await term()).toBe(before);

        // the collection admin does not get a side door either — the item trusts
        // its collection ADDRESS, not any human
        const byAdmin = await s.admin.send({
            to: s.itemAddr(a.h), value: GRAM('0.5'),
            body: itemUpdateExpiryBody({ newExpiresAt: 0xffffffff }),
        });
        expect(exitOf(byAdmin, s.itemAddr(a.h))).toBe(ERR_NOT_COLLECTION);
        expect(await term()).toBe(before);
    });

    it('a stranger cannot reassign an item directly, bypassing the collection', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const mallory = await s.bc.treasury('mallory');
        const name = '\u{1F9E9}\u{1F9F2}';
        const a = await buy(alice, name, 12n);

        const owner = async () => {
            const r = await s.bc.runGetMethod(s.itemAddr(a.h), 'get_nft_data');
            r.stackReader.readBigNumber(); r.stackReader.readBigNumber(); r.stackReader.readAddress();
            return r.stackReader.readAddressOpt()!.toString();
        };

        const spoof = await mallory.send({
            to: s.itemAddr(a.h), value: GRAM('0.5'),
            body: initOrReassignBody({
                owner: mallory.address, expiresAt: s.bc.now! + YEAR,
                emojiCount: 2, syncNonce: 99, authoritative: true,
                individualContent: uriSuffixCell(name),
            }),
        });
        expect(exitOf(spoof, s.itemAddr(a.h))).toBe(ERR_NOT_COLLECTION);
        expect(await owner()).toBe(alice.address.toString());
        // and the registry is untouched, so no resync can be tricked afterwards
        expect((await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: a.h } as any]))
            .stackReader.readAddress().toString()).toBe(alice.address.toString());
    });

    it('ResyncOwner has its own value floor, and refuses below it', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const stranger = await s.bc.treasury('stranger');
        const a = await buy(alice, '\u{1F9ED}\u{1F5FA}', 13n);

        // the heal is permissionless BUT must be funded to reach every resolver;
        // an under-funded heal that half-completed would be worse than none
        // R20-1: the ResyncOwner floor is NOTIFY_VALUE + MIN_TRANSFER_GAS = 0.04
        // (was 0.21), so 0.1 now CLEARS it. 0.03 is what under-funded looks like.
        const poor = await stranger.send({
            to: s.itemAddr(a.h), value: GRAM('0.03'), body: resyncOwnerBody(),
        });
        expect(exitOf(poor, s.itemAddr(a.h))).toBe(ERR_INSUFFICIENT_VALUE);

        const funded = await stranger.send({
            to: s.itemAddr(a.h), value: NOTIFY_VALUE + MIN_TRANSFER_GAS, body: resyncOwnerBody(),
        });
        expect(exitOf(funded, s.itemAddr(a.h))).toBe(0);
    });
});

describe('R7-14 · what a marketplace reads back', () => {
    it('report_static_data carries the index and collection, and echoes the query id', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const name = '\u{1F4DA}\u{1F4D6}';
        const a = await buy(alice, name, 14n);

        const r = await alice.send({
            to: s.itemAddr(a.h), value: GRAM('0.1'), body: getStaticDataBody(0x1234n),
        });
        const rep = outByOp(r, Op.reportStaticData);
        expect(rep.length).toBe(1);
        expect(rep[0].body.loadUintBig(64)).toBe(0x1234n);
        expect(rep[0].body.loadUintBig(256)).toBe(a.h);                     // index == nameHash
        expect(rep[0].body.loadAddress().toString()).toBe(s.collection.toString());
    });

    it('report_royalty_params carries the same tuple the getter returns', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');

        const getter = await s.bc.runGetMethod(s.collection, 'royalty_params');
        const gNum = getter.stackReader.readNumber();
        const gDen = getter.stackReader.readNumber();
        const gDest = getter.stackReader.readAddress().toString();

        const r = await alice.send({
            to: s.collection, value: GRAM('0.1'), body: getRoyaltyParamsBody(0x99n),
        });
        const rep = outByOp(r, Op.reportRoyaltyParams);
        expect(rep.length).toBe(1);
        expect(rep[0].body.loadUintBig(64)).toBe(0x99n);
        // the MESSAGE is what a royalty-respecting marketplace consumes, and
        // nothing had ever decoded it — only matched the opcode
        expect(rep[0].body.loadUint(16)).toBe(gNum);
        expect(rep[0].body.loadUint(16)).toBe(gDen);
        expect(rep[0].body.loadAddress().toString()).toBe(gDest);
    });

    it('an accepted SetRoyalty actually lands, in both the getter and the report', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const newDest = await s.bc.treasury('royaltyDest');

        expect(exitOf(await s.admin.send({
            to: s.collection, value: GRAM('0.2'),
            body: setRoyaltyBody({ numerator: 250, denominator: 10000, destination: newDest.address }),
        }), s.collection)).toBe(0);

        const g = await s.bc.runGetMethod(s.collection, 'royalty_params');
        expect(g.stackReader.readNumber()).toBe(250);
        expect(g.stackReader.readNumber()).toBe(10000);
        expect(g.stackReader.readAddress().toString()).toBe(newDest.address.toString());

        const r = await alice.send({ to: s.collection, value: GRAM('0.1'), body: getRoyaltyParamsBody() });
        const rep = outByOp(r, Op.reportRoyaltyParams)[0];
        rep.body.loadUintBig(64);
        expect(rep.body.loadUint(16)).toBe(250);
        expect(rep.body.loadUint(16)).toBe(10000);
        expect(rep.body.loadAddress().toString()).toBe(newDest.address.toString());
    });

    it('get_nft_content decodes as a TEP-64 snake for EVERY index, not just one', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const names = ['\u{1F34E}\u{1F34F}', '\u{1F34C}\u{1F34D}', '\u{1F347}\u{1F348}'];
        const hashes: bigint[] = [];
        let salt = 20n;
        for (const n of names) {
            const a = await buy(alice, n, salt++);
            expect(a.exit).toBe(0);
            hashes.push(a.h);
        }

        // walk the snake exactly as a marketplace indexer would
        const decode = (root: Cell): string => {
            let sl = root.beginParse();
            expect(sl.loadUint(8)).toBe(0x01);          // TEP-64 offchain tag
            let out = '';
            for (;;) {
                out += sl.loadBuffer(Math.floor(sl.remainingBits / 8)).toString('utf8');
                if (sl.remainingRefs === 0) break;
                sl = sl.loadRef().beginParse();
            }
            return out;
        };

        const seen = new Set<string>();
        for (let i = 0; i < names.length; i++) {
            const r = await s.bc.runGetMethod(s.collection, 'get_nft_content', [
                { type: 'int', value: hashes[i] } as any,
                { type: 'cell', cell: uriSuffixCell(names[i]) } as any,
            ]);
            const uri = decode(r.stackReader.readCell());
            expect(() => new URL(uri)).not.toThrow();
            // the whole point of R7-7: two different names must not resolve to
            // the same metadata
            expect(seen.has(uri), `${names[i]} collides with an earlier name`).toBe(false);
            seen.add(uri);
        }
        expect(seen.size).toBe(names.length);
    });
});

describe('R7-15 · the collection constructor refuses what its setters refuse', () => {
    // These bounds cannot be enforced on chain at construction — the contract
    // reads its genesis storage verbatim — so the builder is the only place they
    // can be caught, and a bad genesis is permanent where a bad SetContent is not.
    const base = () => ({
        admin: s.admin.address,
        minter: s.registrar,
        itemCode: ITEM_CODE(),
        collectionContent: offchainContentCell('https://x.example/c.json'),
        commonContent: uriPrefixCell('https://x.example/i/'),
        royalty: { numerator: 5, denominator: 100, destination: s.admin.address },
    });

    it('a commonContent carrying a ref is refused (R7-7 at deploy time)', async () => {
        await stack();
        const withRef = beginCell()
            .storeStringTail('https://x.example/i/')
            .storeRef(beginCell().storeStringTail('tail').endCell())
            .endCell();
        expect(() => collectionStorageCell({ ...base(), commonContent: withRef }))
            .toThrow(/ZERO refs/);
    });

    it('an oversized commonContent is refused', async () => {
        await stack();
        // snakeCell chains into refs past one cell, so build a single fat cell
        const fat = beginCell().storeStringTail('h'.repeat(115)).endCell();
        expect(fat.beginParse().remainingBits).toBeGreaterThan(900);
        expect(() => collectionStorageCell({ ...base(), commonContent: fat })).toThrow(/900/);
    });

    it('a royalty above the SetRoyalty ceiling is refused at deploy too', async () => {
        await stack();
        expect(() => collectionStorageCell({
            ...base(), royalty: { numerator: 100, denominator: 100, destination: s.admin.address },
        })).toThrow(/ceiling/);
        expect(() => collectionStorageCell({
            ...base(), royalty: { numerator: 3001, denominator: 10000, destination: s.admin.address },
        })).toThrow(/ceiling/);
        // and exactly at the ceiling is fine, matching SetRoyalty
        expect(() => collectionStorageCell({
            ...base(), royalty: { numerator: 3000, denominator: 10000, destination: s.admin.address },
        })).not.toThrow();
    });

    it('a zero denominator is refused before it can reach a division', async () => {
        await stack();
        expect(() => collectionStorageCell({
            ...base(), royalty: { numerator: 0, denominator: 0, destination: s.admin.address },
        })).toThrow(/denominator/);
    });

    it('the shipped fixture config is itself deployable — the guard is not merely decorative', async () => {
        await stack();
        expect(() => collectionStorageCell(base())).not.toThrow();
        // and the deployed collection agrees with what was asked for
        const g = await s.bc.runGetMethod(s.collection, 'royalty_params');
        expect(g.stackReader.readNumber()).toBe(5);
        expect(g.stackReader.readNumber()).toBe(100);
    });
});
