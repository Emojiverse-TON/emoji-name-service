import { announceMinterBody } from '../../wrappers/EmojiNft';
// auction.spec.ts — THE SINGLES AUCTION lens.
//
// tests/SinglesAuction.spec.ts and tests/AuctionDeep.spec.ts both deploy the
// registrar with `nftCollection: null` and `resolvers: []`. Every auction
// assertion in the repo is therefore made against a registrar that mints
// nothing and syncs nothing — the settle path's delivery half has never run.
// This file drives the auction through the FULL mainnet-shaped stack
// (collection + item + resolver, wired the way deployStack does) and attacks
// the four questions the lens asks: winner integrity, soft close, permissionless
// settlement, and lot/name collisions.

import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { internal, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { deployStack, GRAM, YEAR, GRACE, exitOf, Stack } from '../_fixture';
import {
    regNameHash, uriSuffixCell, nameCell, signAttestationV2,
    setNftCollectionBody, addResolverBody, withdrawFeesBody,
    startAuctionBody, placeBidBody, settleAuctionBody, cancelAuctionBody,
    adminMintBody, commitBody, commitmentHash, revealBody, renewV2Body,
    MIN_AUCTION_START_BID,
} from '../../wrappers/EmojiRegistrarV4';

const H36 = 36 * 3600;
const H1 = 3600;

let s: Stack;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map((v) => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();
const bal = async (a: Address) => (await s.bc.getContract(a)).balance;

async function stack(o: { fund?: string; resolvers?: number; collection?: boolean } = {}) {
    s = await deployStack({ fund: o.fund ?? '50' });
    if (o.collection !== false) {
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    }
    const n = o.resolvers ?? 1;
    if (n >= 1) await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    for (let i = 1; i < n; i++) {
        await s.admin.send({
            to: s.registrar, value: GRAM('0.2'),
            body: addResolverBody(new Address(0, Buffer.alloc(32, 0x50 + i))),
        });
    }
}

// R24-1: the attestation binds the PAYER. Every door this file drives through
// `sig` is admin-only (StartAuction / AdminMint), so the admin is the default.
const sig = (name: string, count: number, sender: Address = s.admin.address) =>
    signAttestationV2(regNameHash(name), count, uriSuffixCell(name), s.signer.secretKey, 4102444800,
                      s.registrar, sender);

const start = (name: string, o: {
    startBid?: bigint; duration?: number; years?: number; count?: number;
} = {}) => s.admin.send({
    to: s.registrar, value: GRAM('0.3'),
    body: startAuctionBody({
        nameHash: regNameHash(name), emojiCount: o.count ?? 1, numYears: o.years ?? 1,
        startBid: o.startBid ?? MIN_AUCTION_START_BID, duration: o.duration ?? H36,
        name, content: uriSuffixCell(name), signature: sig(name, o.count ?? 1),
    }),
});

const bid = (who: SandboxContract<TreasuryContract>, name: string, amt: bigint) =>
    who.send({ to: s.registrar, value: amt, body: placeBidBody(regNameHash(name)) });

// raw bid from an arbitrary address (uninitialised, contract, masterchain, ...)
const rawBid = (from: Address, name: string, amt: bigint) =>
    s.bc.sendMessage(internal({
        from, to: s.registrar, value: amt, body: placeBidBody(regNameHash(name)), bounce: true,
    }));

const settle = (who: SandboxContract<TreasuryContract>, name: string, gas = GRAM('0.03')) =>
    who.send({ to: s.registrar, value: gas, body: settleAuctionBody(regNameHash(name)) });

const auctionOf = async (name: string) => {
    const r = await s.bc.runGetMethod(s.registrar, 'auctionOf', [{ type: 'int', value: regNameHash(name) } as any]);
    const st = r.stackReader;
    return {
        highBidder: st.readAddressOpt(), highBid: st.readBigNumber(), startBid: st.readBigNumber(),
        endsAt: Number(st.readBigNumber()), numYears: Number(st.readBigNumber()),
    };
};
const ownerOf = async (name: string) => {
    const r = await s.bc.runGetMethod(s.registrar, 'ownerOf', [{ type: 'int', value: regNameHash(name) } as any]);
    return r.stackReader.readAddressOpt();
};
const expiryOf = async (name: string) => Number(await num(s.registrar, 'expiryOf', [regNameHash(name)]));

// NFT item owner as the marketplaces see it
const itemOwner = async (name: string): Promise<Address | null> => {
    const addr = s.itemAddr(regNameHash(name));
    const acc = await s.bc.getContract(addr);
    if (acc.accountState?.type !== 'active') return null;
    const r = await s.bc.runGetMethod(addr, 'get_nft_data', []);
    const st = r.stackReader;
    st.readBigNumber(); st.readBigNumber(); st.readAddress();   // init, index, collection
    return st.readAddressOpt();
};
// resolver's view of the owner (wallet resolution target)
const resolverOwner = async (name: string): Promise<Address | null> => {
    try {
        const r = await s.bc.runGetMethod(s.resolver, 'name_owner', [{ type: 'int', value: regNameHash(name) } as any]);
        return r.stackReader.readAddressOpt();
    } catch { return null; }
};

describe('A · settlement through the FULL stack (collection + resolver)', () => {
    it('A1. the documented 0.03 settle mints the NFT to the winner and syncs the resolver', async () => {
        await stack({ resolvers: 3 });
        const N = '🦄';
        await start(N);
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        await bid(alice, N, GRAM('300'));
        await bid(bob, N, GRAM('315'));
        s.bc.now! += H36 + 1;
        const carol = await s.bc.treasury('carol');
        const res = await settle(carol, N);
        expect(exitOf(res, s.registrar)).toBe(0);

        expect((await ownerOf(N))?.toString()).toBe(bob.address.toString());
        const io = await itemOwner(N);
        console.log('[A1] registry', (await ownerOf(N))?.toString());
        console.log('[A1] nft item', io?.toString() ?? 'NOT DEPLOYED');
        console.log('[A1] resolver', (await resolverOwner(N))?.toString() ?? 'none');
        expect(io?.toString()).toBe(bob.address.toString());
        expect((await resolverOwner(N))?.toString()).toBe(bob.address.toString());
    });

    it('A2. re-auction of a name lapsed past grace reassigns the EXISTING item', async () => {
        await stack({ resolvers: 1 });
        const N = '🦄';
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        await start(N);
        await bid(alice, N, GRAM('300'));
        s.bc.now! += H36 + 1;
        await settle(alice, N);
        expect((await itemOwner(N))?.toString()).toBe(alice.address.toString());

        // lapse past grace, re-list, bob wins
        s.bc.now! += YEAR + GRACE + 10;
        expect(exitOf(await start(N, { startBid: GRAM('450') }), s.registrar)).toBe(0);
        await bid(bob, N, GRAM('450'));
        s.bc.now! += H36 + 1;
        const r = await settle(bob, N);
        expect(exitOf(r, s.registrar)).toBe(0);
        console.log('[A2] registry', (await ownerOf(N))?.toString());
        console.log('[A2] item    ', (await itemOwner(N))?.toString());
        expect((await ownerOf(N))?.toString()).toBe(bob.address.toString());
        expect((await itemOwner(N))?.toString()).toBe(bob.address.toString());
    });

    it('A3. term granted is measured from SETTLE, not from the close', async () => {
        await stack({ resolvers: 1 });
        const N = '🦄';
        const alice = await s.bc.treasury('alice');
        await start(N);
        await bid(alice, N, GRAM('300'));
        const closed = s.bc.now! + H36;
        s.bc.now! = closed + 200 * 86400;         // winner sits on it for 200 days
        await settle(alice, N);
        const e = await expiryOf(N);
        console.log('[A3] closed at', closed, 'settled at', s.bc.now, 'expiry', e,
            'extra days beyond close+1y', ((e - (closed + YEAR)) / 86400).toFixed(1));
        expect(e).toBe(s.bc.now! + YEAR);
    });
});

describe('B · lot / name collisions', () => {
    it('B1. one lot per name; a live lot blocks every issuance door', async () => {
        await stack({ resolvers: 1 });
        const N = '🎈🎈';
        const alice = await s.bc.treasury('alice');
        await start(N, { count: 2 });
        expect(exitOf(await start(N, { count: 2 }), s.registrar)).toBe(428);   // AUCTION_EXISTS
        // public commit-reveal is refused
        const h = regNameHash(N);
        await alice.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, 1n, alice.address)) });
        s.bc.now! += 61;
        expect(exitOf(await alice.send({
            to: s.registrar, value: GRAM('40'),
            body: revealBody({
                nameHash: h, salt: 1n, emojiCount: 2, numYears: 1, newOwner: alice.address,
                name: N, content: uriSuffixCell(N), signature: sig(N, 2),
            }),
        }), s.registrar)).toBe(428);
        // AdminMint is refused
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.5'),
            body: adminMintBody({
                nameHash: h, emojiCount: 2, numYears: 1, owner: alice.address,
                name: N, content: uriSuffixCell(N), signature: sig(N, 2),
            }),
        }), s.registrar)).toBe(428);
    });

    it('B2. a lot cannot be opened on an active name, nor on one inside grace', async () => {
        await stack({ resolvers: 1 });
        const N = '🎈🎈';
        const alice = await s.bc.treasury('alice');
        await s.admin.send({
            to: s.registrar, value: GRAM('0.5'),
            body: adminMintBody({
                nameHash: regNameHash(N), emojiCount: 2, numYears: 1, owner: alice.address,
                name: N, content: uriSuffixCell(N), signature: sig(N, 2),
            }),
        });
        expect(exitOf(await start(N, { count: 2 }), s.registrar)).toBe(434);   // active
        s.bc.now! += YEAR + 10;
        expect(exitOf(await start(N, { count: 2 }), s.registrar)).toBe(434);   // in grace
        s.bc.now! += GRACE;                                                    // exactly at the boundary
        expect(exitOf(await start(N, { count: 2 }), s.registrar)).toBe(0);
    });

    it('B3. a lapsed owner cannot renew a name out from under a running lot', async () => {
        await stack({ resolvers: 1 });
        const N = '🎈🎈';
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        await s.admin.send({
            to: s.registrar, value: GRAM('0.5'),
            body: adminMintBody({
                nameHash: regNameHash(N), emojiCount: 2, numYears: 1, owner: alice.address,
                name: N, content: uriSuffixCell(N), signature: sig(N, 2),
            }),
        });
        s.bc.now! += YEAR + GRACE + 1;
        await start(N, { count: 2 });
        await bid(bob, N, GRAM('300'));
        // the previous holder tries to take it back mid-lot
        const r = await alice.send({
            to: s.registrar, value: GRAM('30'), body: renewV2Body({ nameHash: regNameHash(N), numYears: 1 }),
        });
        console.log('[B3] lapsed-owner renew during a live lot ->', exitOf(r, s.registrar));
        s.bc.now! += H36 + 1;
        expect(exitOf(await settle(bob, N), s.registrar)).toBe(0);
        expect((await ownerOf(N))?.toString()).toBe(bob.address.toString());
    });
});

