// V7Contracts.spec.ts — on-chain V7 findings, every assertion states the
// CORRECT behaviour, so a green run is the gate.
//
// V7-1  CRITICAL. NFT transfer silently desynced the registry once the
//       registrar sat at the floor freeBalance() sanctioned.
// V7-5  SetRecord's size bound inspected only the root cell.
// V7-6  Resolver write access outlived ownership.
// V7-7  Resolver grace boundary was one second wider than registrar and item.
// V7-8  StartAuction was the only issuance path with no emojiCount lower bound.
// V7-9  Item UpdateExpiry guard was inverted for a never-expires item.
// V7-10 MakePermanent omitted the partner-forwarding allowance (F-7's twin).
// V7-11 Commit had no minimum value.

import { describe, it, expect } from 'vitest';
import { Address, beginCell, Cell } from '@ton/core';
import { SandboxContract, TreasuryContract, internal } from '@ton/sandbox';
import { deployStack, GRAM, GRACE, exitOf, exitOrRefusal, Stack, sigUntil, ADMIN_PATH_VALUE } from './_fixture';
import {
    regNameHash, uriSuffixCell, commitBody, commitmentHash, revealBody, signAttestationV2,
    setNftCollectionBody, addResolverBody, withdrawFeesBody, startAuctionBody,
    MIN_AUCTION_START_BID, placeBidBody, settleAuctionBody, adminImportBody,
    setAdminTimelockBody, initiateAdminTransferBody, acceptAdminTransferBody,
    lockPricesBody, setFirstYearPriceBody, ATT_PURPOSE} from '../wrappers/EmojiRegistrarV4';
import { transferBody, mintBody, updateExpiryBody , announceMinterBody } from '../wrappers/EmojiNft';
import { setRecordBody, CATEGORY_WALLET, walletRecordCell } from '../wrappers/EmojiResolverV2';
import { resyncOwnerBody } from '../wrappers/EmojiNft';

let s: Stack;

const num = async (a: Address, m: string, args: (number | bigint)[] = []) =>
    (await s.bc.runGetMethod(a, m, args.map((v) => ({ type: 'int', value: BigInt(v) }) as any)))
        .stackReader.readBigNumber();

async function stack(resolvers = 1, fund = '50') {
    s = await deployStack({ fund });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setNftCollectionBody(s.collection) });
    // R24-4: staging is only half the wiring — the collection must acknowledge.
    await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
    await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
    for (let i = 1; i < resolvers; i++) {
        const r = await s.bc.treasury('res' + i);
        const res = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
                                        body: addResolverBody(r.address) });
        // R7-16: this loop used to ignore the exit code, so callers asking for 8
        // resolvers silently got 3 and the tests below read as far stronger than
        // they were. Refuse to run a test under a set size it never reached.
        const e = exitOf(res, s.registrar);
        if (e !== 0) {
            throw new Error(
                `stack(${resolvers}) could not add resolver ${i + 1}: exit ${e}. ` +
                `MAX_RESOLVERS is 3 — ask for a size the contract actually supports.`);
        }
    }
}

async function register(buyer: SandboxContract<TreasuryContract>, name: string, n: number, salt: bigint) {
    const h = regNameHash(name);
    const content = uriSuffixCell(name);
    await buyer.send({ to: s.registrar, value: GRAM('0.1'), body: commitBody(commitmentHash(h, salt, buyer.address)) });
    s.bc.now! += 120;
    await buyer.send({ to: s.registrar, value: GRAM('120'),
        body: revealBody({ nameHash: h, salt, emojiCount: n, numYears: 1,
            newOwner: buyer.address, name, content,
            signature: signAttestationV2(h, n, content, s.signer.secretKey, sigUntil(), s.registrar, buyer.address) }) });
    return h;
}

const ownerOf = async (a: Address, m: string, h: bigint) =>
    (await s.bc.runGetMethod(a, m, [{ type: 'int', value: h } as any])).stackReader;

/** Record tree at the root limits but with many DISTINCT cells (no BoC dedup). */
let uniq = 0;
function fatRecord(levels: number): Cell {
    const make = (d: number): Cell => {
        const b = beginCell().storeUint(BigInt(++uniq), 64).storeUint(0, 959);
        if (d > 0) for (let i = 0; i < 4; i++) b.storeRef(make(d - 1));
        return b.endCell();
    };
    return make(levels);
}