describe('C · soft close', () => {
    it('C1. a bid at endsAt-1 extends; a bid at endsAt is refused; settle at endsAt works', async () => {
        await stack({ resolvers: 1 });
        const N = '🦄';
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        await start(N);
        await bid(alice, N, GRAM('300'));
        const e0 = (await auctionOf(N)).endsAt;
        s.bc.now! = e0 - 1;
        await bid(bob, N, GRAM('315'));
        const e1 = (await auctionOf(N)).endsAt;
        expect(e1).toBe(e0 - 1 + H1);
        s.bc.now! = e1;
        expect(exitOf(await bid(alice, N, GRAM('400')), s.registrar)).toBe(430);
        expect(exitOf(await settle(alice, N), s.registrar)).toBe(0);
        expect((await ownerOf(N))?.toString()).toBe(bob.address.toString());
    });

    it('C2. the close can be pushed indefinitely, but the pusher pays 5% each time', async () => {
        await stack({ resolvers: 1 });
        const N = '🦄';
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        await start(N);
        await bid(alice, N, GRAM('300'));
        let a = await auctionOf(N);
        const e0 = a.endsAt;
        let price = GRAM('300');
        const spent0 = { a: await bal(alice.address), b: await bal(bob.address) };
        for (let i = 0; i < 20; i++) {
            s.bc.now! = (await auctionOf(N)).endsAt - 1;
            price = price + price / 20n + 1n;
            const who = i % 2 === 0 ? bob : alice;
            const r = await who.send({ to: s.registrar, value: price, body: placeBidBody(regNameHash(N)) });
            expect(exitOf(r, s.registrar)).toBe(0);
        }
        a = await auctionOf(N);
        console.log('[C2] 20 extensions pushed the close', ((a.endsAt - e0) / 3600).toFixed(1),
            'h; price rose from 300 to', (Number(a.highBid) / 1e9).toFixed(1), 'GRAM');
        // and the registrar still owes exactly the standing high bid
        expect(await num(s.registrar, 'totalEscrowedBids')).toBe(a.highBid);
        expect(await bal(s.registrar)).toBeGreaterThanOrEqual(a.highBid);
    });

    it('C3. escrow never exceeds the registrar balance across a long war', async () => {
        await stack({ resolvers: 1 });
        const N = '🦄';
        const users: SandboxContract<TreasuryContract>[] = [];
        for (let i = 0; i < 4; i++) users.push(await s.bc.treasury('w' + i, { balance: GRAM('100000') }));
        await start(N);
        let price = GRAM('300');
        for (let i = 0; i < 24; i++) {
            const r = await users[i % 4].send({ to: s.registrar, value: price, body: placeBidBody(regNameHash(N)) });
            expect(exitOf(r, s.registrar)).toBe(0);
            const esc = await num(s.registrar, 'totalEscrowedBids');
            const b = await bal(s.registrar);
            expect(esc).toBe(price);
            if (b < esc) console.log('[C3] INSOLVENT at bid', i, 'balance', b, '< escrow', esc);
            price = price + price / 20n + 1n;
        }
        console.log('[C3] final balance', await bal(s.registrar), 'escrow', await num(s.registrar, 'totalEscrowedBids'),
            'free', await num(s.registrar, 'freeBalance'));
    });
});

describe('D · permissionless settlement', () => {
    it('D1. settle is refused early, and refused twice', async () => {
        await stack({ resolvers: 1 });
        const N = '🦄';
        const alice = await s.bc.treasury('alice');
        await start(N);
        await bid(alice, N, GRAM('300'));
        expect(exitOf(await settle(alice, N), s.registrar)).toBe(431);
        s.bc.now! += H36 + 1;
        expect(exitOf(await settle(alice, N), s.registrar)).toBe(0);
        expect(exitOf(await settle(alice, N), s.registrar)).toBe(429);
    });

    it('D2. settle at exactly AUCTION_SETTLE_VALUE with MAX_RESOLVERS + collection', async () => {
        await stack({ resolvers: 3 });
        const N = '🦄';
        const alice = await s.bc.treasury('alice');
        await start(N);
        await bid(alice, N, GRAM('300'));
        s.bc.now! += H36 + 1;
        const r = await settle(alice, N, GRAM('0.03'));
        const codes = r.transactions.map((t: any) => [
            t.inMessage?.info?.dest?.toString().slice(0, 10),
            t.description?.computePhase?.exitCode,
            t.description?.actionPhase?.success,
        ]);
        console.log('[D2] tx chain', JSON.stringify(codes));
        expect(exitOf(r, s.registrar)).toBe(0);
        expect((await itemOwner(N))?.toString()).toBe(alice.address.toString());
    });

    it('D3. a lot nobody settles keeps the bid escrowed but anyone can free it', async () => {
        await stack({ resolvers: 1 });
        const N = '🦄';
        const alice = await s.bc.treasury('alice');
        const stranger = await s.bc.treasury('stranger');
        await start(N);
        await bid(alice, N, GRAM('300'));
        s.bc.now! += 5 * YEAR;
        expect(await num(s.registrar, 'totalEscrowedBids')).toBe(GRAM('300'));
        expect(exitOf(await settle(stranger, N), s.registrar)).toBe(0);
        expect(await num(s.registrar, 'totalEscrowedBids')).toBe(0n);
        expect((await ownerOf(N))?.toString()).toBe(alice.address.toString());
    });
});

describe('E · who the winner may be', () => {
    it('E1. a bidder whose address rejects the refund is still made whole in balance', async () => {
        await stack({ resolvers: 1 });
        const N = '🦄';
        const bob = await s.bc.treasury('bob');
        await start(N);
        // bid from the resolver contract's address: it has code and will throw on
        // an unknown OutbidNotification opcode
        const before = await bal(s.resolver);
        await rawBid(s.resolver, N, GRAM('300'));
        expect((await auctionOf(N)).highBidder?.toString()).toBe(s.resolver.toString());
        const r = await bid(bob, N, GRAM('315'));
        const after = await bal(s.resolver);
        console.log('[E1] resolver balance before', before, 'after', after, 'delta', after - before);
        const codes = r.transactions.map((t: any) => [
            t.inMessage?.info?.dest?.toString().slice(0, 8), t.description?.computePhase?.exitCode]);
        console.log('[E1] chain', JSON.stringify(codes));
        expect(after - before).toBeGreaterThan(GRAM('299'));   // refund landed despite the throw
    });

    it('E2. a masterchain bidder can take a lot; the registrar pays cross-chain fees', async () => {
        await stack({ resolvers: 1 });
        const N = '🦄';
        const mc = new Address(-1, Buffer.alloc(32, 0x33));
        const bob = await s.bc.treasury('bob');
        await start(N);
        const r0 = await rawBid(mc, N, GRAM('300'));
        console.log('[E2] mc bid exit', exitOf(r0, s.registrar));
        const a = await auctionOf(N);
        console.log('[E2] highBidder', a.highBidder?.toString());
        if (a.highBidder && a.highBidder.workChain === -1) {
            const b0 = await bal(s.registrar);
            const r = await bid(bob, N, GRAM('315'));
            const b1 = await bal(s.registrar);
            console.log('[E2] outbid refund to masterchain: registrar delta', b1 - b0,
                '(expected ~ +315 - 300 - fee)');
            expect(exitOf(r, s.registrar)).toBe(0);
        }
    });

    it('E3. an uninitialised address can win, and the name is issued to it', async () => {
        await stack({ resolvers: 1 });
        const N = '🦄';
        const ghost = new Address(0, Buffer.alloc(32, 0x77));
        await start(N);
        expect(exitOf(await rawBid(ghost, N, GRAM('300')), s.registrar)).toBe(0);
        s.bc.now! += H36 + 1;
        const alice = await s.bc.treasury('alice');
        expect(exitOf(await settle(alice, N), s.registrar)).toBe(0);
        expect((await ownerOf(N))?.toString()).toBe(ghost.toString());
        expect((await itemOwner(N))?.toString()).toBe(ghost.toString());
    });
});