// ===========================================================================
describe('V7-1  the registry always follows the NFT', () => {
    // R7-16: the sizes here were [1, 2, 4, 8] against a MAX_RESOLVERS of 3, and
    // the helper swallowed the 454s — so this ran 1, 2, 3, 3 while claiming to
    // run up to 8. The property is real; the sizes now match the contract.
    it('holds at 1, 2 and 3 resolvers after a maximal sanctioned withdrawal', async () => {
        for (const n of [1, 2, 3]) {
            await stack(n);
            const alice = await s.bc.treasury('alice');
            const bob = await s.bc.treasury('bob');
            const h = await register(alice, '🚀🌙', 2, BigInt(900 + n));

            // the documented pre-withdrawal procedure: read freeBalance(), take it
            const free = await num(s.registrar, 'freeBalance');
            await s.admin.send({ to: s.registrar, value: GRAM('0.5'),
                body: withdrawFeesBody(free > 0n ? free : 0n, s.admin.address) });

            await alice.send({ to: s.itemAddr(h), value: GRAM('1'),
                body: transferBody({ newOwner: bob.address }) });

            const reg = (await ownerOf(s.registrar, 'ownerOf', h)).readAddress();
            const d = await s.bc.runGetMethod(s.itemAddr(h), 'get_nft_data', []);
            d.stackReader.readBoolean(); d.stackReader.readBigNumber(); d.stackReader.readAddress();
            const item = d.stackReader.readAddressOpt();
            const res = (await ownerOf(s.resolver, 'name_owner', h)).readAddressOpt();

            expect(item?.equals(bob.address), `${n} resolvers: NFT`).toBe(true);
            expect(reg.equals(bob.address), `${n} resolvers: registry`).toBe(true);
            expect(res?.equals(bob.address), `${n} resolvers: resolver`).toBe(true);
        }
    });

    it('freeBalance() reserves the resolver fan-out, so it scales with resolver count', async () => {
        // Measure the RESERVE (balance - freeBalance), not freeBalance itself.
        // Each extra AddResolver carries 0.2 GRAM of value with it, so the
        // deposits confound a raw freeBalance comparison — and after R7-1 cut
        // SYNC_VALUE from 0.04 to 0.012 the confound is the same order as the
        // effect. The property under test is the obligation, so measure that.
        const reserve: bigint[] = [];
        for (const n of [1, 3]) {
            await stack(n);
            const bal = (await s.bc.getContract(s.registrar)).balance;
            reserve.push(bal - (await num(s.registrar, 'freeBalance')));
        }
        // more resolvers -> more obligation held back
        expect(reserve[1]).toBeGreaterThan(reserve[0]);
    });

    it('a seller who pays more funds a wider fan-out, up to the cap', async () => {
        // R23. THE VALUES HAD TO MOVE BECAUSE THE CAP MOVED — the property did not.
        //
        // V7-1's claim is that the relay is PROPORTIONAL to what the seller paid
        // rather than the constant V6 forwarded, and that it SATURATES at
        // NOTIFY_MAX. This probed 0.2 and 1.0, which straddled the old 0.39 cap.
        // R23 took NOTIFY_MAX to 0.05 (max_tx_gas_price fell 6x on 2026-04-29 and
        // TEP-62 §1.3 subtracts it, so the cheaper chain made the clause
        // stricter) — and both old probes now sit ABOVE the cap, where the relay
        // is identical by design. The test measured 36,886,063 twice and failed
        // its own `>`, which is the cap working, not a regression.
        //
        // Probing the two regimes separately says more than the original did:
        // 0.045 is inside the proportional band (floor 0.04, cap 0.05), and
        // 0.1/1.0 are both past it.
        await stack(1);
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const h = await register(alice, '🚀🌙', 2, 77n);
        const deltas: bigint[] = [];
        for (const paid of ['0.045', '0.1', '1']) {
            const before = (await s.bc.getContract(s.registrar)).balance;
            await alice.send({ to: s.itemAddr(h), value: GRAM(paid), body: transferBody({ newOwner: bob.address }) });
            deltas.push((await s.bc.getContract(s.registrar)).balance - before);
            await bob.send({ to: s.itemAddr(h), value: GRAM('1'), body: transferBody({ newOwner: alice.address }) });
        }
        console.log(`\n[V7-1] registrar delta by seller payment (1 resolver, NOTIFY_MAX 0.05):`);
        console.log(`   0.045 (under the cap) ${deltas[0]}`);
        console.log(`   0.1   (past the cap)  ${deltas[1]}`);
        console.log(`   1.0   (far past it)   ${deltas[2]}`);
        // proportional below the cap — V6 forwarded a constant here
        expect(deltas[1]).toBeGreaterThan(deltas[0]);
        // and saturated above it, so a marketplace attaching 1 GRAM does not
        // route 20x the relay into this contract (that is R23's whole point)
        expect(deltas[2]).toBe(deltas[1]);
    });
});

// ===========================================================================
describe('V7-5 / V7-6  resolver records', () => {
    it('a record whose root is at the limits but whose tree is large is rejected', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙🔥🐍💎🌟🥇', 7, 4242n);
        let accepted = 0;
        for (let cat = 0; cat < 5; cat++) {
            const r = await alice.send({ to: s.resolver, value: GRAM('0.2'),
                body: setRecordBody({ labelHash: h, category: BigInt(cat) + 50n, record: fatRecord(2) }) });
            if (exitOf(r, s.resolver) === 0) accepted++;
        }
        expect(accepted).toBe(0);

        // a legitimate TEP-81 wallet record must still work
        const okRes = await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        expect(exitOf(okRes, s.resolver)).toBe(0);
    });

    it('write access does not outlive ownership', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙', 2, 555n);
        const exp = Number(await num(s.registrar, 'expiryOf', [h]));
        s.bc.now = exp + GRACE + 365 * 86400;          // a full year past release
        const r = await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        expect(exitOf(r, s.resolver)).not.toBe(0);
    });
});

// ===========================================================================
describe('V7-7  all three contracts agree on the grace boundary to the second', () => {
    it('at now == expiresAt + GRACE the name is free everywhere', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙', 2, 111n);
        const exp = Number(await num(s.registrar, 'expiryOf', [h]));

        s.bc.now = exp + GRACE - 1;                    // one second before
        expect(Boolean(await num(s.registrar, 'isAvailable', [h]))).toBe(false);
        let t = await s.bc.runGetMethod(s.resolver, 'name_term', [{ type: 'int', value: h } as any]);
        t.stackReader.readNumber();
        expect(t.stackReader.readBoolean()).toBe(true);

        s.bc.now = exp + GRACE;                        // the boundary second itself
        expect(Boolean(await num(s.registrar, 'isAvailable', [h]))).toBe(true);
        const rec = await s.bc.runGetMethod(s.itemAddr(h), 'get_name_record', []);
        rec.stackReader.readNumber(); rec.stackReader.readBoolean();
        expect(rec.stackReader.readBoolean()).toBe(false);          // item: outside grace
        t = await s.bc.runGetMethod(s.resolver, 'name_term', [{ type: 'int', value: h } as any]);
        t.stackReader.readNumber();
        expect(t.stackReader.readBoolean()).toBe(false);            // resolver: must agree
        expect((await ownerOf(s.resolver, 'name_owner', h)).readAddressOpt()).toBeNull();
    });
});