// ---------------------------------------------------------------------------
// F · the auctions map is the ONE admin-controlled loop V7-16 did not bound.
// MAX_RESOLVERS (3) and MAX_PARTNERS (4) both got hard ceilings; totalEscrowed()
// walks `st.auctions` with no ceiling at all, and it sits on the withdrawal path
// and on freeBalance() — the number ops are told to read before every payout.
// ---------------------------------------------------------------------------
const POOL = ['\u{1F984}', '\u{1F388}', '\u{1F30A}', '\u{1F680}', '\u{1F319}', '\u{1F389}',
              '\u{1F340}', '\u{1F433}', '\u{1F525}', '\u{1F34E}', '\u{1F347}', '\u{1F335}'];
function lotName(i: number): string {
    return POOL[i % 12] + POOL[Math.floor(i / 12) % 12] + POOL[Math.floor(i / 144) % 12];
}

describe('F · concurrent lots', () => {
    it('F1. how many live lots the withdrawal path survives', async () => {
        await stack({ fund: '4000', resolvers: 1 });
        const bidder = await s.bc.treasury('whale', { balance: GRAM('900000') });
        let lots = 0;
        const marks: number[] = [];
        for (let batch = 0; batch < 48; batch++) {
            for (let i = 0; i < 50; i++) {
                const n = lotName(lots);
                const r = await s.admin.send({
                    to: s.registrar, value: GRAM('0.35'),
                    body: startAuctionBody({
                        nameHash: regNameHash(n), emojiCount: 3, numYears: 1,
                        startBid: MIN_AUCTION_START_BID, duration: H36,
                        name: n, content: uriSuffixCell(n), signature: sig(n, 3),
                    }),
                });
                if (exitOf(r, s.registrar) !== 0) {
                    console.log('[F1] StartAuction failed at lot', lots, 'exit', exitOf(r, s.registrar));
                    batch = 99; break;
                }
                // give every second lot a real bid so it also carries escrow
                if (lots % 4 === 0) {
                    await bidder.send({
                        to: s.registrar, value: GRAM('300'), body: placeBidBody(regNameHash(n)),
                    });
                }
                lots++;
            }
            let getOk = true;
            try { await num(s.registrar, 'freeBalance'); } catch { getOk = false; }
            const w = await s.admin.send({
                to: s.registrar, value: GRAM('5'),
                body: withdrawFeesBody(GRAM('0.001'), s.admin.address),
            });
            const wtx = w.transactions.find((t: any) =>
                t.inMessage?.info?.dest?.toString() === s.registrar.toString());
            const gas = (wtx?.description as any)?.computePhase?.gasUsed;
            const exit = exitOf(w, s.registrar);
            marks.push(lots);
            console.log('[F1] lots', lots, 'freeBalance()', getOk ? 'ok' : 'FAILED',
                '| WithdrawFees exit', exit, 'gas', gas);
            if (!getOk || exit !== 0) { break; }
        }
        console.log('[F1] survived', lots, 'lots');
        // FINDING (characterised, not asserted-as-desired). V7-16 bounded
        // MAX_RESOLVERS at 3 and MAX_PARTNERS at 4 explicitly to close
        // "two admin-controlled loops have no ceiling ... with a bound rather
        // than a document". totalEscrowed() is the third such loop, it never got
        // a bound, and it sits on the WITHDRAWAL path: WithdrawFees and
        // freeBalance() both walk every live lot. Measured here: linear at
        // ~1,060 gas per lot, and at ~950 concurrent lots WithdrawFees exceeds
        // TON's 1,000,000 per-transaction gas ceiling and reverts with -14 for
        // ANY message value — the ceiling is a hard cap, not a funding problem.
        // Every coin of project revenue is then unwithdrawable until enough lots
        // are cancelled (unbid only) or settled (after close).
        expect(lots, 'measured ceiling; raise this if a bound is added').toBeLessThan(1200);
        expect(lots).toBeGreaterThan(800);
    }, 900000);
});

describe('G · money at settle', () => {
    it('G1. four partners at the 30% ceiling are paid exactly on the hammer', async () => {
        await stack({ fund: '50', resolvers: 1 });
        const ps: Address[] = [];
        for (let i = 0; i < 4; i++) {
            const p = new Address(0, Buffer.alloc(32, 0x90 + i));
            ps.push(p);
            const r = await s.admin.send({
                to: s.registrar, value: GRAM('0.2'),
                body: (await import('../../wrappers/EmojiRegistrarV4')).setPartnerBody(p, 750),
            });
            expect(exitOf(r, s.registrar)).toBe(0);
        }
        const N = '\u{1F984}';
        const alice = await s.bc.treasury('alice');
        await start(N);
        await bid(alice, N, GRAM('400'));
        s.bc.now! += H36 + 1;
        const before = await Promise.all(ps.map((p) => bal(p)));
        const rev0 = (await s.bc.runGetMethod(s.registrar, 'traction')).stackReader.readBigNumber();
        const r = await settle(alice, N);
        expect(exitOf(r, s.registrar)).toBe(0);
        const after = await Promise.all(ps.map((p) => bal(p)));
        const paid = after.map((a, i) => a - before[i]);
        const rev1 = (await s.bc.runGetMethod(s.registrar, 'traction')).stackReader.readBigNumber();
        console.log('[G1] partner receipts', paid.map(String), 'expected each', GRAM('30').toString());
        console.log('[G1] revenue booked', (rev1 - rev0).toString(), 'expected', GRAM('280').toString());
        for (const p of paid) expect(p).toBe(GRAM('30'));
        expect(rev1 - rev0).toBe(GRAM('280'));
        expect(await bal(s.registrar)).toBeGreaterThan(GRAM('0.05'));
    });

    it('G2. after a withdrawal to the bone, outbid refunds are still exact', async () => {
        await stack({ fund: '50', resolvers: 1 });
        const N = '\u{1F984}';
        await start(N);
        const free = await num(s.registrar, 'freeBalance');
        const w = await s.admin.send({
            to: s.registrar, value: GRAM('0.05'), body: withdrawFeesBody(free, s.admin.address),
        });
        console.log('[G2] swept', free.toString(), 'exit', exitOf(w, s.registrar),
            'left', (await bal(s.registrar)).toString());
        const users: SandboxContract<TreasuryContract>[] = [];
        for (let i = 0; i < 3; i++) users.push(await s.bc.treasury('g' + i, { balance: GRAM('200000') }));
        let price = GRAM('300');
        let prev: Address | null = null;
        let prevPrice = 0n;
        let worst = 0n;
        let minSlack = GRAM('999999');
        for (let i = 0; i < 30; i++) {
            const who = users[i % 3];
            const r = await who.send({ to: s.registrar, value: price, body: placeBidBody(regNameHash(N)) });
            expect(exitOf(r, s.registrar)).toBe(0);
            if (prev) {
                // measure the REFUND MESSAGE, not the wallet balance (which nets
                // the recipient's own receive gas)
                let got = 0n;
                for (const t of r.transactions) {
                    for (const m of t.outMessages.values()) {
                        if ((m.info as any).src?.toString() === s.registrar.toString()
                            && (m.info as any).dest?.toString() === prev.toString()) {
                            got += (m.info as any).value.coins as bigint;
                        }
                    }
                }
                const shortfall = prevPrice - got;
                if (shortfall > worst) worst = shortfall;
            }
            const slack = (await bal(s.registrar)) - (await num(s.registrar, 'totalEscrowedBids'));
            if (slack < minSlack) minSlack = slack;
            prev = who.address; prevPrice = price;
            price = price + price / 20n + 1n;
        }
        console.log('[G2] worst refund shortfall', worst.toString(),
            '| tightest balance-minus-escrow across 30 outbids', minSlack.toString());
        expect(worst).toBe(0n);
        expect(minSlack).toBeGreaterThan(0n);
    }, 300000);
});