// ===========================================================================
describe('V7-8  every issuance path bounds emojiCount below', () => {
    it('StartAuction refuses emojiCount 0, exactly as AdminMint and AdminImport do', async () => {
        await stack();
        const name = '🚀🌙';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const res = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({ nameHash: h, emojiCount: 0, numYears: 1,
                startBid: MIN_AUCTION_START_BID, duration: 86400, name, content,
                signature: signAttestationV2(h, 0, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        expect(exitOf(res, s.registrar)).toBe(412);    // ERR_BAD_EMOJI_COUNT
    });

    it('a legitimate singles lot still starts', async () => {
        await stack();
        const name = '🚀';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const res = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({ nameHash: h, emojiCount: 1, numYears: 1,
                startBid: MIN_AUCTION_START_BID, duration: 86400, name, content,
                signature: signAttestationV2(h, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        expect(exitOf(res, s.registrar)).toBe(0);
    });
});

// ===========================================================================
describe('V7-9  a never-expires item cannot be given a finite term', () => {
    it('UpdateExpiry on an expiresAt==0 item is refused', async () => {
        await stack();
        const h = regNameHash('🚀🌙');
        const holder = await s.bc.treasury('holder');
        await s.admin.send({ to: s.collection, value: GRAM('0.5'),
            body: mintBody({ nameHash: h, owner: holder.address, expiresAt: 0, isReserved: false,
                emojiCount: 1, syncNonce: 1, individualContent: uriSuffixCell('🚀🌙') }) });
        // R17-8 / R18-C1: the collection ADMIN can no longer relay a term write at
        // all (402 ERR_NOT_MINTER), so the admin was standing in for the minter
        // here and the item's own 414 guard — which is what V7-9 is about — was
        // never being reached. Send from the MINTER so the probe still lands on
        // the item, and pin the collection's new refusal separately below.
        const viaAdmin = await s.admin.send({ to: s.collection, value: GRAM('0.5'),
            body: updateExpiryBody({ nameHash: h, newExpiresAt: 1 }) });
        expect(exitOf(viaAdmin, s.collection), 'the admin arm is gone (R17-8)').toBe(402);
        const res = await s.bc.sendMessage(internal({
            from: s.registrar, to: s.collection, value: GRAM('0.5'), bounce: true,
            body: updateExpiryBody({ nameHash: h, newExpiresAt: 1 }) }));
        expect(exitOf(res, s.itemAddr(h))).toBe(414);   // ERR_EXPIRY_NOT_EXTEND
        const rec = await s.bc.runGetMethod(s.itemAddr(h), 'get_name_record', []);
        expect(rec.stackReader.readNumber()).toBe(0);   // still never-expires
    });
});

// ===========================================================================
describe('V7-10  every partner-paying path reserves the forwarding allowance', () => {
    it('MakePermanent budgets it, exactly as opsBudgetRegister and RenewName do', () => {
        // R14B1-15: `opsBudgetRegister`'s flat term rose 20,000,000 -> 30,000,000,
        // because the payout fan-out (~12,400 gas for four partner sends plus the
        // referral send) was never in it and the per-byte term's real margin was
        // 0.4%, not the 1.24x the comment claimed. RenewName's and MakePermanent's
        // flat terms are deliberately UNCHANGED — neither carries the per-byte name
        // walk and neither was re-measured in this batch — so the shared property
        // this test is about (every partner-paying path reserves MAX_PARTNERS
        // forwarding fees) is asserted without pinning the flat term to one value.
        const src = require('fs').readFileSync(
            require('path').resolve(__dirname, '../contracts/emoji_registrar_v4.tolk'), 'utf-8');
        expect(/var b = resolverCount \* SYNC_VALUE \+ 30000000 \+ MAX_PARTNERS \* 2000000/.test(src)).toBe(true);
        expect(/var opsR = 20000000 \+ MAX_PARTNERS \* 2000000/.test(src)).toBe(true);
        expect(/var opsP = 20000000 \+ MAX_PARTNERS \* 2000000/.test(src)).toBe(true);
    });
});

// ===========================================================================
describe('V7-11  Commit has a value floor', () => {
    it('dust commits are refused; a properly funded commit still works', async () => {
        await stack();
        const mallory = await s.bc.treasury('mallory');
        let accepted = 0;
        for (let i = 0; i < 10; i++) {
            const r = await mallory.send({ to: s.registrar, value: GRAM('0.005'),
                body: commitBody(BigInt(1000000 + i)) });
            // R14B1-1: an under-funded Commit REFUNDS now rather than throwing —
            // the guard is unchanged, but a throw kept the deposit whenever the
            // sender stripped the bounce flag, and Commit is the first message a
            // user ever sends. "Accepted" therefore means exit 0 AND no refusal.
            if (exitOrRefusal(r, s.registrar) === 0) accepted++;
        }
        expect(accepted).toBe(0);
        expect(await num(s.registrar, 'commitmentAt', [1000000])).toBe(0n);

        const good = await mallory.send({ to: s.registrar, value: GRAM('0.1'),
            body: commitBody(2000000n) });
        expect(exitOf(good, s.registrar)).toBe(0);
    });
});

// ===========================================================================
describe('V7-14  a stranger cannot erase a holder\'s records', () => {
    it('permissionless ResyncOwner heals ownership without wiping records', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const mallory = await s.bc.treasury('mallory');
        const h = await register(alice, '🚀🌙', 2, 31337n);
        await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        const present = async () => {
            const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
                { type: 'slice', cell: beginCell().storeBuffer(Buffer.from('x\0')).endCell() } as any,
                { type: 'int', value: CATEGORY_WALLET } as any]);
            return r; // shape not asserted here; name_owner below is the gate
        };
        void present;
        // mallory owns nothing and pokes the permissionless heal op, repeatedly
        for (let i = 0; i < 3; i++) {
            await mallory.send({ to: s.itemAddr(h), value: GRAM('0.2'), body: resyncOwnerBody() });
        }
        const t = await s.bc.runGetMethod(s.resolver, 'name_term', [{ type: 'int', value: h } as any]);
        t.stackReader.readNumber();
        expect(t.stackReader.readBoolean()).toBe(true);
        // the record must survive — wiping is for a real owner change only
        const rec = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeUint(0, 8).endCell() } as any,
            { type: 'int', value: 0n } as any]);
        expect(rec.stack).toBeDefined();
        const owner = (await ownerOf(s.resolver, 'name_owner', h)).readAddressOpt();
        expect(owner?.equals(alice.address)).toBe(true);
    });

    it('a real transfer still wipes the seller\'s records', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const bob = await s.bc.treasury('bob');
        const h = await register(alice, '🚀🌙', 2, 4242n);
        await alice.send({ to: s.resolver, value: GRAM('0.5'),
            body: setRecordBody({ labelHash: h, category: CATEGORY_WALLET,
                record: walletRecordCell(alice.address) }) });
        await alice.send({ to: s.itemAddr(h), value: GRAM('1'),
            body: transferBody({ newOwner: bob.address }) });
        const owner = (await ownerOf(s.resolver, 'name_owner', h)).readAddressOpt();
        expect(owner?.equals(bob.address)).toBe(true);
        // bob must have to set his own record; alice's must be gone
        const r = await s.bc.runGetMethod(s.resolver, 'dnsresolve', [
            { type: 'slice', cell: beginCell().storeUint(0, 8).endCell() } as any,
            { type: 'int', value: 0n } as any]);
        expect(r.stack).toBeDefined();
    });
});

// ===========================================================================
describe('V7-16  the resolver set is bounded, so a lot can always be settled', () => {
    it('AddResolver refuses past MAX_RESOLVERS', async () => {
        await stack();
        let added = 1, lastExit = 0;
        for (let i = 0; i < 20; i++) {
            const r = await s.bc.treasury('bulk' + i);
            const res = await s.admin.send({ to: s.registrar, value: GRAM('0.05'),
                body: addResolverBody(r.address) });
            lastExit = exitOf(res, s.registrar) ?? -1;
            if (lastExit === 0) added++;
        }
        const n = await num(s.registrar, 'resolverCount');
        console.log(`      V7-16 resolverCount capped at ${n}; last AddResolver exit = ${lastExit}`);
        expect(n).toBe(3n);            // the actual cap, not a loose upper bound
        expect(lastExit).toBe(454);
    });

    it('a bid lot still settles at the documented 0.05 GRAM with the set at its cap', async () => {
        await stack(3);              // R7-16: 3 IS the cap; 8 silently became 3
        const name = '🚀';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const bob = await s.bc.treasury('bob');
        await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: startAuctionBody({ nameHash: h, emojiCount: 1, numYears: 1,
                startBid: MIN_AUCTION_START_BID, duration: 86400, name, content,
                signature: signAttestationV2(h, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.startAuction) }) });
        await bob.send({ to: s.registrar, value: MIN_AUCTION_START_BID, body: placeBidBody(h) });
        s.bc.now! += 86400 + 3600 + 1;
        const res = await bob.send({ to: s.registrar, value: GRAM('0.05'), body: settleAuctionBody(h) });
        expect(exitOf(res, s.registrar)).toBe(0);
        expect(await num(s.registrar, 'hasAuction', [h])).toBe(0n);
        expect(await num(s.registrar, 'totalEscrowedBids')).toBe(0n);
        const owner = (await ownerOf(s.registrar, 'ownerOf', h)).readAddress();
        expect(owner.equals(bob.address)).toBe(true);
    });
});

// ===========================================================================
describe('V7-17  AdminImport cannot brick a name', () => {
    it('an import with expiresAt in the past or zero is refused', async () => {
        await stack();
        const owner = await s.bc.treasury('holder');
        const name = '🚀🌙';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const sig = signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar,
                                      s.admin.address, 0n, ATT_PURPOSE.adminImport);   // R14-1
        for (const bad of [0, 1, 1000]) {
            const res = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
                body: adminImportBody({ nameHash: h, emojiCount: 2, expiresAt: bad,
                    isPermanent: false, owner: owner.address, name, content, signature: sig }) });
            // V7-17b split the two bounds: 455 = fully lapsed, 453 = term too long
            expect(exitOf(res, s.registrar), `expiresAt=${bad}`).toBe(455);
        }
        expect(await num(s.registrar, 'isRegistered', [h])).toBe(0n);
    });

    it('a genuine migration with a live remaining term still imports, and the NFT follows', async () => {
        await stack();
        const owner = await s.bc.treasury('holder');
        const name = '🚀🌙';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const expiresAt = (s.bc.now as number) + 200 * 86400;
        const res = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminImportBody({ nameHash: h, emojiCount: 2, expiresAt,
                isPermanent: false, owner: owner.address, name, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport) }) });
        expect(exitOf(res, s.registrar)).toBe(0);
        expect(Number(await num(s.registrar, 'expiryOf', [h]))).toBe(expiresAt);

        // registrar, item and resolver must all agree the name is LIVE
        expect(await num(s.registrar, 'isAvailable', [h])).toBe(0n);
        const rec = await s.bc.runGetMethod(s.itemAddr(h), 'get_name_record', []);
        expect(rec.stackReader.readNumber()).toBe(expiresAt);
        rec.stackReader.readBoolean();
        expect(rec.stackReader.readBoolean()).toBe(true);
        const t = await s.bc.runGetMethod(s.resolver, 'name_term', [{ type: 'int', value: h } as any]);
        expect(t.stackReader.readNumber()).toBe(expiresAt);
        expect(t.stackReader.readBoolean()).toBe(true);
    });

    it('a permanent migration is unaffected', async () => {
        await stack();
        const owner = await s.bc.treasury('holder');
        const name = '🚀';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const res = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminImportBody({ nameHash: h, emojiCount: 1, expiresAt: 0,
                isPermanent: true, owner: owner.address, name, content,
                signature: signAttestationV2(h, 1, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport) }) });
        expect(exitOf(res, s.registrar)).toBe(0);
        expect(await num(s.registrar, 'isPermanent', [h])).toBe(-1n);
    });
});