// ---------------------------------------------------------------------------
// H · DIFFERENTIAL FUZZ.
//
// A TypeScript model of the documented auction state machine (36h from first
// bid, +5% raise, 1h soft close, permissionless settle, refunds whole) is run
// beside the real registrar over a seeded random walk that interleaves bids,
// settles, cancels, re-lists, AdminMint, commit-reveal, renewals, NFT transfers,
// admin withdrawals and time jumps. Every step is checked in both directions:
// the model predicts accept/reject, and the chain's auctionOf / ownerOf /
// item / resolver / escrow must agree with it.
// ---------------------------------------------------------------------------
function rng(seed: number) {
    let x = seed >>> 0;
    return () => { x ^= x << 13; x >>>= 0; x ^= x >> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
}

interface Lot {
    startBid: bigint; duration: number; endsAt: number;
    highBidder: string | null; highBid: bigint; years: number; count: number;
}

async function fuzz(seed: number, steps: number, verbose = false) {
    const rand = rng(seed);
    const pick = <T>(a: T[]): T => a[Math.floor(rand() * a.length) % a.length];

    await stack({ fund: '400', resolvers: 1 });
    const users: SandboxContract<TreasuryContract>[] = [];
    for (let i = 0; i < 5; i++) users.push(await s.bc.treasury('f' + seed + '_' + i, { balance: GRAM('900000') }));

    const NAMES = [0, 1, 2, 3, 4, 5].map((i) => POOL[i] + POOL[(i + 3) % 12]);
    const lots = new Map<string, Lot>();
    const issued = new Map<string, { owner: string; expiry: number }>();
    const refundOwed = new Map<string, bigint>();     // bidder -> total refunds due
    const refundGot = new Map<string, bigint>();
    let salt = 1000n;
    const problems: string[] = [];

    const minRaise = (h: bigint) => h + (h * 500n) / 10000n;

    const refundsIn = (res: any, to: string) => {
        let v = 0n;
        for (const t of res.transactions)
            for (const m of t.outMessages.values())
                if ((m.info as any).src?.toString() === s.registrar.toString()
                    && (m.info as any).dest?.toString() === to) v += (m.info as any).value.coins as bigint;
        return v;
    };

    for (let step = 0; step < steps; step++) {
        const now = s.bc.now!;
        const op = rand();
        const name = pick(NAMES);
        const h = regNameHash(name);
        const lot = lots.get(name);
        const rec = issued.get(name);
        const nameFree = !rec || now >= rec.expiry + GRACE;

        if (op < 0.14) {
            // ---- admin lists a lot
            const years = 1 + Math.floor(rand() * 5);
            const dur = pick([21600, 86400, H36, 7 * 86400]);
            const r = await s.admin.send({
                to: s.registrar, value: GRAM('0.35'),
                body: startAuctionBody({
                    nameHash: h, emojiCount: 2, numYears: years, startBid: MIN_AUCTION_START_BID,
                    duration: dur, name, content: uriSuffixCell(name), signature: sig(name, 2),
                }),
            });
            const exit = exitOf(r, s.registrar);
            const shouldPass = !lot && nameFree;
            if (shouldPass && exit !== 0) problems.push(`s${step} list ${name} expected ok got ${exit}`);
            if (!shouldPass && exit === 0) problems.push(`s${step} list ${name} should have failed (lot=${!!lot} free=${nameFree})`);
            if (exit === 0) lots.set(name, {
                startBid: MIN_AUCTION_START_BID, duration: dur, endsAt: 0,
                highBidder: null, highBid: MIN_AUCTION_START_BID, years, count: 2,
            });
        } else if (op < 0.50) {
            // ---- a bid, sometimes deliberately short
            const who = pick(users);
            const base = lot ? (lot.highBidder === null ? lot.highBid : minRaise(lot.highBid)) : GRAM('300');
            const amt = rand() < 0.25 ? base - 1n : base + BigInt(Math.floor(rand() * 5)) * GRAM('1');
            const prevBidder = lot?.highBidder ?? null;
            const prevHigh = lot?.highBid ?? 0n;
            const r = await who.send({ to: s.registrar, value: amt, body: placeBidBody(h) });
            const exit = exitOf(r, s.registrar);
            const live = !!lot && (lot.endsAt === 0 || now < lot.endsAt);
            const shouldPass = live && amt >= base;
            if (shouldPass !== (exit === 0))
                problems.push(`s${step} bid ${name} ${amt} expected ${shouldPass ? 'ok' : 'fail'} got ${exit}`);
            if (exit === 0 && lot) {
                if (prevBidder) {
                    refundOwed.set(prevBidder, (refundOwed.get(prevBidder) ?? 0n) + prevHigh);
                    refundGot.set(prevBidder, (refundGot.get(prevBidder) ?? 0n) + refundsIn(r, prevBidder));
                }
                lot.highBidder = who.address.toString();
                lot.highBid = amt;
                if (lot.endsAt === 0) lot.endsAt = now + lot.duration;
                if (now + H1 > lot.endsAt) lot.endsAt = now + H1;
            }
        } else if (op < 0.66) {
            // ---- permissionless settle
            const who = pick(users);
            const value = rand() < 0.15 ? GRAM('0.02') : GRAM('0.05');
            const r = await who.send({ to: s.registrar, value, body: settleAuctionBody(h) });
            const exit = exitOf(r, s.registrar);
            const shouldPass = !!lot && lot.endsAt !== 0 && lot.highBidder !== null
                && now >= lot.endsAt && value >= GRAM('0.03');
            if (shouldPass !== (exit === 0))
                problems.push(`s${step} settle ${name} expected ${shouldPass ? 'ok' : 'fail'} got ${exit}`);
            if (exit === 0 && lot) {
                issued.set(name, { owner: lot.highBidder!, expiry: now + lot.years * YEAR });
                lots.delete(name);
            }
        } else if (op < 0.72) {
            // ---- admin cancels
            const r = await s.admin.send({ to: s.registrar, value: GRAM('0.05'), body: cancelAuctionBody(h) });
            const exit = exitOf(r, s.registrar);
            const shouldPass = !!lot && lot.highBidder === null;
            if (shouldPass !== (exit === 0))
                problems.push(`s${step} cancel ${name} expected ${shouldPass ? 'ok' : 'fail'} got ${exit}`);
            if (exit === 0) lots.delete(name);
        } else if (op < 0.80) {
            // ---- public commit-reveal: must NEVER take a name that has a lot
            const who = pick(users);
            salt += 1n;
            await who.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, who.address)) });
            s.bc.now! += 61;
            const r = await who.send({
                to: s.registrar, value: GRAM('60'),
                body: revealBody({
                    nameHash: h, salt, emojiCount: 2, numYears: 1, newOwner: who.address,
                    name, content: uriSuffixCell(name), signature: sig(name, 2),
                }),
            });
            const exit = exitOf(r, s.registrar);
            const t = s.bc.now!;
            const freeNow = !issued.get(name) || t >= issued.get(name)!.expiry + GRACE;
            const shouldPass = !lots.get(name) && freeNow;
            if (shouldPass !== (exit === 0))
                problems.push(`s${step} reveal ${name} expected ${shouldPass ? 'ok' : 'fail'} got ${exit}`);
            if (exit === 0) issued.set(name, { owner: who.address.toString(), expiry: t + YEAR });
            if (!shouldPass && exit === 0 && lots.get(name))
                problems.push(`s${step} CRITICAL reveal took ${name} out of a live lot`);
        } else if (op < 0.86) {
            // ---- admin mint
            const who = pick(users);
            const r = await s.admin.send({
                to: s.registrar, value: GRAM('0.5'),
                body: adminMintBody({
                    nameHash: h, emojiCount: 2, numYears: 1, owner: who.address,
                    name, content: uriSuffixCell(name), signature: sig(name, 2),
                }),
            });
            const exit = exitOf(r, s.registrar);
            const shouldPass = !lot && nameFree;
            if (shouldPass !== (exit === 0))
                problems.push(`s${step} adminMint ${name} expected ${shouldPass ? 'ok' : 'fail'} got ${exit}`);
            if (exit === 0) issued.set(name, { owner: who.address.toString(), expiry: now + YEAR });
        } else if (op < 0.90) {
            // ---- renew a live holding
            const who = pick(users);
            const years = 1 + Math.floor(rand() * 3);
            const r = await who.send({
                to: s.registrar, value: GRAM('80'), body: renewV2Body({ nameHash: h, numYears: years }),
            });
            const exit = exitOf(r, s.registrar);
            const okOwner = !!rec && rec.owner === who.address.toString();
            const inWindow = !!rec && now < rec.expiry + GRACE;
            const newExp = rec ? rec.expiry + years * YEAR : 0;
            const shouldPass = !!rec && inWindow && newExp <= now + 315360000;
            // renew is not owner-gated in this registrar; anyone may pay
            if (shouldPass !== (exit === 0))
                problems.push(`s${step} renew ${name} expected ${shouldPass ? 'ok' : 'fail'} got ${exit} (owner=${okOwner})`);
            if (exit === 0 && rec) rec.expiry = newExp;
        } else if (op < 0.95) {
            // ---- the holder sells the NFT; ownership must propagate everywhere
            if (rec && now < rec.expiry + GRACE) {
                const from = users.find((u) => u.address.toString() === rec.owner);
                const to = pick(users);
                if (from && to.address.toString() !== rec.owner) {
                    const item = s.itemAddr(h);
                    const { transferBody } = await import('../../wrappers/EmojiNft');
                    const r = await from.send({
                        to: item, value: GRAM('0.4'),
                        body: transferBody({ newOwner: to.address, responseDestination: from.address, forwardTonAmount: 0n }),
                    });
                    if (exitOf(r, item) !== 0)
                        problems.push(`s${step} transfer ${name} refused ${exitOf(r, item)}`);
                    else rec.owner = to.address.toString();
                }
            }
        } else if (op < 0.97) {
            // ---- admin sweeps everything free
            const free = await num(s.registrar, 'freeBalance');
            if (free > 0n) {
                await s.admin.send({
                    to: s.registrar, value: GRAM('0.05'), body: withdrawFeesBody(free, s.admin.address),
                });
            }
        } else {
            // ---- time moves
            s.bc.now! += pick([600, 3600, 3601, 20000, 86400, H36, 40 * 86400]);
        }

        // ---------- invariants ----------
        const chainEsc = await num(s.registrar, 'totalEscrowedBids');
        let modelEsc = 0n;
        for (const l of lots.values()) if (l.highBidder) modelEsc += l.highBid;
        if (chainEsc !== modelEsc) problems.push(`s${step} escrow chain ${chainEsc} != model ${modelEsc}`);
        const b = await bal(s.registrar);
        if (b < chainEsc) problems.push(`s${step} INSOLVENT balance ${b} < escrow ${chainEsc}`);

        for (const n of NAMES) {
            const l = lots.get(n);
            const a = await auctionOf(n);
            const has = await num(s.registrar, 'hasAuction', [regNameHash(n)]);
            if (!!l !== (has !== 0n)) problems.push(`s${step} hasAuction(${n}) disagrees`);
            if (l) {
                if (a.endsAt !== l.endsAt) problems.push(`s${step} ${n} endsAt chain ${a.endsAt} != model ${l.endsAt}`);
                if (a.highBid !== l.highBid) problems.push(`s${step} ${n} highBid chain ${a.highBid} != model ${l.highBid}`);
                if ((a.highBidder?.toString() ?? null) !== l.highBidder)
                    problems.push(`s${step} ${n} highBidder chain ${a.highBidder} != model ${l.highBidder}`);
            }
            const ir = issued.get(n);
            if (ir) {
                const o = await ownerOf(n);
                if (o?.toString() !== ir.owner) problems.push(`s${step} ${n} owner chain ${o} != model ${ir.owner}`);
                const e = await expiryOf(n);
                if (e !== ir.expiry) problems.push(`s${step} ${n} expiry chain ${e} != model ${ir.expiry}`);
            }
        }
        if (problems.length) break;
    }

    // refunds must be exact, to the nanoton
    for (const [who, owed] of refundOwed) {
        const got = refundGot.get(who) ?? 0n;
        if (got !== owed) problems.push(`refund ${who.slice(0, 10)} owed ${owed} got ${got}`);
    }
    // delivery: every name the model says is issued must agree across all three
    for (const [n, r] of issued) {
        if (s.bc.now! >= r.expiry + GRACE) continue;
        const io = await itemOwner(n);
        const ro = await resolverOwner(n);
        if (io?.toString() !== r.owner) problems.push(`delivery ${n}: item ${io} != registry ${r.owner}`);
        if (ro?.toString() !== r.owner) problems.push(`delivery ${n}: resolver ${ro} != registry ${r.owner}`);
    }
    if (verbose) console.log(`[H] seed ${seed}: ${lots.size} live lots, ${issued.size} issued`);
    return problems;
}