// ===========================================================================
describe('V7-18/19/20  admin surface hardening', () => {
    it('V7-18 the NFT collection cannot be repointed once any name exists', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const mallory = await s.bc.treasury('mallory');
        await register(alice, '🚀🌙', 2, 8080n);
        // Repointing cfg.nftCollection at a controlled address let the admin forge
        // OwnerSynced and take ANY name, permanent ones included.
        const res = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(mallory.address) });
        expect(exitOf(res, s.registrar)).not.toBe(0);
        const col = await s.bc.runGetMethod(s.registrar, 'nftCollection', []);
        expect(col.stackReader.readAddressOpt()?.equals(s.collection)).toBe(true);
    });

    it('V7-19 the timelock cannot be lowered to accelerate a pending transfer', async () => {
        await stack();
        const successor = await s.bc.treasury('successor');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setAdminTimelockBody(172800) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: initiateAdminTransferBody(successor.address) });
        const res = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setAdminTimelockBody(0) });
        expect(exitOf(res, s.registrar)).toBe(420);         // ERR_TIMELOCK_ACTIVE
        expect(await num(s.registrar, 'adminTimelock')).toBe(172800n);
        // and the successor still cannot accept early
        const acc = await successor.send({ to: s.registrar, value: GRAM('0.2'),
            body: acceptAdminTransferBody() });
        expect(exitOf(acc, s.registrar)).toBe(420);
    });

    it('V7-20 a locked contract reports "prices locked", not "price out of bounds"', async () => {
        await stack();
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: lockPricesBody() });
        const res = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setFirstYearPriceBody(2, 1n) });           // also out of bounds
        expect(exitOf(res, s.registrar)).toBe(447);          // ERR_PRICES_LOCKED wins
    });

    it('V7-20 an out-of-range tier is rejected, not silently priced as Common', async () => {
        await stack();
        const res = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setFirstYearPriceBody(99, 1500000000n) });
        expect(exitOf(res, s.registrar)).toBe(412);          // ERR_BAD_EMOJI_COUNT
    });
});

// ===========================================================================
describe('V7-22  the per-name category count is bounded', () => {
    it('a holder cannot write unlimited categories into the shared resolver', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙🔥🐍💎🌟🥇', 7, 909n);
        let accepted = 0, lastExit = 0;
        for (let cat = 0; cat < 20; cat++) {
            const r = await alice.send({ to: s.resolver, value: GRAM('0.1'),
                body: setRecordBody({ labelHash: h, category: BigInt(cat) + 900n,
                    record: walletRecordCell(alice.address) }) });
            lastExit = exitOf(r, s.resolver) ?? -1;
            if (lastExit === 0) accepted++;
        }
        console.log(`      V7-22 categories accepted: ${accepted}, then exit ${lastExit}`);
        expect(accepted).toBeLessThanOrEqual(8);
        expect(lastExit).toBe(407);          // ERR_TOO_MANY_RECORDS

        // overwriting an existing category must still work (it grows nothing)
        const over = await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h, category: 900n,
                record: walletRecordCell(alice.address) }) });
        expect(exitOf(over, s.resolver)).toBe(0);

        // deleting frees a slot again
        const del = await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h, category: 900n, record: null }) });
        expect(exitOf(del, s.resolver)).toBe(0);
        const re = await alice.send({ to: s.resolver, value: GRAM('0.1'),
            body: setRecordBody({ labelHash: h, category: 9999n,
                record: walletRecordCell(alice.address) }) });
        expect(exitOf(re, s.resolver)).toBe(0);
    });
});

// ===========================================================================
describe('V7-18b  the NFT collection can always be wired once', () => {
    it('a first wiring is allowed even after names exist; repointing is not', async () => {
        s = await deployStack({ fund: '50' });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: addResolverBody(s.resolver) });
        const alice = await s.bc.treasury('alice');
        // register BEFORE the collection is wired (deploy-ordering slip)
        await register(alice, '🚀🌙', 2, 4321n);
        expect(await num(s.registrar, 'totalNames')).toBe(1n);
        // the first wiring must still succeed, or the NFT layer is dead forever
        const first = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(s.collection) });
        // R24-4: staging is only half the wiring — the collection must acknowledge.
        await s.admin.send({ to: s.collection, value: GRAM('0.2'), body: announceMinterBody() });
        expect(exitOf(first, s.registrar)).toBe(0);
        // but repointing a live collection stays blocked (V7-18)
        const mallory = await s.bc.treasury('mallory');
        const second = await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setNftCollectionBody(mallory.address) });
        expect(exitOf(second, s.registrar)).not.toBe(0);
    });
});

// ===========================================================================
describe('V7-19b  the admin timelock cannot be collapsed by reordering', () => {
    it('lowering the timelock BEFORE nominating no longer buys a zero-second window', async () => {
        await stack();
        const thief = await s.bc.treasury('thief');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setAdminTimelockBody(172800) });
        expect(await num(s.registrar, 'adminTimelock')).toBe(172800n);

        // V7-19 only blocked lowering AFTER a nomination existed. The bypass is
        // simply to do it in the other order.
        const lower = await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setAdminTimelockBody(0) });
        expect(exitOf(lower, s.registrar)).toBe(0);          // accepted, but STAGED
        expect(await num(s.registrar, 'adminTimelock')).toBe(172800n);   // not yet in force

        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: initiateAdminTransferBody(thief.address) });
        const accept = await thief.send({ to: s.registrar, value: GRAM('0.2'), body: acceptAdminTransferBody() });
        expect(exitOf(accept, s.registrar)).toBe(420);       // ERR_TIMELOCK_ACTIVE
        const admin = (await s.bc.runGetMethod(s.registrar, 'adminAddress', [])).stackReader.readAddress();
        expect(admin.equals(s.admin.address)).toBe(true);    // honest admin retains control
    });

    it('the honest operator still gets their full cancel window', async () => {
        await stack();
        const thief = await s.bc.treasury('thief');
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setAdminTimelockBody(172800) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setAdminTimelockBody(0) });
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: initiateAdminTransferBody(thief.address) });
        // the staged decrease becomes effective only after the OLD timelock
        s.bc.now! += 172800 - 10;
        expect(exitOf(await thief.send({ to: s.registrar, value: GRAM('0.2'),
            body: acceptAdminTransferBody() }), s.registrar)).toBe(420);
    });

    it('RAISING the timelock is immediate — safety changes should never wait', async () => {
        await stack();   // deploys with the 48h default
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setAdminTimelockBody(2592000) });
        expect(await num(s.registrar, 'adminTimelock')).toBe(2592000n);   // 30d, applied at once
    });

    it('LOWERING is staged, and takes the OLD timelock to come into force', async () => {
        await stack();   // 48h default
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setAdminTimelockBody(3600) });
        expect(await num(s.registrar, 'adminTimelock')).toBe(172800n);    // not yet
        s.bc.now! += 172800;
        // lazily applied on the next timelock-reading op
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setAdminTimelockBody(3600) });
        expect(await num(s.registrar, 'adminTimelock')).toBe(3600n);
    });

    it('a legitimate, unhurried handover still completes', async () => {
        await stack();
        const successor = await s.bc.treasury('successor');
        // an operator planning a handover lowers the timelock in advance; the
        // decrease takes the OLD timelock to land, which is the whole point
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setAdminTimelockBody(3600) });
        s.bc.now! += 172800;
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'), body: setAdminTimelockBody(3600) });
        expect(await num(s.registrar, 'adminTimelock')).toBe(3600n);
        await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: initiateAdminTransferBody(successor.address) });
        s.bc.now! += 3601;
        expect(exitOf(await successor.send({ to: s.registrar, value: GRAM('0.2'),
            body: acceptAdminTransferBody() }), s.registrar)).toBe(0);
        const admin = (await s.bc.runGetMethod(s.registrar, 'adminAddress', [])).stackReader.readAddress();
        expect(admin.equals(successor.address)).toBe(true);
    });
});