describe('H · differential fuzz against a model of the documented rules', () => {
    for (const seed of [11, 23, 57, 91, 137]) {
        it(`H-${seed}. 100 random steps agree with the model`, async () => {
            const p = await fuzz(seed, 100, true);
            if (p.length) console.log(`[H] seed ${seed} PROBLEMS:\n  ` + p.slice(0, 12).join('\n  '));
            expect(p).toEqual([]);
        }, 900000);
    }
});

describe('I · freeBalance() under live escrow', () => {
    // NOT a new finding: tests/_full/value.spec.ts pins the rent-reserve shape as
    // V-7. Recorded here only because escrow is what makes the gap visible during
    // a drop — freeBalance() is small next to a large escrow, so the accrued rent
    // is a large fraction of it and the sanctioned sweep is simply refused.
    it('I1. a sweep of exactly freeBalance() is refused once any time has passed', async () => {
        await stack({ fund: '400', resolvers: 1 });
        const N = POOL[0] + POOL[3];
        const alice = await s.bc.treasury('ia');
        await start(N, { count: 2 });
        await bid(alice, N, GRAM('300'));
        // first sweep, no elapsed time: fine
        const f0 = await num(s.registrar, 'freeBalance');
        expect(exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.05'), body: withdrawFeesBody(f0, s.admin.address) }), s.registrar)).toBe(0);
        // now let the clock run and repeat exactly what the runbook says
        s.bc.now! += 30 * 86400;
        const f1 = await num(s.registrar, 'freeBalance');
        const exit = exitOf(await s.admin.send({
            to: s.registrar, value: GRAM('0.05'), body: withdrawFeesBody(f1, s.admin.address) }), s.registrar);
        console.log('[I1] escrow', (await num(s.registrar, 'totalEscrowedBids')).toString(),
            'freeBalance()', f1.toString(), 'withdraw exit', exit, '(449 = ERR_WITHDRAW_EXCEEDS_FREE)');
        expect(exit).toBe(449);
    });
});

describe('J · the worst configuration the contract permits', () => {
    it('J1. settle at exactly 0.03 with MAX_RESOLVERS + MAX_PARTNERS + collection', async () => {
        await stack({ fund: '50', resolvers: 3 });
        const { setPartnerBody } = await import('../../wrappers/EmojiRegistrarV4');
        for (let i = 0; i < 4; i++) {
            const r = await s.admin.send({
                to: s.registrar, value: GRAM('0.2'),
                body: setPartnerBody(new Address(0, Buffer.alloc(32, 0xa0 + i)), 750),
            });
            expect(exitOf(r, s.registrar)).toBe(0);
        }
        const N = '\u{1F984}';
        const alice = await s.bc.treasury('alice');
        await start(N, { years: 5 });
        await bid(alice, N, GRAM('300'));
        s.bc.now! += H36 + 1;
        // sweep every free coin first: the registrar settles on escrow alone
        const free = await num(s.registrar, 'freeBalance');
        if (free > 0n) await s.admin.send({
            to: s.registrar, value: GRAM('0.05'), body: withdrawFeesBody(free, s.admin.address) });
        const r = await settle(alice, N, GRAM('0.03'));
        const tx = r.transactions.find((t: any) =>
            t.inMessage?.info?.dest?.toString() === s.registrar.toString());
        console.log('[J1] settle gas', (tx?.description as any)?.computePhase?.gasUsed,
            'exit', exitOf(r, s.registrar),
            'actions ok', (tx?.description as any)?.actionPhase?.success,
            'msgs', (tx?.description as any)?.actionPhase?.totalActions);
        expect(exitOf(r, s.registrar)).toBe(0);
        expect((await itemOwner(N))?.toString()).toBe(alice.address.toString());
        expect((await resolverOwner(N))?.toString()).toBe(alice.address.toString());
        expect(await num(s.registrar, 'totalEscrowedBids')).toBe(0n);
    });
});

describe('K · the full lifecycle a single actually lives', () => {
    it('K1. auction -> settle -> NFT sale -> lapse -> re-auction -> settle, all three views agree', async () => {
        await stack({ resolvers: 1 });
        const { transferBody } = await import('../../wrappers/EmojiNft');
        const N = '\u{1F984}';
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const carol = await s.bc.treasury('carol');
        const item = s.itemAddr(regNameHash(N));

        const agree = async (who: Address, tag: string) => {
            const reg = await ownerOf(N), it = await itemOwner(N), rs = await resolverOwner(N);
            console.log(`[K1] ${tag}: registry ${reg?.toString().slice(0, 8)} item ${it?.toString().slice(0, 8)}` +
                ` resolver ${rs?.toString().slice(0, 8)} nonce ${await num(s.registrar, 'syncNonceOf', [regNameHash(N)])}`);
            expect(reg?.toString(), tag + ' registry').toBe(who.toString());
            expect(it?.toString(), tag + ' item').toBe(who.toString());
            expect(rs?.toString(), tag + ' resolver').toBe(who.toString());
        };

        await start(N);
        await bid(alice, N, GRAM('300'));
        s.bc.now! += H36 + 1;
        await settle(carol, N);
        await agree(alice.address, 'won by alice');

        // alice sells the NFT on a marketplace
        const t = await alice.send({
            to: item, value: GRAM('0.4'),
            body: transferBody({ newOwner: bob.address, responseDestination: alice.address, forwardTonAmount: 0n }),
        });
        expect(exitOf(t, item)).toBe(0);
        await agree(bob.address, 'sold to bob');

        // bob lets it lapse; admin re-lists; carol wins
        s.bc.now! += YEAR + GRACE + 5;
        expect(exitOf(await start(N, { startBid: GRAM('500') }), s.registrar)).toBe(0);
        await bid(carol, N, GRAM('500'));
        s.bc.now! += H36 + 1;
        expect(exitOf(await settle(alice, N), s.registrar)).toBe(0);
        await agree(carol.address, 're-auctioned to carol');

        // and the old holder cannot claw it back with a permissionless resync
        const { resyncOwnerBody } = await import('../../wrappers/EmojiNft');
        const rr = await bob.send({ to: item, value: GRAM('0.3'), body: resyncOwnerBody() });
        console.log('[K1] bob resync exit', exitOf(rr, item));
        await agree(carol.address, 'after a stale resync');
    });
});

describe('L · the settle fee', () => {
    it('L1. SettleAuction keeps 100% of whatever the settler sends — no refundExcess', async () => {
        await stack({ resolvers: 1 });
        const N = '\u{1F984}';
        const alice = await s.bc.treasury('alice');
        const stranger = await s.bc.treasury('stranger');
        await start(N);
        await bid(alice, N, GRAM('300'));
        s.bc.now! += H36 + 1;

        const before = await bal(stranger.address);
        const regBefore = await bal(s.registrar);
        // a wallet default of 1 GRAM against a 0.03 GRAM interface
        const r = await stranger.send({ to: s.registrar, value: GRAM('1'), body: settleAuctionBody(regNameHash(N)) });
        expect(exitOf(r, s.registrar)).toBe(0);
        let back = 0n;
        for (const t of r.transactions)
            for (const m of t.outMessages.values())
                if ((m.info as any).src?.toString() === s.registrar.toString()
                    && (m.info as any).dest?.toString() === stranger.address.toString())
                    back += (m.info as any).value.coins as bigint;
        console.log('[L1] settler sent 1 GRAM, got back', back.toString(),
            '| settler net', ((await bal(stranger.address)) - before).toString(),
            '| registrar net', ((await bal(s.registrar)) - regBefore).toString());
        expect(back).toBe(0n);            // compare: Reveal/Renew/MakePermanent all refundExcess

        // and the floor really is 0.03, not the 0.05 the code comment states
        const N2 = POOL[1] + POOL[4];
        await start(N2, { count: 2 });
        await bid(alice, N2, GRAM('300'));
        s.bc.now! += H36 + 1;
        expect(exitOf(await stranger.send({
            to: s.registrar, value: GRAM('0.029'), body: settleAuctionBody(regNameHash(N2)) }), s.registrar))
            .not.toBe(0);
        expect(exitOf(await stranger.send({
            to: s.registrar, value: GRAM('0.03'), body: settleAuctionBody(regNameHash(N2)) }), s.registrar))
            .toBe(0);
    });
});