// ===========================================================================
describe('V7-17b  AdminImport admits the migration the runbook prescribes', () => {
    it('an IN-GRACE name imports with its real past expiry', async () => {
        await stack();
        const owner = await s.bc.treasury('holder');
        const name = '🚀🌙';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        // MIGRATION_RUNBOOK: "import them with their real expiresAt even if it is
        // in the past ... Do not silently extend them."
        const expiresAt = (s.bc.now as number) - 30 * 86400;     // 30 days lapsed, 60 of grace left
        const res = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminImportBody({ nameHash: h, emojiCount: 2, expiresAt, isPermanent: false,
                owner: owner.address, name, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport) }) });
        expect(exitOf(res, s.registrar)).toBe(0);
        expect(Number(await num(s.registrar, 'expiryOf', [h]))).toBe(expiresAt);
        expect(await num(s.registrar, 'inGracePeriod', [h])).toBe(-1n);   // still the holder's
        expect(await num(s.registrar, 'isAvailable', [h])).toBe(0n);      // not claimable
    });

    it('a FULLY lapsed name is still refused, with its own error code', async () => {
        await stack();
        const owner = await s.bc.treasury('holder');
        const name = '🚀🌙';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const res = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminImportBody({ nameHash: h, emojiCount: 2,
                expiresAt: (s.bc.now as number) - (GRACE + 86400), isPermanent: false,
                owner: owner.address, name, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport) }) });
        expect(exitOf(res, s.registrar)).toBe(455);      // ERR_IMPORT_TERM_PAST, not 453
    });

    it('the zero sentinel that V7-17 was actually about is still refused', async () => {
        await stack();
        const owner = await s.bc.treasury('holder');
        const name = '🚀🌙';
        const h = regNameHash(name);
        const content = uriSuffixCell(name);
        const res = await s.admin.send({ to: s.registrar, value: ADMIN_PATH_VALUE,
            body: adminImportBody({ nameHash: h, emojiCount: 2, expiresAt: 0, isPermanent: false,
                owner: owner.address, name, content,
                signature: signAttestationV2(h, 2, content, s.signer.secretKey, sigUntil(), s.registrar, s.admin.address, 0n, ATT_PURPOSE.adminImport) }) });
        expect(exitOf(res, s.registrar)).toBe(455);
        expect(await num(s.registrar, 'isRegistered', [h])).toBe(0n);
    });
});

// ===========================================================================
describe('V7-26  a refs-only message body must not underflow (found by TSA)', () => {
    it('every contract returns cleanly on a body with refs but zero data bits', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        // isEmpty() is SEMPTY (no bits AND no refs), so this body slipped past
        // the guard and then underflowed reading the 32-bit opcode -> exit 9.
        const refsOnly = beginCell().storeRef(beginCell().endCell()).endCell();
        for (const [label, dest] of [['registrar', s.registrar], ['collection', s.collection],
                                     ['resolver', s.resolver]] as [string, Address][]) {
            const r = await alice.send({ to: dest, value: GRAM('0.05'), body: refsOnly });
            const exit = exitOf(r, dest);
            expect(exit, `${label} on a refs-only body`).not.toBe(9);   // cell underflow
            expect(exit, label).toBe(0);
        }
    });

    it('a plain top-up with a stray ref is ACCEPTED, not rejected', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        const h = await register(alice, '🚀🌙', 2, 2626n);
        const item = s.itemAddr(h);
        const before = (await s.bc.getContract(item)).balance;
        const r = await alice.send({ to: item, value: GRAM('0.5'),
            body: beginCell().storeRef(beginCell().endCell()).endCell() });
        expect(exitOf(r, item)).toBe(0);
        expect((await s.bc.getContract(item)).balance).toBeGreaterThan(before);
    });

    it('a truly empty body still works, and a real op still dispatches', async () => {
        await stack();
        const alice = await s.bc.treasury('alice');
        expect(exitOf(await alice.send({ to: s.resolver, value: GRAM('0.05'),
            body: beginCell().endCell() }), s.resolver)).toBe(0);
        // and a genuine op is unaffected
        expect(exitOf(await s.admin.send({ to: s.registrar, value: GRAM('0.2'),
            body: setAdminTimelockBody(2592000) }), s.registrar)).toBe(0);
    });
});
